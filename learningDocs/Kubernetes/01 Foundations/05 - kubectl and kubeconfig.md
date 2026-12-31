#kubernetes #fundamentals #operations

# kubectl and kubeconfig

> [!abstract] What you will learn
> - What a kubeconfig file holds, and how clusters, users and contexts fit together
> - The exact order in which files, environment variables and flags decide which cluster you talk to
> - How credentials get into a request: certificates, tokens and exec credential plugins
> - How to make "I ran it on the wrong cluster" unlikely
> - The main kubectl verbs, and which part of each runs on your machine and which on the server
> - How to shape output with JSONPath and custom columns, and how to script with `wait` and `diff`
> - How to watch the HTTP requests kubectl sends, and use that to debug it
> - How plugins, preferences (kuberc) and version skew work

## Summary

kubectl is an HTTP client. Each command reads a configuration file to find an API server and a credential, turns your words into one or more requests to the Kubernetes API, and prints the answers. It holds no special power: anything kubectl does, another program with the same credential can do. The API itself is described in [[04 - The Kubernetes API - Objects, Groups and Versions]].

The configuration file is called a **kubeconfig**. It has three lists: **clusters** (where to connect and how to trust the server), **users** (how to prove who you are) and **contexts** (a named combination of one cluster, one user and a default namespace). One context is the *current* context, and every command uses it unless a flag says otherwise. That default is convenient, and it is also how people delete things from the wrong cluster.

Three ideas carry most of this file:

1. **The target is implicit.** A command line such as `kubectl delete deployment web` does not say which cluster or namespace it means. Learn where those values come from, then make them explicit wherever a mistake would hurt.
2. **A kubeconfig is code as well as data.** It can name a program for kubectl to run. Treat a file from someone else like a shell script from someone else.
3. **The work is split between client and server.** Knowing which side does what tells you where to look when something is wrong, and whether another tool would behave the same way.

This file describes kubectl v1.38.0. Statements about behaviour come from the Kubernetes documentation unless they are marked as read from the source code.

## The kubeconfig file

### Structure

A kubeconfig is a YAML file with `kind: Config`. It looks like a Kubernetes object but is never sent to a cluster; only clients read it. This one describes two clusters:

```yaml
apiVersion: v1
kind: Config
clusters:
- name: staging
  cluster:
    server: https://staging.example.com:6443
    certificate-authority: staging-ca.crt
- name: production
  cluster:
    server: https://production.example.com:6443
    certificate-authority: production-ca.crt
users:
- name: alice-staging
  user:
    client-certificate: alice.crt
    client-key: alice.key
- name: alice-production
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: example-login
      args: ["--cluster", "production"]
      interactiveMode: IfAvailable
contexts:
- name: staging-shop
  context:
    cluster: staging
    user: alice-staging
    namespace: shop
- name: production-shop
  context:
    cluster: production
    user: alice-production
    namespace: shop
current-context: staging-shop
```

The names are local nicknames. The API server never sees `alice-production`; it sees the credential, and works out the user name from that. Two people can call the same cluster by different names.

The fields you will meet most:

| Section | Field | Meaning |
|---|---|---|
| cluster | `server` | URL of the API server |
| cluster | `certificate-authority`, `certificate-authority-data` | The certificate authority (CA, the issuer whose signature you trust) used to check the server's certificate. The first is a file path, the second is the certificate itself, base64-encoded |
| cluster | `tls-server-name` | Name to expect in the server's certificate, when it differs from the host name in `server` |
| cluster | `insecure-skip-tls-verify` | Do not check the server's certificate at all |
| cluster | `proxy-url` | HTTP, HTTPS or SOCKS5 proxy for requests to this cluster. Without it, the `http_proxy` and `https_proxy` environment variables apply |
| user | `client-certificate`, `client-key` (and `-data` forms) | Certificate login |
| user | `token`, `tokenFile` | Bearer token, inline or read from a file |
| user | `exec` | Program to run to obtain a credential |
| user | `as`, `as-groups`, `as-uid`, `as-user-extra` | Impersonation: act as another identity |
| context | `cluster`, `user`, `namespace` | The combination this name stands for |

The top-level `preferences` field is deprecated since v1.34, and no Kubernetes component uses it. User preferences now live in a separate file, kuberc, covered later in this file.

**Paths.** A relative path inside a kubeconfig is relative to the directory of that file. A relative path on the command line is relative to your current directory. If you move a kubeconfig that uses relative paths, move the certificates with it, or embed them.

> [!danger] Do not run with an untrusted kubeconfig
> The documentation warns that a specially crafted kubeconfig can lead to malicious code execution or file exposure. The `exec` section names a program that kubectl runs as you, and path fields name files that kubectl reads. Read a kubeconfig before you use it.

### Which files are read

kubectl chooses its files by the first rule that matches:

1. **`--kubeconfig <file>`**: only that file is used. Nothing is merged. A missing file is an error.
2. **`KUBECONFIG`** environment variable: a list of files, separated by colons on Linux and macOS and by semicolons on Windows. All of them are merged.
3. **`$HOME/.kube/config`**, on its own.

The merge rule is short: **the first file to set a value or a map key wins, and it is never changed**. Entries are matched by name and taken whole. If two files both define a user called `red-user`, only the first file's `red-user` exists afterwards; fields that appear only in the second one are dropped, not combined.

Empty file names in the list are ignored, and a file that cannot be parsed is an error. Missing files in the `KUBECONFIG` list are skipped; if every file is missing, kubectl logs a warning that starts with `Config not found:` (read from the source).

### From merged file to one request

With the files merged, kubectl picks its settings in this order:

```mermaid
flowchart TD
  A["Load files: --kubeconfig, else KUBECONFIG, else ~/.kube/config"] --> B["Context: --context flag, else current-context"]
  B --> C["Cluster name: --cluster flag, else from the context"]
  B --> D["User name: --user flag, else from the context"]
  B --> N["Namespace: -n flag, else from the context, else 'default'"]
  C --> E["Cluster details: flags such as --server override fields from the file"]
  D --> F["User details: flags such as --token override fields from the file"]
  E --> G["Request to the API server"]
  F --> G
  N --> G
```

So a flag beats the context, and the context beats the built-in default. If no server address turns up anywhere, kubectl falls back to `http://localhost:8080` (read from the source). That is why a missing or empty kubeconfig produces this message, which has nothing to do with your real cluster:

```text
The connection to the server localhost:8080 was refused - did you specify the right host or port?
```

### Where edits are written

`kubectl config` subcommands change these files for you. They are purely local and never contact a cluster.

| Command | Effect |
|---|---|
| `kubectl config get-contexts` | List contexts and mark the current one |
| `kubectl config current-context` | Print the current context name |
| `kubectl config use-context NAME` | Change the current context, permanently |
| `kubectl config set-context --current --namespace=NS` | Change the default namespace of the current context |
| `kubectl config view` | Print the merged result, with secrets hidden |
| `kubectl config view --minify` | Only what the current context uses |
| `kubectl config view --minify --flatten` | A self-contained file with certificates embedded, **including the secrets** |
| `kubectl config set-cluster`, `set-credentials`, `set-context` | Create or change entries |
| `kubectl config delete-cluster`, `delete-user`, `delete-context`, `rename-context` | Remove or rename entries |

With several files in `KUBECONFIG`, an edit has to land in one of them. In the v1.38.0 source, a change to an existing entry goes back to the file it came from, while new entries and `current-context` go to the first file in the list that exists. The current context is therefore a value stored on disk and **shared by every terminal** that uses the same file. Changing it in one window changes it in all of them.

`config view` replaces tokens and passwords with `REDACTED` and embedded certificate data with `DATA+OMITTED`. The flags `--raw` and `--flatten` both turn that hiding off.

## Credentials in outline

How the API server checks a credential is covered in [[02 - Authentication]]. This is the client's half.

| Kind | In the kubeconfig | Lifetime | Notes |
|---|---|---|---|
| Client certificate | `client-certificate` and `client-key` | Until the certificate expires | Proves identity during the TLS (Transport Layer Security, the encryption layer under HTTPS) handshake. Common in kubeadm admin files. See [[03 - Cluster PKI and Certificates]] |
| Static bearer token | `token` | Whatever the issuer set | Sent as an `Authorization: Bearer` header. Anyone who copies it is you |
| Token file | `tokenFile` | The file is re-read periodically | Suits tokens that something else rotates. Takes precedence over `token` when both are set |
| Exec plugin | `exec` | Usually short | A program fetches a fresh credential. The normal choice for cloud and single sign-on logins |
| Username and password | `username`, `password` | Static | The documentation calls storing passwords here risky and recommends a credential plugin instead |

For background on certificates and TLS, see [[31 - TLS 1.3, Certificates and DTLS]].

### Exec credential plugins

An exec plugin is an external program that prints a credential. The mechanism is stable since v1.22. It exists so that kubectl does not need built-in code for every login system: older versions had support for AKS and GKE compiled in, and that has been removed.

```mermaid
sequenceDiagram
  participant K as kubectl
  participant P as Exec plugin
  participant I as Identity provider
  participant A as API server
  K->>P: Run command, with KUBERNETES_EXEC_INFO set
  P->>I: Log in or refresh
  I-->>P: Token
  P-->>K: ExecCredential JSON on stdout
  K->>A: Request with "Authorization: Bearer ..."
  A-->>K: Response
```

The plugin prints an `ExecCredential` object:

```json
{
  "apiVersion": "client.authentication.k8s.io/v1",
  "kind": "ExecCredential",
  "status": {
    "token": "example-token",
    "expirationTimestamp": "2026-12-28T12:00:00Z"
  }
}
```

Points that matter in practice:

- The `apiVersion` the plugin returns must equal the one in the kubeconfig. `v1` and `v1beta1` are accepted.
- `interactiveMode` is required with `v1`. `Never` means the plugin does not read standard input, `IfAvailable` means it will if there is a terminal, and `Always` means it cannot run without one. A plugin set to `Always` therefore fails in a CI (continuous integration, automated build) job.
- The credential is cached **in memory** until it expires, until the server answers 401, or until the process exits. Each kubectl command is a new process, so each command runs the plugin again unless the plugin keeps its own cache.
- A relative `command` path that contains a directory is relative to the kubeconfig file. A bare name is looked up in `PATH`.
- `provideClusterInfo: true` passes the cluster's address and CA to the plugin. The default is false.

If you pass `--token`, the plugin is not used: a credential given explicitly wins (read from the source).

### Restricting which plugins may run

Because a kubeconfig can start a program, you can limit which ones. The limit lives in your own preferences file (kuberc, stable in v1.38), not in the kubeconfig, so a hostile kubeconfig cannot lift it:

```yaml
apiVersion: kubectl.config.k8s.io/v1
kind: Preference
credentialPluginPolicy: Allowlist
credentialPluginAllowlist:
- command: /usr/local/bin/example-login
```

`credentialPluginPolicy` is `AllowAll` (the default, for backward compatibility), `DenyAll` or `Allowlist`. A full path is stricter than a bare name, which matches whatever `PATH` finds. Symlinks are not resolved: list the path that the kubeconfig uses.

### Inside a pod

kubectl can run in a container without any kubeconfig. If the variables `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT` are set and a service account token is mounted at `/var/run/secrets/kubernetes.io/serviceaccount/token`, it uses that service account and defaults to the pod's own namespace. The `POD_NAMESPACE` environment variable overrides that default, and an explicit `--namespace` overrides both. See [[04 - Service Accounts and Workload Identity]].

## Not acting on the wrong cluster

This is the most common serious kubectl mistake, and it comes from the design: the target is remembered state, changed in one place and used in another. The defences below are ordered by strength. The ordering is a rule of thumb of this file; test it by asking of each one, "would this have stopped me if I was tired?"

1. **Do not hold the power.** Use a read-only user for production by default, and a separate context with write access that you select on purpose. The server enforces this, so it works even when you are wrong about where you are. See [[03 - Authorization and RBAC]].
2. **Keep one kubeconfig file per cluster.** Set `KUBECONFIG` in the terminal that needs it. The choice then belongs to that terminal, and closing the terminal ends it.
3. **Have no default.** `kubectl config unset current-context` makes a command without `--context` go to `localhost:8080` and fail, unless something is listening there or you are inside a pod.
4. **Name the target in scripts.** Always pass `--context` and `--namespace`. The documentation's advice for scripts is the same: do not rely on context, preferences or other implicit state.
5. **Look before you change.** Run `kubectl diff` before `kubectl apply`. A diff that shows everything as new, for an application you know is running, means you are in the wrong place.
6. **Show the context in your shell prompt.** Useful, but it relies on you reading it.

Context names help too. `kubernetes-admin@kubernetes` is what kubeadm generates for every cluster unless told otherwise; rename it to something that says which cluster it is.

> [!warning] What the delete prompt does not tell you
> `kubectl delete --interactive` asks for confirmation, and the kuberc page suggests making it the default. In the v1.38.0 source the prompt lists the kind and name of each object, but neither the cluster nor the namespace. If staging and production hold objects with the same names, the prompt looks identical on both.

## Commands by purpose

The general form is `kubectl [command] [TYPE] [NAME] [flags]`. Types may be singular, plural or short (`pod`, `pods`, `po`) and are not case-sensitive. Names are case-sensitive. `TYPE/NAME` works too, which lets you mix types.

In scripts, write the type in full with version and group, such as `deployments.v1.apps`. A short name means whatever the server's preferred version is today.

### Looking

| Command | Use it for |
|---|---|
| `kubectl get` | One line per object, or whole objects with `-o yaml` |
| `kubectl describe` | A readable summary of one object plus related information, such as its events |
| `kubectl events` | Events on their own |
| `kubectl explain pod.spec.containers` | Field documentation, from the server's own schema |
| `kubectl api-resources` | Every resource type this server offers, with short names and scope |
| `kubectl api-versions` | Every group and version it serves |
| `kubectl top` | CPU and memory use. Needs a metrics API provider; see [[02 - Metrics and Monitoring]] |

`get` and `describe` differ more than they appear to. `get` prints one kind of object. `describe` may make several API calls and join the results. For a pod it reads the pod, then searches for events about it. Use `describe` for people and `get -o` for programs; the text layout of `describe` is not meant to be parsed.

`explain` reads the OpenAPI v3 document (a machine-readable description of the API) from the cluster you are connected to. That makes it better than a web page for your cluster: it matches your server's version and includes your custom resources. `--recursive` prints the tree of fields, and `--max-depth` limits it.

### Changing

| Command | What it does |
|---|---|
| `kubectl apply -f` | Make the cluster match a manifest. See [[06 - Declarative Management and Server-Side Apply]] |
| `kubectl diff -f` | Show what `apply` would change |
| `kubectl create` | Create, and fail if the object exists |
| `kubectl replace -f` | Overwrite the whole object |
| `kubectl edit` | Fetch, open in an editor, send the change back |
| `kubectl patch`, `label`, `annotate`, `scale`, `set` | Change part of an object |
| `kubectl rollout` | Watch, pause, restart or undo a rollout. See [[04 - ReplicaSets and Deployments]] |
| `kubectl delete` | Delete, then by default wait until the objects are gone |

`delete` has details worth knowing before you need them. It cascades in the background by default, so a Deployment's pods are removed as well. It waits for finalizers, so it can appear to hang; see [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]. With `--timeout` left at zero the wait is one week (read from the source). Pressing Ctrl-C stops the waiting, not the deletion.

> [!warning] Force deletion
> `--force` removes a pod's record without waiting for confirmation that its processes have stopped. For applications that rely on having one copy of each identity, two copies may then run at once and corrupt data. See [[05 - StatefulSets]].

**Dry run** comes in two forms that are easy to confuse:

| | `--dry-run=client` | `--dry-run=server` |
|---|---|---|
| Object sent as a change | No | Yes, marked so that it is not stored |
| Defaults filled in | No | Yes |
| Validation and admission run | No | Yes |
| Permission needed | None for the change itself | The same as for the real change |
| Good for | Generating a manifest | Checking that a change would be accepted |

A common use of the first is `kubectl create deployment web --image=registry.example.com/web:1.4 --dry-run=client -o yaml`, which prints a starting manifest.

**Unknown fields.** kubectl asks the server for strict field validation by default (`--validate=strict`), so a misspelled field is an error. The API's own default for other clients is only a warning. The same manifest can therefore fail with kubectl and pass, minus the misspelled field, through another tool.

### Waiting and comparing in scripts

`kubectl wait` blocks until objects reach a state:

```bash
kubectl wait --for=condition=Available deployment/web --timeout=120s
kubectl wait --for=jsonpath='{.status.phase}'=Running pod/web-0
kubectl wait --for=create secret/web-tls --timeout=30s
kubectl wait --for=delete pod/web-0 --timeout=60s
```

The default timeout is 30 seconds. Zero checks once, and a negative value waits a week. Repeating `--for` requires all of the conditions, checked in order. Two traps:

- Except with `--for=create` and `--for=delete`, the object must already exist. `wait` straight after creating a Deployment can fail because its pods are not there yet.
- `wait` knows only the condition you name. If a Job fails while you wait for `Complete`, you wait for the full timeout.

`kubectl diff` has exit codes made for scripts: **0** means no differences, **1** means differences were found, and **more than 1** means an error. A script using `set -e` stops at 1, so handle it explicitly. Values in Secrets are masked in the output unless you pass `--show-secrets`. `KUBECTL_EXTERNAL_DIFF` selects another diff program.

### Reaching into pods

| Command | What it does | Remember |
|---|---|---|
| `kubectl logs POD` | Print a container's output | `-p` shows the previous instance, which is the one that crashed |
| `kubectl exec POD -- CMD` | Run a command in a running container | The program must exist in the image |
| `kubectl port-forward POD 8080:80` | Listen locally and carry the connection to the pod | TCP only |
| `kubectl cp SRC DEST` | Copy files | Needs `tar` in the container |
| `kubectl attach POD` | Connect to the main process | You are attached to the real process, not to a new shell |
| `kubectl debug POD -it --image=busybox` | Add a temporary container with tools, copy the pod, or open a pod on a node | See [[04 - Troubleshooting Workloads]] |

**Which container.** Without `-c`, kubectl uses the container named in the pod's `kubectl.kubernetes.io/default-container` annotation, otherwise the first one. In the second case it says so with a line that starts `Defaulted container`.

**`logs` with a selector shows only the last 10 lines per container.** With `-l app=web` and no `--tail`, the default changes from everything to 10 lines. Following a selector (`-f -l`) is limited to 5 streams at a time unless you raise `--max-log-requests`. Logs come from the node, so they disappear with the pod; see [[01 - Logging]].

**`exec`.** Everything after `--` is the command. There is no shell unless you start one, so `kubectl exec web-0 -- sh -c 'ls /data | wc -l'` needs the `sh -c`. `-i` passes your input and `-t` asks for a terminal; leave out `-t` in scripts.

**`port-forward` to a Service does not test the Service.** `kubectl port-forward service/web 8080:80` uses the Service only to choose **one** pod and translate the port, then connects to that pod directly. There is no load balancing, and no kube-proxy in the path. It ends when that pod ends. A forward that works tells you the pod answers, not that the Service does. It listens on `localhost` by default; `--address 0.0.0.0` exposes the pod to your whole network with your permissions.

**`cp`** is `exec` running `tar` at the far end. It fails on images without `tar`. The help text recommends using `exec` with `tar` yourself for symlinks, wildcards or file modes.

**`debug`** has three forms: an ephemeral container in a running pod, a modified copy of a pod (`--copy-to`), and a pod on a node (`kubectl debug node/NAME`) that shares the node's host namespaces and mounts its filesystem at `/host`. The node form leaves its pod behind, so delete it afterwards.

`exec`, `attach`, `cp` and `port-forward` need a two-way stream. kubectl uses WebSocket and falls back to the older SPDY protocol if the upgrade fails. The server side of this (`TranslateStreamCloseWebsocketRequests` and `PortForwardWebsockets`) is stable and always on in v1.38. A proxy between you and the API server that does not support WebSocket breaks these commands while `get` keeps working.

A permission detail follows from that change. A WebSocket opens with an HTTP `GET`, which would normally need only the `get` verb. Since v1.35 the server also requires `create` on `pods/exec`, `pods/attach` and `pods/portforward` (feature gate `AuthorizePodWebsocketUpgradeCreatePermission`, stable and locked on in v1.38).

### Asking what you may do

```bash
kubectl auth whoami
kubectl auth can-i create deployments --namespace shop
kubectl auth can-i get pods --subresource=log
kubectl auth can-i list secrets --as=system:serviceaccount:shop:web -n shop
kubectl auth can-i --list --namespace shop
```

`whoami` shows the user name and groups the server derived from your credential. It is the quickest way to settle "which identity am I really using". `can-i` prints `yes` or `no`, and exits with status 1 for `no`. It asks the server, so the answer is right whatever authorization mode the cluster uses. `--list` can be incomplete when an authorizer cannot list its rules: trust what it shows, but do not take a missing line as proof of a denial. `--as` needs impersonation permission.

`can-i` covers authorization only. A request that is allowed can still be rejected by admission control; `--dry-run=server` tests both.

### Raw API access

```bash
kubectl get --raw /version
kubectl get --raw '/readyz?verbose'
kubectl get --raw /apis/apps/v1/namespaces/shop/deployments
```

`--raw` sends your path with your kubeconfig's credentials and prints the body unchanged. It reaches endpoints that are not objects, such as health checks and `/metrics`.

`kubectl proxy` does the same for other programs. It listens on `127.0.0.1:8001` by default and adds your credentials to each request, so `curl http://127.0.0.1:8001/api/v1/nodes` works without a token.

> [!warning] kubectl proxy lends out your identity
> Anything that can reach the proxy acts as you. The documentation warns specifically against browsing to untrusted pods or services through it, because the content they serve gains access to the API with your credentials. Use `--reject-methods='POST,PUT,PATCH,DELETE'` when you only need to read.

## Shaping output

### Formats

| Flag | Result | Best for |
|---|---|---|
| (none) | Table, with columns chosen by the server | People |
| `-o wide` | Table with more columns, such as a pod's node | People |
| `-o yaml`, `-o json` | Whole object | Reading everything; piping to `jq` |
| `-o kyaml` | Whole object in KYAML, a stricter subset of YAML with explicit braces and quoted strings (stable since v1.37) | Avoiding YAML's indentation and type surprises |
| `-o name` | `type/name` | Feeding another command |
| `-o jsonpath=...` | Selected fields | Single values in scripts |
| `-o custom-columns=...` | Your own table | Reports |
| `-o go-template=...` | Go template | Logic that JSONPath cannot express |

The default table is built by the **server**. kubectl asks for a `Table` and prints what it receives, which is how `kubectl get` shows sensible columns for custom resources it has never heard of. `--server-print=false` turns this off.

`-o yaml` and `-o json` leave out `metadata.managedFields` unless you add `--show-managed-fields`.

### JSONPath

JSONPath is a small language for picking fields out of JSON. Expressions go in braces, and text outside them is printed as it is.

| Expression | Meaning |
|---|---|
| `{.metadata.name}` | A field of one object |
| `{.items[*].metadata.name}` | A field of every object in a list |
| `{.items[0]}`, `{.items[-1:]}` | First element; last element |
| `{.status.conditions[?(@.type=="Ready")].status}` | Filter by a value |
| `{.metadata.labels.app\.kubernetes\.io/name}` | A key that contains dots: escape them |
| `{range .items[*]}{.metadata.name}{"\t"}{.status.phase}{"\n"}{end}` | Loop, one line per object |

Use single quotes around the whole expression in a Linux shell, so the shell leaves `$`, `*` and the inner double quotes alone.

Three surprises:

- Several names or one: `get pods` returns a list, so paths start at `.items`. `get pod web-0` returns one object, so they do not.
- A missing field prints nothing, with no error (`--allow-missing-template-keys` defaults to true). A typing mistake and an empty field look the same.
- Regular expressions are not supported. Use `-o json` with `jq`.

### Custom columns, sorting and filtering

```bash
kubectl get pods -o custom-columns='NAME:.metadata.name,NODE:.spec.nodeName,IMAGE:.spec.containers[*].image'
kubectl get pods --sort-by=.metadata.creationTimestamp
kubectl get pods -l app=web,tier!=cache
kubectl get pods --field-selector=status.phase=Running
```

Selectors (`-l`, `--field-selector`) are applied by the server, so less data travels. Sorting and JSONPath filters run in kubectl after everything has arrived. On a large cluster that difference matters: prefer a selector to a JSONPath filter. In the source, `--sort-by` also turns off chunked listing, so the whole list comes in one response. Labels and selectors are covered in [[07 - Namespaces, Labels, Annotations and Selectors]].

## What runs where

| Step | Client (kubectl) | Server |
|---|---|---|
| Choosing cluster, user and default namespace | Yes | |
| Short names to resource types | kubectl, using discovery data from the server | Supplies the data |
| Reading files, kustomize builds | Yes | |
| Client-side `apply`: computing the merge patch | Yes | Applies the patch |
| Server-side `apply`: merging and ownership | | Yes |
| `diff`: working out the would-be object | Sends a dry-run request, then runs `diff` locally | Computes the result |
| Field validation, defaulting, admission | | Yes |
| Table columns | Prints | Chooses and fills |
| `describe` layout | Yes | |
| Label and field selectors | | Yes |
| Sorting, JSONPath, custom columns | Yes | |
| `wait`, `rollout status` | Watches and decides | Sends updates |
| `drain` | Lists the pods and requests each eviction | Checks each eviction against disruption budgets |
| Deleting dependents | | Garbage collector |

The practical rule: **what runs in the client stops when the client stops, and depends on the client's version**. Interrupt `drain` and the node stays half drained. Delete a Deployment and close your laptop, and the pods still go.

### The discovery cache

To turn `po` into `/api/v1/.../pods`, kubectl asks the server which resources exist and caches the answer on disk under `$HOME/.kube/cache`, for 6 hours. If a custom resource definition was removed, kubectl may still believe in it until then. Running `kubectl api-resources` refreshes the cache. `--cache-dir` moves it, which helps on machines where the home directory is read-only.

## Preferences: kuberc

A **kuberc** file holds your personal kubectl settings, apart from cluster access. It is stable in v1.38, with the format `kubectl.config.k8s.io/v1`; the `v1beta1` and `v1alpha1` formats are deprecated. The default location is `$HOME/.kube/kuberc`. `--kuberc` or the `KUBERC` variable selects another file, and `KUBERC=off` disables it.

```yaml
apiVersion: kubectl.config.k8s.io/v1
kind: Preference
defaults:
- command: delete
  options:
  - name: interactive
    default: "true"
- command: apply
  options:
  - name: server-side
    default: "true"
aliases:
- name: getn
  command: get
  prependArgs: ["nodes"]
  options:
  - name: output
    default: wide
```

`defaults` changes the default value of a flag, and a flag typed on the command line still wins. `aliases` adds new command names; they cannot replace built-in commands, and may contain only letters. The settings above, apart from the alias, are among the defaults the kubectl maintainers suggest.

> [!tip] Scripts should set KUBERC=off
> Preferences follow the person, not the script. A colleague's `delete --interactive` default would make your cleanup script stop and wait for an answer. Rule of thumb: export `KUBERC=off` at the top of shared scripts. Test it by running the script once with a kuberc that sets an unusual default. One side effect: `KUBERC=off` skips the whole file, so your `credentialPluginPolicy` does not apply either. If you rely on that policy, leave kuberc on and set the flags that matter in every call, because a typed flag wins ([[04 - Writing kubectl Plugins and Login Plugins]]).

## Plugins and Krew

A plugin is any executable on your `PATH` whose name starts with `kubectl-`. The file `kubectl-foo` becomes `kubectl foo`. There is no registration.

- Dashes separate subcommands: `kubectl-foo-bar` is `kubectl foo bar`. An underscore in the file name stands for a dash in the command.
- The longest matching name wins, and the remaining words become arguments.
- Plugins cannot replace built-in commands. They cannot add subcommands to them either, except under `create`.
- If two directories hold the same name, the first in `PATH` wins. `kubectl plugin list` warns about this.
- A plugin inherits your environment, including `KUBECONFIG`, and must parse its own flags. `--context` given to a plugin does something only if the plugin supports it.

[Krew](https://krew.sigs.k8s.io) is the plugin manager maintained by the Kubernetes SIG CLI community (the special interest group for command-line tools) (latest release v0.5.0, checked 2026-12-28). `kubectl krew update`, `search`, `install`, `upgrade` and `uninstall` do what their names say.

> [!warning] Plugins run as you
> The documentation states that plugins in the Krew index are not audited for security. A plugin is an ordinary program with access to your files and your cluster credentials.

## Version skew

kubectl is supported within **one minor version** of the API server, older or newer. With a v1.38 server, use kubectl v1.37, v1.38 or, once it is released, v1.39. If a highly available control plane is part-way through an upgrade and runs v1.37 and v1.38 together, only kubectl v1.37 and v1.38 are within one version of both.

`kubectl version` prints both versions, and warns when they are too far apart. Outside the range most commands still appear to work, which is the danger: the failures are partial, such as a field that is unknown to one side. If you manage clusters of different ages, keep several kubectl versions installed. See [[06 - Upgrades, Version Skew and API Deprecations]].

## Verbosity and reading the HTTP calls

`-v=N` makes kubectl log what it does to standard error. From level 6 it shows its HTTP requests. The documentation describes the levels; the right-hand column is a summary of the v1.38.0 source:

| Level | Documented as | In detail |
|---|---|---|
| `-v=6` | Display requested resources | Method, URL, status and time for each request |
| `-v=7` | Display HTTP request headers | Adds request headers |
| `-v=8` | Display HTTP request contents | Adds response headers and bodies, cut to 1,024 bytes |
| `-v=9` | Display HTTP request contents without truncation | Adds an equivalent `curl` command and connection timings. Bodies are cut to 10,240 bytes |

Level 6 answers most questions: which server, which path, which namespace, which status, how slow. Level 8 answers "what exactly did I send".

> [!warning] Verbose output contains secrets
> The `Authorization` header is masked in this output, but request and response **bodies are not** (read from the source). `kubectl get secret web-tls -o yaml -v=8` writes the secret's data to the log. Do not paste output from level 8 or above into a ticket without reading it.

kubectl also labels its requests: it sends a `Kubectl-Command` header with the command name and a `Kubectl-Session` header that ties together the requests of one invocation.

## Worked examples

> [!info] These examples are illustrative
> Nothing here was run on a cluster. The sequences and numbers are derived from the documentation and the kubectl v1.38.0 source code.

### Two kubeadm clusters that hide each other

kubeadm names its cluster `kubernetes` unless configured otherwise, and names the admin context `kubernetes-admin@kubernetes`. Suppose you copy the admin files of two clusters and set `KUBECONFIG=a.conf:b.conf`.

| Entry | In `a.conf` | In `b.conf` | After merging |
|---|---|---|---|
| cluster `kubernetes` | `https://192.0.2.10:6443` | `https://192.0.2.20:6443` | `https://192.0.2.10:6443` |
| user `kubernetes-admin` | certificate A | certificate B | certificate A |
| context `kubernetes-admin@kubernetes` | A's | B's | A's |
| `current-context` | the same name | the same name | the same name |

1. Every key in `b.conf` already exists, so all of `b.conf` is discarded.
2. `kubectl config get-contexts` lists one context. There is no error and no warning.
3. Every command goes to cluster A, whatever you intended.

The dangerous version is a partial clash: `b.conf` has its context renamed to `cluster-b`, but the cluster entry is still called `kubernetes`. The context `cluster-b` now exists and points to a cluster called `kubernetes`, which is **A's** address. Before merging files, rename the cluster, the user and the context in each one. To check, run `kubectl config view --minify --context=cluster-b` and read the `server` line.

### One `kubectl get pods`, request by request

Take the context `staging-shop` from the first example and a namespace holding 1,200 pods.

1. kubectl loads the kubeconfig. Context `staging-shop` gives the server `https://staging.example.com:6443`, the user `alice-staging` and the namespace `shop`.
2. It needs to know what `pods` means. If the discovery cache is older than 6 hours or absent, it sends `GET /api` and `GET /apis`.
3. It lists the pods in chunks, 500 at a time by default (`--chunk-size`), asking for a table:
   - `GET /api/v1/namespaces/shop/pods?limit=500` returns 500 rows and a continue token
   - The same path with `continue=...` returns 500 more
   - A third request returns the last 200

   500 + 500 + 200 = 1,200, so three requests.
4. It prints the table.

At `-v=6` you would expect one `Response` line for each request, with `verb`, `url`, `status` and `milliseconds`. Adding `-l app=web`, where 40 pods match, brings step 3 down to one request. Filtering the same 40 with JSONPath still takes all three.

### Client-side and server-side apply compared

You apply a manifest for a Deployment that already exists, changing the image.

| Step | Client-side (`kubectl apply`) | Server-side (`kubectl apply --server-side`) |
|---|---|---|
| 1 | `GET` the live Deployment | |
| 2 | Compare the manifest, the last-applied annotation and the live object; compute a patch | |
| 3 | `PATCH` with only the difference | `PATCH` with the whole manifest |
| 4 | Server stores the result | Server merges, checks field ownership and stores the result |
| If nothing changed | No `PATCH` is sent; prints `unchanged` | The `PATCH` is still sent |
| If someone else owns the field | Usually overwritten | Conflict error, unless `--force-conflicts` |

In the first column the decision about what changed is made on your machine. In the second it is made by the server, so every client gets the same answer. [[06 - Declarative Management and Server-Side Apply]] explains both in full.

### What `auth can-i` sends

`kubectl auth can-i create deployments --namespace shop` creates this object with a `POST`:

```yaml
apiVersion: authorization.k8s.io/v1
kind: SelfSubjectAccessReview
spec:
  resourceAttributes:
    namespace: shop
    verb: create
    group: apps
    resource: deployments
```

The object is never stored. The server runs its authorizers and returns the same object with `status.allowed` filled in. kubectl prints `yes` or `no`, and sets its exit status.

## Good practice

- **Documented:** in scripts, use a machine-readable output format, fully qualified resource names, and no implicit state. Pass `--context` and `--namespace`.
- **Documented:** use kubeconfig files only from sources you trust. Consider an allowlist for credential plugins.
- **Documented:** prefer credential plugins to stored passwords.
- **Documented:** keep kubectl within one minor version of every API server you use it with.
- **Rule of thumb:** keep one kubeconfig file per cluster, with unique names inside each. It avoids the merge clash shown above. Test with `kubectl config view --minify` for each context.
- **Rule of thumb:** keep kubeconfig files readable only by you (mode 0600). kubectl creates new ones that way, but it does not tighten an existing file. Check with `ls -l`.
- **Rule of thumb:** never use `insecure-skip-tls-verify` outside a throwaway cluster. Without the check, anyone on the network path can pose as the API server and collect your token. If the certificate's name does not match, set `tls-server-name` instead.
- **Rule of thumb:** change shared environments from version control, not from a terminal. Use kubectl there to look. See [[03 - GitOps and Progressive Delivery]].
- **Rule of thumb:** use `diff`, or `--dry-run=server`, before any change you would not want to undo by hand.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `The connection to the server localhost:8080 was refused - did you specify the right host or port?` | No kubeconfig found, or no current context | Check `KUBECONFIG` and `kubectl config current-context` |
| `error: context "x" does not exist` | Wrong `--context`, or the file that defines it is not loaded | `kubectl config get-contexts`, then check `KUBECONFIG` |
| `Unable to connect to the server:` followed by a certificate error | The CA in the kubeconfig does not match the server, or the certificate lacks the name you used | Get the right CA data, or set `tls-server-name`. Do not skip verification |
| `Unable to connect to the server:` followed by a timeout | Network path, VPN, firewall or proxy | Test with `curl -k https://HOST:6443/version` from the same machine |
| `error: You must be logged in to the server (...)` | HTTP 401: the credential is missing, expired or not recognised | Log in again; check the certificate's expiry |
| `Error from server (Forbidden): ...` | HTTP 403: you were recognised but not allowed | `kubectl auth whoami`, then `kubectl auth can-i` |
| `exec: executable example-login not found` | The credential plugin is not installed or not on `PATH` | Install it; compare `PATH` in the failing environment |
| `exec plugin is configured to use API version ..., plugin returned version ...` | Plugin and kubeconfig disagree on the version | Update the plugin, or regenerate the kubeconfig |
| `the server doesn't have a resource type "x"` | Spelling, wrong cluster, missing custom resource definition, or a stale cache | `kubectl api-resources` |
| `No resources found in x namespace.` | Often the wrong namespace rather than no objects | Add `-A`, or check the context's namespace |
| `the namespace from the provided object "a" does not match the namespace "b"...` | The manifest names one namespace and `-n` another | Drop `-n`, or fix the manifest |
| `exec`, `logs -f` or `port-forward` fail while `get` works | A proxy blocks upgraded or long-lived connections, or the API server cannot reach the node | Try from a network without the proxy; see [[06 - Troubleshooting Clusters and Nodes]] |
| `delete` never returns | A finalizer is waiting for its controller | Look at `metadata.finalizers`; find that controller |

## Debugging

Work from the outside in:

1. **Which target?** `kubectl config view --minify` shows the server, user name and namespace in force. Add `--context` if you used it.
2. **Which identity?** `kubectl auth whoami`. This also proves that the network, TLS and login all work.
3. **Which request?** Repeat the command with `-v=6` and read the URL and status:

| What you see | Meaning |
|---|---|
| No request at all | kubectl stopped earlier: kubeconfig, plugin or arguments |
| Request, no status | Network or TLS |
| 401 | Not authenticated |
| 403 | Authenticated, not authorized; or rejected by an admission step |
| 404 | Wrong name, namespace, version or cluster |
| 409 | Conflict: the object already exists or has changed |
| 422 | The object is invalid; the message names the field |
| 429 | The server is asking clients to slow down |
| 5xx | Server side, or a webhook or aggregated API behind it |

4. **Rule out your own settings.** `KUBERC=off` removes preferences, and also your policy for credential plugins. `--kubeconfig` with one file removes merging. A plugin or a shell alias may be standing in for the command you think you are running.

`KUBERNETES_EXEC_INFO` is set only for the plugin process, so to debug a credential plugin, run its command by hand and check that it prints valid JSON with a `status`.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Verbosity 9 | Contents "without truncation" (kubectl Quick Reference) | Cuts bodies at 10,240 bytes; level 10 does not cut (`staging/src/k8s.io/client-go/rest/request.go`) | Use `-v=10` for a complete body |
| Two credentials on one user | Conflicting techniques fail (Organizing Cluster Access Using kubeconfig Files) | Only `token` together with `username`/`password` is rejected. A client certificate plus a token is accepted (`staging/src/k8s.io/client-go/tools/clientcmd/validation.go`) | Keep one method per user; do not expect an error for a mixture. Confirm with `auth whoami` |
| kubectl in a pod | It first checks whether it is in a cluster (Command line tool) | It loads the kubeconfig first, and uses the service account only if that is empty or equal to the defaults (`staging/src/k8s.io/client-go/tools/clientcmd/merged_client_builder.go`) | A kubeconfig in the image or in `KUBECONFIG` overrides the pod's service account |
| `kubectl debug` profile | `legacy` is the default (Debug Running Pods) | The default is `general`; `legacy` is planned for removal in v1.39 (`staging/src/k8s.io/kubectl/pkg/cmd/debug/`) | Pass `--profile` explicitly |
| Validation fallback | When a server lacks field validation, kubectl validates on the client (Kubernetes API Concepts) | The fallback checks only for duplicate keys, not unknown fields (`staging/src/k8s.io/kubectl/pkg/cmd/util/factory_client_access.go`; `CHANGELOG/CHANGELOG-1.38.md`, pull request 143328) | A misspelled field may pass unnoticed there. Read the object back after applying |
| Disabling kuberc | The flag reference offers `KUBECTL_KUBERC=false` as well as `KUBERC=off` | Only `KUBERC=off` is read (`staging/src/k8s.io/kubectl/pkg/kuberc/kuberc.go`) | Use `KUBERC=off` |
| Plugin environment | No plugin-specific variables are created (Extend kubectl with plugins) | Since v1.37, `KUBECTL_PATH` is set to the path of the running kubectl (`staging/src/k8s.io/kubectl/pkg/cmd/plugin.go`; `CHANGELOG/CHANGELOG-1.37.md`, pull request 138694) | A plugin can use it to call the same kubectl binary, but it is absent with kubectl v1.36 and older, and the plugins page does not mention it |

> [!warning] A kubeconfig inside a container changes who you are
> Because of the third row, a kubeconfig baked into an image silently replaces the pod's limited service account with whatever identity the file holds. Do not ship one in an image, and check `kubectl auth whoami` when a pod has more or less access than you expect.

## Checklist

- [ ] I can say which file, context and namespace my next command will use
- [ ] Cluster, user and context names are unique across all my kubeconfig files
- [ ] Production is a separate file or context, and my everyday identity there is read-only
- [ ] Scripts pass `--context` and `--namespace`, and set `KUBERC=off`, or set every flag that matters if a credential plugin policy must stay in force
- [ ] No kubeconfig of mine has `insecure-skip-tls-verify: true` or a stored password
- [ ] Kubeconfig files have mode 0600 and are not in version control or container images
- [ ] Credential plugins are limited by an allowlist
- [ ] `kubectl version` shows at most one minor version between client and server
- [ ] I run `kubectl diff` before `kubectl apply`

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Trace the requests.** Run the same `get` twice with `-v=6`, first after deleting the discovery cache and then again straight away. Observe which requests disappear the second time, and find the one that asks for your objects.
2. **Hide a cluster.** Write two small kubeconfig files that use the same cluster name with different server addresses, and merge them with `KUBECONFIG`. Observe which address survives. Then reverse the order. (This one needs no cluster.)
3. **Prove that port-forward skips the Service.** Forward a local port to a Service with several pods behind it, and send many requests to something that reports the pod's name. Observe how many different pods answer, and what happens when you delete the one that does.
4. **Compare the two dry runs.** Take a minimal Deployment manifest and print it as YAML with each kind of dry run. Observe which fields appear only in the server's version.

## Sources

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Organizing Cluster Access Using kubeconfig Files, `/docs/concepts/configuration/organize-cluster-access-kubeconfig/`
- Configure Access to Multiple Clusters, `/docs/tasks/access-application-cluster/configure-access-multiple-clusters/`
- kubeconfig (v1), `/docs/reference/config-api/kubeconfig.v1/`
- Command line tool (kubectl), `/docs/reference/kubectl/`, with the generated command pages under `/docs/reference/kubectl/generated/`
- kubectl Usage Conventions, `/docs/reference/kubectl/conventions/`
- JSONPath Support, `/docs/reference/kubectl/jsonpath/`
- kubectl Quick Reference, `/docs/reference/kubectl/quick-reference/`
- Kubectl user preferences (kuberc), `/docs/reference/kubectl/kuberc/`
- KYAML Reference, `/docs/reference/encodings/kyaml/`
- Extend kubectl with plugins, `/docs/tasks/extend-kubectl/kubectl-plugins/`
- Authenticating, section "client-go credential plugins", `/docs/reference/access-authn-authz/authentication/`
- Authorization, `/docs/reference/access-authn-authz/authorization/`
- Kubernetes API Concepts, sections on field validation and dry run, `/docs/reference/using-api/api-concepts/`
- Use Port Forwarding to Access Applications in a Cluster, `/docs/tasks/access-application-cluster/port-forward-access-application-cluster/`
- Debug Running Pods, `/docs/tasks/debug/debug-application/debug-running-pod/`
- Version Skew Policy, `/releases/version-skew-policy/`
- Feature gate descriptions for `AuthorizePodWebsocketUpgradeCreatePermission`, `TranslateStreamCloseWebsocketRequests` and `PortForwardWebsockets`, `/docs/reference/command-line-tools-reference/feature-gates/`

Enhancement proposals (the GitHub repository `kubernetes/enhancements`): KEP-3104 Introduce kuberc; KEP-4006 Transition from SPDY to Websockets; KEP-5295 KYAML; KEP-859 Kubectl Commands In Headers.

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `staging/src/k8s.io/client-go/tools/clientcmd/` (loading, merging, validation, writing)
- `staging/src/k8s.io/client-go/plugin/pkg/client/auth/exec/exec.go` (credential plugins)
- `staging/src/k8s.io/client-go/transport/round_trippers.go` and `staging/src/k8s.io/client-go/rest/request.go` (verbosity)
- `staging/src/k8s.io/cli-runtime/pkg/genericclioptions/` (flags, discovery cache, command headers)
- `staging/src/k8s.io/kubectl/pkg/cmd/` and `staging/src/k8s.io/kubectl/pkg/kuberc/`
- `CHANGELOG/CHANGELOG-1.38.md` (kubectl changes)
- `cmd/kubeadm/app/util/kubeconfig/kubeconfig.go` and `cmd/kubeadm/app/phases/kubeconfig/kubeconfig.go` (default names)

Krew: quickstart at `krew.sigs.k8s.io/docs/user-guide/quickstart/` (read 2026-12-28) and the release tags of the GitHub repository `kubernetes-sigs/krew`.

## Self-check questions

1. `KUBECONFIG=a:b`, and both files define a user `dev`. In `a` it has only a `token`; in `b` it has a `client-certificate`. What does the merged `dev` contain?
2. You run `kubectl config use-context production` in one terminal. What happens in another terminal that is already open?
3. Why does a missing kubeconfig produce an error about `localhost:8080`?
4. A port-forward to a Service works, but other pods cannot reach that Service. Why is this not a contradiction?
5. Why might a pipeline step fail with a kubeconfig that works on your laptop, when the user entry has `interactiveMode: Always`?
6. `kubectl diff` exits with status 1 in your pipeline. Is that an error?
7. You want the 30 pods labelled `app=web` out of 20,000. Why is `-l` better than a JSONPath filter?
8. Your kubectl is v1.36 and the server is v1.38. Is that supported?

> [!success]- Answers
> 1. Only the `token` from `a`. Entries are taken whole from the first file; the second file's fields are discarded.
> 2. If both use the same kubeconfig file, its next command goes to production as well. The current context is stored in the file, not in the terminal.
> 3. With no server configured, kubectl falls back to the default address `http://localhost:8080`, where normally nothing is listening.
> 4. The forward uses the Service only to pick a pod and a port, then goes straight to that pod. It tests neither the Service address nor kube-proxy.
> 5. `Always` means the plugin needs a terminal on standard input. The pipeline has none, so the plugin is not run and an error is returned.
> 6. No. 1 means differences were found. Only values above 1 are errors.
> 7. The server applies the label selector, so only 30 pods are sent. A JSONPath filter runs in kubectl, after all 20,000 have been transferred.
> 8. No. The limit is one minor version in either direction, and this is two.

**Next:** [[06 - Declarative Management and Server-Side Apply]]
