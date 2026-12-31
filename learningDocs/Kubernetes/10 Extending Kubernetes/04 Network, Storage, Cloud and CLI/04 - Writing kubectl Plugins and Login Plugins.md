#kubernetes #extending

# Writing kubectl Plugins and Login Plugins

> [!abstract] What you will learn
> - How kubectl finds a plugin, which file wins when several match, and what the plugin gets from kubectl.
> - How to build a complete plugin in Go with `k8s.io/cli-runtime`: flags, namespaces, any resource type, every output format, server-side columns, watch, and safe changes.
> - How to make a deleting command hard to misuse, and how to give scripts clean output and exit codes.
> - How to write a small shell plugin that does not mix two clusters.
> - How completion, version skew and distribution with Krew work.
> - How client-go talks to a login plugin, what it keeps in memory, and when it asks again.
> - How to write a login plugin for OpenID Connect that survives ten kubectl processes at once, a revoked token and a curious neighbour on the same machine.
> - How to test both kinds against a real API server without touching your own cluster.

## Summary

There are two kinds of plugin on the client side, and they share nothing except the word.

A **kubectl plugin** is a program named `kubectl-something` on your `PATH`. `kubectl something` starts it. kubectl passes the arguments on and gets out of the way. Everything else, such as reading the kubeconfig, finding the namespace and printing a table, is the plugin's own work. The library `k8s.io/cli-runtime` does most of it in the same way as kubectl.

A **login plugin** (the documentation says exec credential plugin) is a program that a kubeconfig names. client-go starts it, and it prints a credential as JSON. Every program built on client-go can use it: kubectl, Helm, a controller on your laptop, and also your own kubectl plugin.

This chapter builds one of each. `kubectl expiry` gives objects an end date and removes them after it. `example-login` logs a person in with OpenID Connect (OIDC), a standard for login through an identity provider. The first versions of both are short, and both have faults that no quick test shows:

1. **A plugin that ignores `--context` acts on the wrong cluster.** A careless shell plugin printed the Deployments of one context and the Pods of another in one answer.
2. **A list that was right a minute ago is not permission to delete.** The final version deletes only the exact object, in the exact version, that the person saw.
3. **Ten kubectl processes at once can end a login.** With a simple token cache, the identity provider cancelled the login in 11 to 19 of 20 rounds. No kubectl reported an error at that moment. The failure came at the next expiry.
4. **client-go never tells a login plugin that a token was refused.** A plugin that trusts its own cache hands out the same dead token for ever.

The user's side of kubeconfig, kuberc and plugins is in [[05 - kubectl and kubeconfig]]. How the API server checks tokens and certificates is in [[02 - Authentication]]. This chapter is the author's side.

## Is a plugin the right tool?

| You want to | Use | Why |
|---|---|---|
| Shorten a command that you type often | An alias in kuberc, or a shell alias | No program to maintain |
| Show other columns of one type | `-o custom-columns`, or `additionalPrinterColumns` in your CRD | The second helps every user of the type |
| Combine several requests into one answer for a person | A kubectl plugin | It runs with the person's rights, only when asked |
| Keep something true all the time | A controller, see [[04 - Writing Controllers with controller-runtime]] | A plugin runs only when somebody starts it |
| Forbid something | An admission policy | A plugin can be left out by anyone who uses plain kubectl |
| Give people short-lived credentials | A login plugin | It is the only one that every client-go program uses |

The plugin of this chapter shows the border. It deletes expired objects when a person says so. If objects must disappear on time, without a person, you need a controller.

> [!info] What was run
> All programs of this chapter were compiled with Go 1.27 and the `k8s.io` modules at v0.38.0. The released kubectl v1.38.0 for Linux started them against a real API server v1.38.0 and etcd from envtest, on 127.0.0.1. The identity provider is a small one of our own.

| Part | Tested with | Result |
|---|---|---|
| Lookup, shadowing, `create`, `plugin list`, environment, exit codes | Real kubectl, small plugins in several directories | Pass |
| `kubectl expiry` | All output formats, three types at once with a CRD, watch, dry run, conflicts, deletion while the object changes, Ctrl-C | Pass |
| Shell plugin | Quoting, two contexts, a context that changes in the middle, defaults and a policy in kuberc | Pass |
| Completion | `kubectl __complete`, which the shell scripts also call | Pass |
| `example-login` | Browser and device flow, both API versions, ten processes at once (140 rounds), a refused token, expiry, client certificates, file modes, a killed login, broken answers of the provider | Pass |
| Credential plugin policy | Six settings, with kubectl and with our plugin | Pass |
| Krew v0.5.0 | Validation of the manifest, installation for three platforms, a changed archive | Pass |

The suite has 36 tests, takes about 50 seconds, and passed three times in a row. **Not run:** Windows and macOS (the programs were only compiled for them), a real browser, a real identity provider, and a pull request to the Krew index.

## How kubectl finds and starts a plugin

There is no registration. When you type a command, kubectl first looks for a built-in command. Only if there is none does it search the directories in `PATH`.

The search works like this:

1. kubectl collects the words up to the first one that starts with `-`.
2. In each word, it replaces every dash by an underscore.
3. It joins the words with dashes and puts `kubectl-` in front.
4. It looks for that file. If there is none, it drops the last word and tries again.
5. The words that were not part of the name become the arguments of the plugin.

So the longest name wins. With plugins named `kubectl-foo`, `kubectl-foo-bar`, `kubectl-foo-bar-baz`, `kubectl-open_svc`, `kubectl-version`, `kubectl-create-shop`, `kubectl-create` and `kubectl-get-lost` on the `PATH`, the real kubectl did this:

| Command | What ran | Why |
|---|---|---|
| `kubectl foo` | `kubectl-foo` | Exact name |
| `kubectl foo bar baz` | `kubectl-foo-bar-baz`, no arguments | The longest name wins |
| `kubectl foo bar buz --x` | `kubectl-foo-bar` with `buz --x` | `kubectl-foo-bar-buz` does not exist |
| `kubectl foo --x bar` | `kubectl-foo` with `--x bar` | The search stops at the first flag |
| `kubectl foo-bar` | Error: `unknown command "foo-bar"` | A dash inside a word means `kubectl-foo_bar` |
| `kubectl open-svc a` | `kubectl-open_svc` with `a` | Dash becomes underscore |
| `kubectl open_svc a` | `kubectl-open_svc` with `a` | The underscore works too |
| `kubectl version --client` | The built-in command | A plugin never replaces a built-in command |
| `kubectl create shop blue` | `kubectl-create-shop` with `blue` | `create` is the only built-in command that can be extended |
| `kubectl create stall` | Error: `Unexpected args: [stall]` | kubectl does not fall back to a plugin named `kubectl-create` |
| `kubectl get lost` | Error: no such resource type | `get` cannot be extended |
| `kubectl --namespace x foo` | Error: `flags cannot be placed before plugin name: --namespace` | kubectl does not know the flags of the plugin |

The last row surprises users most. Write it into your help text: flags come after the plugin name.

> [!tip] Choose the file name first
> A plugin called `kubectl-shop-restart` appears as `kubectl shop restart`. If somebody later installs `kubectl-shop`, both work, and the longer name wins for `restart`. If you want `kubectl shop-restart`, the file must be `kubectl-shop_restart`.

### What the plugin gets

On Linux and macOS, kubectl does not start a child process. It calls `exec`, so the plugin **replaces** kubectl. The process keeps its number, its terminal, its standard streams and its place in a pipe. Two things follow:

- The exit code of the plugin is the exit code of the command. A plugin that ended with 7 made `kubectl seven` end with 7.
- Ctrl-C and other signals reach the plugin directly. Nothing cleans up after it.

On Windows there is no such call. kubectl starts a child and waits. Reading the source, any failure of the plugin makes kubectl itself end with 1, so do not promise other exit codes to Windows users. This was not run.

The plugin gets all environment variables of kubectl, among them `KUBECONFIG` and `KUBERC`. Since v1.37 there is one more, `KUBECTL_PATH`. It holds the path of the kubectl that started the plugin, and replaces a value that was there before. Links are followed on Linux: in the test, kubectl was started through a link, and the variable named the real file. A plugin that calls kubectl should use this path, so that it does not call another version by accident. It must still work without it, because older versions do not set it, and because a user can start the plugin by its file name.

Nothing else is passed. kubectl does not tell the plugin the namespace, the context or the server. Old variables such as `KUBECTL_PLUGINS_CURRENT_NAMESPACE` are gone.

### What `kubectl plugin list` tells you

The command reads every directory in `PATH` and lists all files that begin with `kubectl-`. It also warns, and then ends with exit code 1. This is real output, with the directories renamed to `/a` to `/d`:

```text
The following compatible plugins are available:

/a/kubectl-foo
/b/kubectl-foo
/c/kubectl-version
/d/kubectl-plain

  - warning: /b/kubectl-foo is overshadowed by a similarly named plugin: /a/kubectl-foo
  - warning: kubectl-version overwrites existing command: "kubectl version"
  - warning: /d/kubectl-plain identified as a kubectl plugin, but it is not executable
error: 3 plugin warnings were found
```

Read the second warning in the right direction. The plugin does not overwrite anything. The built-in command wins, and the plugin can never run.

### Where kuberc comes in

kuberc is the file with your kubectl preferences, stable since v1.38. It meets plugins in three places, all tried with kubectl v1.38.0:

- **Aliases come before plugins.** With an alias `foo`, `kubectl foo` ran the alias, although `kubectl-foo` was on the `PATH`.
- **An alias cannot point to a plugin.** kubectl refused to run at all: `command "foo" not found to set alias "f": [foo]`.
- **Default flags do not reach a plugin.** An entry in `defaults` for a plugin had no effect.

So your plugin cannot expect that `defaults` for namespace or output apply to it. kuberc also holds the credential plugin policy. That one matters for plugin authors, see "Security of plugins".

## Stage 1: a plugin that knows where it is

Many bad days begin with a command that ran in the wrong place. So the first stage does only one thing: it finds out where it would act, in exactly the way of kubectl.

```go
// Stage 1: a plugin that knows where it is.
package main

import (
	"fmt"
	"os"

	"github.com/spf13/cobra"
	"k8s.io/cli-runtime/pkg/genericclioptions"
)

func main() {
	flags := genericclioptions.NewConfigFlags(true)
	cmd := &cobra.Command{
		Use:          "kubectl expiry",
		SilenceUsage: true,
		Args:         cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			loader := flags.ToRawKubeConfigLoader()
			raw, err := loader.RawConfig()
			if err != nil {
				return err
			}
			context := raw.CurrentContext
			if *flags.Context != "" {
				context = *flags.Context
			}
			namespace, explicit, err := loader.Namespace()
			if err != nil {
				return err
			}
			config, err := flags.ToRESTConfig()
			if err != nil {
				return err
			}
			fmt.Fprintf(cmd.OutOrStdout(), "context %q, server %s, namespace %s (given by flag: %t)\n", context, config.Host, namespace, explicit)
			return nil
		},
	}
	flags.AddFlags(cmd.PersistentFlags())
	if err := cmd.Execute(); err != nil {
		os.Exit(1)
	}
}
```

`genericclioptions.ConfigFlags` brings about twenty flags, among them `--kubeconfig`, `--context`, `--namespace`, `--as` and `--token`. It also reads `KUBECONFIG`, merges several files, and falls back to the service account inside a Pod. Do not write this yourself.

Three methods matter:

| Method | Returns | Use it for |
|---|---|---|
| `ToRawKubeConfigLoader().RawConfig()` | The kubeconfig as written | The name of the context, for messages |
| `ToRawKubeConfigLoader().Namespace()` | The namespace, and whether a flag set it | Every request to namespaced objects |
| `ToRESTConfig()` | Address and credentials for client-go | Clients |

```text
$ kubectl-expiry
context "envtest", server https://127.0.0.1:39805, namespace default (given by flag: false)
$ kubectl-expiry -n shop-1
context "envtest", server https://127.0.0.1:39805, namespace shop-1 (given by flag: true)
```

`RawConfig` does not apply the `--context` flag to `CurrentContext`. That is why the program looks at the flag itself.

> [!warning] Never read the kubeconfig by hand
> A plugin that opens `~/.kube/config` ignores `KUBECONFIG`, `--context`, merged files and login plugins. It works on the author's machine and acts on the wrong cluster on the next one.

## Stage 2: any resource type

The user types `deployments`, `deploy`, `deploy/web`, `caches.data.example.com` or `services,configmaps`. Turning these words into requests needs discovery, short names and REST mappings. The resource builder does it.

```go
			return resource.NewBuilder(flags).
				Unstructured().
				NamespaceParam(namespace).DefaultNamespace().AllNamespaces(all).
				LabelSelectorParam(selector).
				ResourceTypeOrNameArgs(true, args...).
				RequestChunksOf(500).
				ContinueOnError().
				Latest().
				Flatten().
				Do().
				Visit(func(info *resource.Info, err error) error {
					if err != nil {
						return err
					}
					object, err := meta.Accessor(info.Object)
					if err != nil {
						return err
					}
					fmt.Fprintf(cmd.OutOrStdout(), "%s %s/%s %s\n", info.Mapping.Resource.Resource, info.Namespace, info.Name, object.GetLabels()[label])
					return nil
				})
```

Read the chain as a sentence. Each call answers one question:

| Call | Question | If you forget it |
|---|---|---|
| `Unstructured()` | Which Go types? None, so CRDs work | The builder does not know what to decode into |
| `NamespaceParam(ns).DefaultNamespace()` | Where, if the user does not say? | Namespaced requests have no namespace |
| `AllNamespaces(all)` | Everywhere? | `-A` does nothing |
| `LabelSelectorParam(s)` | Only some? | |
| `ResourceTypeOrNameArgs(true, args...)` | What? `true` allows a type without names | A plain type is an error |
| `RequestChunksOf(500)` | How many in one answer? | One huge answer from a big cluster |
| `ContinueOnError()` | Stop at the first problem? | One missing object hides all others |
| `Latest()` | Read from the server again? | Only matters for objects from files |
| `Flatten()` | Lists or single objects? | The visitor gets a list and not its items |

The visitor gets an `Info` for every object. It holds the object, its name and namespace, the mapping of its type, and a client that can already talk to that API group.

```text
$ kubectl-expiry configmaps -n shop-1
configmaps shop-1/old 20260101T000000Z
configmaps shop-1/plain 
```

> [!warning] An error does not mean "nothing found"
> With `ContinueOnError`, the builder can return objects **and** an error. For a list on the screen, print what you have, then report the error and end with a code other than 0. For a deletion, stop. The final plugin does both.

## Stage 3: output formats

The third stage replaces `Printf` by the printers of cli-runtime.

```go
// Stage 3: output formats, with cli-runtime alone.
package main

import (
	"os"

	"github.com/spf13/cobra"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/cli-runtime/pkg/resource"
)

func main() {
	flags := genericclioptions.NewConfigFlags(true)
	finder := genericclioptions.NewResourceBuilderFlags().WithLabelSelector("").WithAllNamespaces(false).WithAll(true).WithLatest()
	finder.FileNameFlags = nil
	output := genericclioptions.NewPrintFlags("").WithDefaultOutput("name")
	cmd := &cobra.Command{
		Use:          "kubectl expiry (TYPE[,TYPE...] [NAME...] | TYPE/NAME...)",
		SilenceUsage: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			printer, err := output.ToPrinter()
			if err != nil {
				return err
			}
			return finder.ToBuilder(flags, args).Do().Visit(func(info *resource.Info, err error) error {
				if err != nil {
					return err
				}
				return printer.PrintObj(info.Object, cmd.OutOrStdout())
			})
		},
	}
	flags.AddFlags(cmd.PersistentFlags())
	finder.AddFlags(cmd.Flags())
	output.AddFlags(cmd)
	if err := cmd.Execute(); err != nil {
		os.Exit(1)
	}
}
```

`ResourceBuilderFlags` declares the flags of stage 2 in one line. `PrintFlags` adds `-o`, `--template`, `--show-managed-fields` and `--allow-missing-template-keys`. With `-o jsonpath={.metadata.name}` this small program already behaves like kubectl.

It is not enough for a good plugin. Two formats are missing in cli-runtime, because they live in `k8s.io/kubectl/pkg/cmd/get`: tables (with `-o wide`) and `custom-columns`. The price of that import is smaller than its reputation. Built with `-ldflags "-s -w"`, stage 3 has 49.2 MB and the final plugin 52.4 MB. Most of the size comes from client-go and the API types.

> [!info] Packages of kubectl are not a stable API
> `k8s.io/kubectl` and `k8s.io/cli-runtime` have versions 0.x, and functions change between minor releases without a long warning. Keep all `k8s.io` modules at the same version, and expect small repairs at each upgrade.

## Stage 4: the real plugin

`kubectl expiry` has four commands that matter:

| Command | Does |
|---|---|
| `list` | Shows objects with an end date, in the columns of `kubectl get` plus our own |
| `set` | Gives objects an end date |
| `clear` | Takes it away |
| `purge` | Deletes expired objects, after a question |

The end date is a label, `expiry.example.com/at`. An annotation would be the more natural place, but the server can select objects only by label. With a label, `list` transfers only objects that have an end date. The price is a format without colons, because a label value may not contain one: `20270201T000000Z`.

### The frame

`main` is short:

```go
func main() {
	args := os.Args[1:]
	if strings.HasPrefix(filepath.Base(os.Args[0]), "kubectl_complete-") {
		args = append([]string{"__complete"}, args...)
	}
	cmd := expiry.NewCommand(genericiooptions.IOStreams{In: os.Stdin, Out: os.Stdout, ErrOut: os.Stderr})
	cmd.SetArgs(args)
	cmdutil.CheckErr(cmd.Execute())
}
```

`cmdutil.CheckErr` prints errors as kubectl does. It adds the prefix `error:`, turns the refused connection into a sentence, and uses the exit code of a `CodeExitError`. The part with `kubectl_complete-` belongs to completion, see below.

All settings for the connection are in one place. `WithWrapConfigFn` registers a function, and cli-runtime calls it for every client that it builds:

```go
// wrap sees every client configuration that cli-runtime builds.
func (p *plugin) wrap(c *rest.Config) *rest.Config {
	c.UserAgent = manager + "/" + version + " " + rest.DefaultKubernetesUserAgent()
	c.QPS, c.Burst = 50, 100
	if c.ExecProvider != nil {
		c.ExecProvider.PluginPolicy = p.policy
		if p.completing {
			c.ExecProvider.StdinUnavailable = true
			c.ExecProvider.StdinUnavailableMessage = "shell completion cannot ask questions"
		}
	}
	c.Wrap(p.clock.wrap)
	return c
}
```

Each line has a reason:

- **User agent.** The audit log then shows `kubectl-expiry/v1.0.0` and not a nameless Go program. Administrators can find out who sends the requests.
- **QPS and burst.** client-go limits itself to 5 requests a second if you say nothing. That makes a loop over 100 objects slow for no visible reason.
- **PluginPolicy.** This is the user's rule about which login programs may run. client-go obeys it, but does not read it from kuberc. See "Security of plugins".
- **StdinUnavailable.** While the shell completes a word, nobody can answer a question. This stops a login plugin from asking one.
- **The clock.** The plugin decides what has expired. The laptop's clock may be wrong, so the plugin reads the server's clock from the `Date` header of each answer.

```go
// clock follows the clock of the API server, which it reads from the Date header of every answer.
type clock struct{ ahead atomic.Int64 }
```

```go
func (c *clock) wrap(next http.RoundTripper) http.RoundTripper {
	return roundTripper(func(req *http.Request) (*http.Response, error) {
		res, err := next.RoundTrip(req)
		if err == nil {
			if date, err := http.ParseTime(res.Header.Get("Date")); err == nil {
				c.ahead.Store(int64(time.Until(date)))
			}
		}
		return res, err
	})
}
```

```go
func (c *clock) now() time.Time { return time.Now().Add(time.Duration(c.ahead.Load())).UTC() }
```

### Columns from the server

`kubectl get` does not know how to print a Deployment. It asks the server for a table, and the server sends columns and cells. This works for every type, also for CRDs and for types newer than your plugin. A plugin asks for it with one header:

```go
// asTable asks the server for the columns that "kubectl get" shows.
func asTable(req *rest.Request) {
	req.SetHeader("Accept", "application/json;as=Table;v=v1;g=meta.k8s.io,application/json")
}
```

The second value, `application/json`, is the fallback for a server that cannot make tables. Such an answer is an ordinary object, so the code has to check what it got.

Each row brings the cells and, in `object`, the metadata of the object. That is all we need for a column of our own:

```go
// table reads a Table of the server, drops rows, and adds two columns of our own.
func (p *plugin) table(obj runtime.Object, keep func(metav1.Object) bool, deleted bool) (*metav1.Table, error) {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok || u.GetKind() != "Table" {
		return nil, fmt.Errorf("the server sent %s and not a table; use -o name or -o yaml", obj.GetObjectKind().GroupVersionKind())
	}
	table := &metav1.Table{}
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, table); err != nil {
		return nil, err
	}
	if len(table.ColumnDefinitions) > 0 { // later events of a watch have none
		table.ColumnDefinitions = append(table.ColumnDefinitions,
			metav1.TableColumnDefinition{Name: "Expires", Type: "string"},
			metav1.TableColumnDefinition{Name: "Expires At", Type: "string", Priority: 1})
	}
	rows := table.Rows[:0]
	for _, row := range table.Rows {
		object := &metav1.PartialObjectMetadata{}
		if err := json.Unmarshal(row.Object.Raw, object); err != nil {
			return nil, err
		}
		if !keep(object) {
			continue
		}
		row.Object.Object = object
		left, _ := p.remaining(object)
		if deleted {
			left = "removed"
		}
		at := object.Labels[label]
		if at == "" {
			at = "<none>"
		}
		row.Cells = append(row.Cells, left, at)
		rows = append(rows, row)
	}
	table.Rows = rows
	return table, nil
}
```

The columns have a priority. Priority 0 is always shown, and anything higher only with `-o wide`:

```text
$ kubectl expiry list configmaps -n shop
NAME   DATA   AGE   EXPIRES
new    1      0s    in 3d
old    1      0s    363d ago

$ kubectl expiry list configmaps -n shop -o wide
NAME   DATA   AGE   EXPIRES    EXPIRES AT
new    1      0s    in 3d      20270102T214018Z
old    1      0s    363d ago   20260101T000000Z
```

An unreadable label is shown as `<invalid>` and never counts as expired. When you decide about a deletion, every doubt must mean "keep".

### Several types, CRDs and all namespaces

Each type has its own columns, so each type needs its own table and its own printer:

```go
func tablePrinter(output *get.PrintFlags, m *meta.RESTMapping, all, several bool) (printers.ResourcePrinter, error) {
	flags := output.Copy()
	flags.SetKind(m.GroupVersionKind.GroupKind())
	if several {
		if err := flags.EnsureWithKind(); err != nil {
			return nil, err
		}
	}
	if all && m.Scope.Name() == meta.RESTScopeNameNamespace {
		if err := flags.EnsureWithNamespace(); err != nil {
			return nil, err
		}
	}
	return flags.ToPrinter()
}
```

If several types are shown, the name gets the type in front, as in kubectl. Real output for a built-in type, another one and a CRD:

```text
$ kubectl expiry list configmaps,services,caches -n shop
NAME            DATA   AGE   EXPIRES
configmap/old   1      3s    363d ago

NAME            TYPE        CLUSTER-IP   EXTERNAL-IP   PORT(S)   AGE   EXPIRES
service/web     ClusterIP   10.0.0.70    <none>        80/TCP    3s    363d ago

NAME                              MEMORY      EXPIRES
cache.data.example.com/sessions   1Gi         in 119m
```

The column `MEMORY` comes from `additionalPrinterColumns` in the CRD. The plugin contains nothing about caches.

### Output for people and output for scripts

A person wants a table and words such as "in 3d". A script wants whole objects and exact values. So `-o json`, `-o yaml`, `-o name`, `-o jsonpath` and `-o custom-columns` must not use the server's table. The plugin then fetches full objects:

```go
// printObjects prints whole objects: one alone if one was named, and otherwise a List.
func (p *plugin) printObjects(r *resource.Result, output *get.PrintFlags, infos []*resource.Info, keep func(metav1.Object) bool) error {
	printer, err := output.ToPrinter()
	if err != nil {
		return err
	}
	list := &unstructured.UnstructuredList{Object: map[string]any{"apiVersion": "v1", "kind": "List", "metadata": map[string]any{}}}
	for _, info := range infos {
		if u, ok := info.Object.(*unstructured.Unstructured); ok && keep(u) {
			list.Items = append(list.Items, *u)
		}
	}
	if r.TargetsSingleItems() && len(list.Items) == 1 {
		return printer.PrintObj(&list.Items[0], p.Out)
	}
	return printer.PrintObj(list, p.Out)
}
```

The last lines copy a habit of kubectl that scripts rely on. One named object is printed alone. Everything else is a `List`, even with one item or none.

These rules keep a pipe clean:

- **Data goes to standard output, words go to standard error.** "No objects with an end date found." is on standard error, so `-o name | wc -l` counts 0.
- **An error leaves standard output empty** or ends the program with a code other than 0. Best is both.
- **Never ask a question if standard input is not a terminal.** A question in a cron job is a job that hangs.
- **Add columns at the end.** Tell users to use `-o json`, and not to cut columns out of the table.

### Exit codes

| Code | Meaning in `kubectl expiry` | How |
|---|---|---|
| 0 | It worked. An empty list is also success | |
| 1 | An error | Any error, through `CheckErr` |
| 3 | `list --exit-code` found an expired object | `exec.CodeExitError{Code: 3}` |
| 130 | Stopped with Ctrl-C | The shell's habit: 128 plus the number of the signal |

`kubectl diff` uses 1 for "there is a difference", so an error there must be a higher number. We chose the other way round, so that 1 stays an error everywhere. What counts is that a script can tell "yes" from "it broke". Write the codes into the help text, because they are an interface.

### Watch

A watch looks easy: list, then print events. Three facts make it harder.

1. **Only the first event of a table watch has column definitions.** Later events contain rows alone. So `table` adds our definitions only if the server sent some.
2. **The server ends every watch after a while.** That is normal, and with default settings it happens after 30 to 60 minutes. `kubectl get -w` ends then too. For a tool that stays open, use `RetryWatcher` of client-go, which goes on from the last version it saw.
3. **The server forgets old versions.** After a long pause the answer is 410 `Expired`. Nobody can continue from there. The only cure is to list again.

```go
func (p *plugin) watch(ctx context.Context, info *resource.Info, selector string, show func(runtime.Object, bool) error) error {
	helper := resource.NewHelper(info.Client, info.Mapping)
	version := info.Mapping.GroupVersionKind.GroupVersion().String()
	w, err := watchtools.NewRetryWatcherWithContext(ctx, info.ResourceVersion, cache.ToWatcherWithContext(&cache.ListWatch{
		WatchFunc: func(o metav1.ListOptions) (watch.Interface, error) {
			o.LabelSelector = selector
			return helper.Watch(info.Namespace, version, &o)
		},
	}))
	if err != nil {
		return err
	}
	defer w.Stop()
	for event := range w.ResultChan() {
		if event.Type == watch.Error {
			return apierrors.FromObject(event.Object)
		}
		if err := show(event.Object, event.Type == watch.Deleted); err != nil {
			return err
		}
	}
	return nil
}
```

The caller treats 410 as "start again", and everything else as an error or an end. No test here provokes a 410, so this restart has only been compiled and read. `signal.NotifyContext` turns Ctrl-C into a cancelled context:

```go
		err = p.watch(ctx, info, selector(q), show)
		if ctx.Err() != nil {
			return exec.CodeExitError{Err: errors.New(""), Code: 130}
		}
		if !apierrors.IsResourceExpired(err) && !apierrors.IsGone(err) {
			return err
		}
		fmt.Fprintln(p.ErrOut, "The watch lost its place. This is the list again:")
```

```text
$ kubectl expiry list configmaps -n shop -w
NAME   DATA   AGE   EXPIRES
old    1      0s    363d ago
new    1      0s    in 30m
old    1      0s    removed
```

One limit is worth knowing. A `RetryWatcher` reports 410 if it arrives as an event. If the request itself is refused with 410 at the start, the watcher tries again without end and says so only in the log (read from `retrywatcher.go`, not provoked).

### Changes with server-side apply

`set` changes one label. There are several ways to do it, and most have a trap:

| Way | Trap |
|---|---|
| Read, change, `PUT` | Overwrites what others changed in between, or fails with a conflict |
| JSON merge patch | Works, but nobody sees that two tools fight for the same label |
| Server-side apply | You declare the fields that you care about. The server records you as their manager and reports a conflict if another one owns them |

Server-side apply is explained in [[06 - Declarative Management and Server-Side Apply]]. For a plugin it is the best choice, with one danger of its own: **apply creates an object that does not exist.** If the ConfigMap `web` is deleted between our read and our patch, a plain apply makes a new and empty ConfigMap `web`. The test shows exactly that.

The cure is to put the UID into the patch. A new object can never have a given UID, so the server refuses:

```text
Operation cannot be fulfilled on configmaps "web": uid mismatch: the provided object specified uid 14415f65-f009-4cbc-a6fe-2311a63ee71d, and no existing object was found
```

```go
// apply sends only what this plugin has an opinion about. The UID makes sure that it never creates an object.
func apply(info *resource.Info, helper *resource.Helper, labels map[string]any, force bool) (runtime.Object, error) {
	object, err := meta.Accessor(info.Object)
	if err != nil {
		return nil, err
	}
	metadata := map[string]any{"name": info.Name, "uid": object.GetUID()}
	if info.Namespace != "" {
		metadata["namespace"] = info.Namespace
	}
	if len(labels) > 0 {
		metadata["labels"] = labels
	}
	version, kind := info.Mapping.GroupVersionKind.ToAPIVersionAndKind()
	body, err := json.Marshal(map[string]any{"apiVersion": version, "kind": kind, "metadata": metadata})
	if err != nil {
		return nil, err
	}
	result, err := helper.Patch(info.Namespace, info.Name, types.ApplyPatchType, body, &metav1.PatchOptions{Force: &force})
	if apierrors.IsConflict(err) && apierrors.HasStatusCause(err, metav1.CauseTypeFieldManagerConflict) {
		return nil, fmt.Errorf("%w\nAnother manager set this label. Use --force-conflicts to take it over", err)
	}
	return result, err
}
```

The patch contains only type, name, UID and our label. Never send the whole object that you read. You would become the manager of every field in it.

A field manager is only a name. Choose one, here `kubectl-expiry`, and never change it. A new name is a new manager, and the old one keeps its fields for ever.

If another tool has set the label, the user sees who it was and what to do:

```text
$ kubectl expiry set configmap/web --at 2027-02-01T00:00:00Z -n shop
error: configmaps/web: Apply failed with 1 conflict: conflict with "kubectl-label" using v1: .metadata.labels.expiry.example.com/at
Another manager set this label. Use --force-conflicts to take it over
```

`--force-conflicts` must be the user's decision. A plugin that always forces makes the check useless.

`clear` applies the same patch **without** the label. The server removes a field when its last manager stops naming it. If somebody else manages the label too, it stays, and that must not look like success:

```go
				if _, still := object.GetLabels()[label]; still {
					if !c.force {
						return fmt.Errorf("the label is still there, because %s set it too; use --force to remove it", owners(object))
					}
					patch := fmt.Sprintf(`{"metadata":{"uid":%q,"labels":{%q:null}}}`, object.GetUID(), label)
					if result, err = helper.Patch(info.Namespace, info.Name, types.MergePatchType, []byte(patch), nil); err != nil {
						return err
					}
				}
```

### Dry run

`--dry-run` has two meanings, and a plugin should offer both:

- `client`: nothing is sent. The plugin changes the object in memory and prints it.
- `server`: the request is sent with `dryRun=All`. The server does everything, with admission and conflicts, and does not store the result.

`resource.NewHelper(...).DryRun(true)` adds the parameter. `cmdutil.PrintFlagsWithDryRunStrategy` adds the words, so that nobody mistakes a rehearsal for the real thing:

```text
configmap/web expiry set (server dry run)
```

> [!warning] A forgotten branch makes a dry run real
> Every request that changes something must know about the mode. In our code there is one place where the helper is built for `set` and `clear`, and one for `purge`. The tests check after each dry run that the server's object is unchanged. Write such a test first.

### A deletion that is hard to regret

`purge` deletes. It has five guards.

**It shows where and what, and wants the word "yes".** The context, the server and the namespace are part of the question, because the usual mistake is the right command in the wrong place:

```text
NAME   DATA   AGE   EXPIRES
old    1      0s    363d ago

context "envtest", server https://127.0.0.1:PORT, namespace "shop"
Objects to delete: 1. Type yes to go on: 
```

```go
// confirm shows where and what, and wants the word "yes".
func (p *plugin) confirm(c *change, infos []*resource.Info, count int) error {
	if !printers.IsTerminal(p.In) {
		return errors.New("standard input is not a terminal, so nobody can confirm; use --yes")
	}
	where, err := p.target(c.all)
	if err != nil {
		return err
	}
	w := printers.GetNewTabWriter(p.ErrOut)
	keep := func(o metav1.Object) bool { _, gone := p.remaining(o); return gone }
	if err := p.printTables(&c.query, get.NewGetPrintFlags(), infos, keep, w); err != nil {
		return err
	}
	w.Flush()
	fmt.Fprintf(p.ErrOut, "\n%s\nObjects to delete: %d. Type yes to go on: ", where, count)
	answer, _ := bufio.NewReader(p.In).ReadString('\n')
	if strings.TrimSpace(answer) != "yes" {
		return errors.New("nothing was deleted")
	}
	return nil
}
```

All of this goes to standard error. Without a terminal and without `--yes`, the command refuses.

**It stops if the list is not complete.** `list` shows what it could get. `purge` returns at the first error, because nobody confirmed what is missing.

**It deletes exactly what was shown.** Minutes can pass between the question and the answer. In that time somebody can extend the end date, or delete the object and create a new one with the same name. The API has preconditions for this:

```go
func (p *plugin) delete(c *change, v victim) error {
	if c.dryRun == cmdutil.DryRunClient {
		return nil
	}
	_, err := resource.NewHelper(v.info.Client, v.info.Mapping).DryRun(c.dryRun == cmdutil.DryRunServer).
		DeleteWithOptions(v.object.Namespace, v.object.Name, &metav1.DeleteOptions{
			Preconditions:     &metav1.Preconditions{UID: &v.object.UID, ResourceVersion: &v.object.ResourceVersion},
			PropagationPolicy: ptr.To(metav1.DeletePropagationBackground),
		})
	switch {
	case apierrors.IsNotFound(err):
		return nil // somebody else was quicker, and the result is the same
	case apierrors.IsConflict(err):
		return errors.New("changed since the list was shown, left alone")
	}
	return err
}
```

The UID protects a new object with an old name. The resource version protects an object that changed. In the test, the end date was extended while the question was on the screen, and then came the "yes":

```text
Objects to delete: 1. Type yes to go on: error: configmaps/old: changed since the list was shown, left alone
```

**It says what happens to children.** Without a propagation policy, the server uses the default of the type. For Jobs that default is to leave the Pods behind. A raw `DELETE` in the test left the Job waiting with the finalizer `orphan`. With `Background`, the Job was gone at once, and the garbage collector can remove its Pods.

**It can be stopped.** Ctrl-C ends the loop between two objects, never in the middle of a report. With 300 expired objects and Ctrl-C after the first line, the numbers added up each time:

```text
exit 130, 15 reported as deleted, 285 left, stderr: interrupted: 15 of 300 objects were handled
```

The helper of cli-runtime takes no context, so a request that is on its way is not cancelled. The plugin finishes it, prints the result and stops.

## Completion

The shell completes `kubectl exp<TAB>` by asking kubectl, and kubectl asks the plugin. For a plugin `kubectl-expiry`, kubectl looks for a second program on the `PATH`, `kubectl_complete-expiry`. Note the underscore after `kubectl`. It gets the words typed so far, and the last one is the word to complete. It may be empty.

The answer is one suggestion per line. After a tab there can be a description. The last line is a colon and a number, which tells the shell what to do. The numbers come from the library cobra: `:4` means "do not offer file names".

```text
$ kubectl __complete expiry -n shop set configmaps web
web-a
web-b
:4
```

A Go plugin with cobra already contains all of it. The second program can be a link to the first. That is why `main` looks at its own name:

```sh
ln -s kubectl-expiry /usr/local/bin/kubectl_complete-expiry
```

The completion functions follow three rules. They do not ask, they do not wait long, and they obey the user's policy for login plugins:

```go
// quietly prepares a completion: no questions, no long wait, and the same credential plugin policy as always.
func (p *plugin) quietly() error {
	p.completing = true
	*p.flags.Timeout = "3s"
	return p.readPolicy()
}
```

`kubectl __complete` is also the best way to debug completion. It prints what kubectl looks for, and any error that the shell would hide:

```text
[Debug] About to look for: kubectl_complete-expiry
[Debug] Plugin kubectl-expiry does not provide a matching completion executable
```

## Versions and skew

kubectl is supported within one minor version of the API server, older or newer. Your plugin contains its own client-go, so it has its own skew, and nobody updates it together with kubectl.

A plugin that treats objects as unstructured data, asks the server for columns, and finds types by discovery works with a wide range of versions. It never needs to know a field that it does not use. A plugin with typed clients has to care more. A field that is newer than its client-go is lost when it reads an object and writes it back.

- **Rule of thumb:** never write back an object that you decoded into a Go type. Send a patch.
- **Rule of thumb:** ask for the preferred version by discovery. Do not hard-code a beta version.
- Offer a `version` command. It should name the plugin, its client-go and the server. With `--client` it must work without a cluster.

```text
$ kubectl expiry version
kubectl-expiry: v1.0.0
client-go: v0.38.0
server: v1.38.0
```

The version of client-go comes from `debug.ReadBuildInfo`, so nobody has to remember to update it.

A plugin costs a second start. `kubectl version --client` took 22 to 30 ms on the test machine, and `kubectl expiry version --client` took 41 to 59 ms, in 20 runs each.

## A small plugin in shell

A script of a few lines is often enough. This is what people write first, in a file `kubectl-careless`. It shows the images in Deployments and in Pods, to find Pods that still run an old version:

```go
const careless = `kubectl get deployments $* -o 'jsonpath={range .items[*].spec.template.spec.containers[*]}deployment {.image}{"\n"}{end}'
kubectl get pods $* -o 'jsonpath={range .items[*].spec.containers[*]}pod {.image}{"\n"}{end}'`
```

It has three faults. The tests show each one.

**Quoting.** `$*` splits arguments at spaces. `-l "app in (web, cache)"` becomes five words, and kubectl answers `name cannot be provided when a selector is specified`. The right form is `"$@"`, with the quotes.

**Two decisions about the context.** Each kubectl call reads the kubeconfig again. If somebody runs `kubectl config use-context green` in another window between the two calls, the answer mixes two clusters:

```text
deployment registry.example.com/web:1.4.2
pod registry.example.com/web:1.5.0
pod registry.example.com/web:1.5.0
```

This looks like a failed rollout, and it is none.

**The user's preferences.** The user's kuberc also applies to the kubectl inside your script. A default for `-A` or a selector there can change what you parse.

The better version decides once, and passes the decision to every call:

```bash
#!/bin/sh
# kubectl pod-images [-n NAMESPACE] [--context CONTEXT] [-l SELECTOR]
set -eu

kubectl=${KUBECTL_PATH:-kubectl}
context='' namespace='' selector=''

usage() {
  echo "usage: kubectl pod-images [-n NAMESPACE] [--context CONTEXT] [-l SELECTOR]" >&2
  exit "$1"
}

while [ $# -gt 0 ]; do
  case $1 in
    --context=* | --namespace=* | --selector=*) value=${1#*=} flag=${1%%=*} ;;
    --context | --namespace | -n | --selector | -l) [ $# -ge 2 ] || usage 2; flag=$1 value=$2; shift ;;
    -h | --help) usage 0 ;;
    *) echo "unknown argument: $1" >&2; usage 2 ;;
  esac
  case $flag in
    --context) context=$value ;;
    -n | --namespace) namespace=$value ;;
    -l | --selector) selector=$value ;;
  esac
  shift
done

# Decide once where we work. The current context can change while this program runs.
[ -n "$context" ] || context=$("$kubectl" config current-context)
[ -n "$namespace" ] || namespace=$("$kubectl" config view --minify --context "$context" -o 'jsonpath={.contexts[0].context.namespace}')
: "${namespace:=default}"

# A flag on the command line wins over a default in the user's kuberc.
# KUBERC=off would do it too, but it also switches off the policy for login plugins.
images() {
  "$kubectl" get "$1" --context "$context" --namespace "$namespace" --all-namespaces=false \
    --selector "$selector" --field-selector '' -o "$2"
}

echo "context $context, namespace $namespace" >&2

# A failure inside a pipe would go unnoticed, so each answer goes into a variable first.
wanted=$(images deployments 'jsonpath={range .items[*].spec.template.spec.containers[*]}deployment {.image}{"\n"}{end}')
found=$(images pods 'jsonpath={range .items[*].spec.containers[*]}pod {.image}{"\n"}{end}')
printf '%s\n%s\n' "$wanted" "$found" | sed '/^$/d' | sort | uniq -c
```

More details that matter:

- `KUBECTL_PATH` comes first, with `kubectl` as the fallback.
- Every flag whose default would change the answer is set in the call, because a flag on the command line wins over kuberc. `KUBERC=off` is shorter and fine in a script of your own. In a plugin for others it has a side effect: it also switches off their credential plugin policy. The test sets `DenyAll`, and the plugin must fail.
- A failure on the left side of a pipe is lost in a plain `sh`. So each answer goes into a variable first, and `set -e` stops the script.
- Unknown arguments are an error with exit code 2. Silence would mean that `--contxt green` runs in the wrong cluster.
- The line about the place goes to standard error.
- `-o jsonpath` or `-o json` gives data for scripts. Never parse the table.

The completion helper is a script as well. For contexts and namespaces it lets kubectl do the work:

```bash
#!/bin/sh
# The last argument is the word to complete. It is empty if the word has not begun.
previous='' word=''
for argument; do
  previous=$word word=$argument
done
case $previous in
  -n | --namespace | --context) exec "${KUBECTL_PATH:-kubectl}" __complete get pods "$previous" "$word" ;;
esac
printf '%s\n' --context --namespace --selector
echo :4
```

**Rule of thumb:** move to Go when the script changes something, needs more than two or three calls, or must run on Windows.

## Distribution

### Without Krew

A plugin is one file. A package of your operating system, an internal repository or a container image for CI all work. Whatever you choose, give users a checksum or a signature, a version command, and a way to remove it. Install both names if you have a completion helper.

### With Krew

Krew is the plugin manager of the Kubernetes special interest group for command-line tools. A plugin is described by a manifest in an index. Krew downloads the archive, compares the checksum, unpacks it below its own directory and creates a link in a `bin` directory that the user has in `PATH`.

```yaml
# not-validated: a Krew manifest, checked with validate-krew-manifest
apiVersion: krew.googlecontainertools.github.com/v1alpha2
kind: Plugin
metadata:
  name: expiry
spec:
  version: v1.0.0
  homepage: https://example.com/kubectl-expiry
  shortDescription: Give objects an end date and remove them after it
  description: |
    This plugin labels objects with an end date, shows how much time is left,
    and deletes the expired ones after a confirmation.
  caveats: |
    This plugin deletes objects. It needs the rights to list, patch and delete the types that you use it on.
  platforms:
  - selector:
      matchLabels:
        os: linux
        arch: amd64
    uri: https://example.com/kubectl-expiry/releases/v1.0.0/kubectl-expiry_linux_amd64.tar.gz
    sha256: d6a226ac52752e08772ceef766b19c6d721ad84630a5add66b437e29c69f7843
    bin: kubectl-expiry
  - selector:
      matchLabels:
        os: darwin
        arch: arm64
    uri: https://example.com/kubectl-expiry/releases/v1.0.0/kubectl-expiry_darwin_arm64.tar.gz
    sha256: a73bbdc3ebf644b2d802724f8ba8b4c791f54d5d97d927f3f7b65dc74329685b
    bin: kubectl-expiry
  - selector:
      matchLabels:
        os: windows
        arch: amd64
    uri: https://example.com/kubectl-expiry/releases/v1.0.0/kubectl-expiry_windows_amd64.tar.gz
    sha256: b5b85a6462a3cd2a8ca9014007fcb7b19c6ec5fab70530a21aa3286b986fad2e
    bin: kubectl-expiry.exe
```

| Field | Rule |
|---|---|
| `metadata.name` | The name of the file, without `.yaml`. Dashes are allowed; Krew makes underscores of them in the link |
| `version` | Semantic version with a leading `v` |
| `shortDescription` | One line, required. It is what users see in a search |
| `platforms[].selector` | Labels `os` and `arch`. No two entries may match the same platform |
| `uri` | A `.zip` or `.tar.gz` |
| `sha256` | Of the archive, in lower case |
| `files` | Which files to keep. Leave it out to keep all |
| `bin` | The program inside the archive. On Windows with `.exe` |
| `caveats` | Shown after the installation. Say here what rights the plugin needs and what it can destroy |

The archives come from a small script. `-trimpath` removes the paths of the build machine:

```bash
#!/bin/sh
# release.sh VERSION OUTPUT: builds one archive for each platform and prints the checksums.
set -eu
version=$1 out=$2
cd "$(dirname "$0")/.."
for platform in linux/amd64 darwin/arm64 windows/amd64; do
  os=${platform%/*} arch=${platform#*/} ending=''
  [ "$os" != windows ] || ending=.exe
  dir=$out/$os-$arch
  mkdir -p "$dir"
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath \
    -ldflags "-s -w -X example.com/kubectl-expiry/internal/expiry.version=$version" \
    -o "$dir/kubectl-expiry$ending" ./cmd/kubectl-expiry
  cp LICENSE "$dir/"
  tar -C "$dir" -czf "$out/kubectl-expiry_${os}_$arch.tar.gz" "kubectl-expiry$ending" LICENSE
done
cd "$out" && sha256sum ./*.tar.gz
```

A new build of the same source gives an archive with another checksum, because `tar` stores times. So publish an archive once and never replace it.

**Checks before you publish.** Krew's own tool reads the manifest, looks for overlapping platforms and installs every platform. Then install from the local files:

```sh
validate-krew-manifest -manifest expiry.yaml
kubectl krew install --manifest=expiry.yaml --archive=kubectl-expiry_linux_amd64.tar.gz
```

```text
structural validation OK
all spec.platform[] items are used
no overlapping spec.platform[].selector
[...]
all 3 spec.platforms installed fine
```

Set `KREW_ROOT` to an empty directory for such tests, so that your own plugins stay untouched. One changed byte in the archive was enough for a refusal: `checksum does not match`.

> [!warning] Krew does not install your completion helper
> Krew creates one link, for the plugin itself. After the test installation there was no `kubectl_complete-expiry`, and completion did nothing. Tell users to create the link, or offer a command that does it.

**Rules of the public index**, from Krew's documentation:

- The name is in lower case with dashes, says what the plugin does, and is not generic. Do not use `kube-` as a prefix. If it is for one vendor, put the vendor's name first.
- The source is public under an open source license, and the archive contains the license file.
- There is a git tag with a semantic version.
- You open a pull request with the manifest to `krew-index`. Later updates that change only version, addresses and checksums are approved automatically. A bot, `krew-release-bot`, can open them for you from a CI job.

On 2026-12-30 the index had 452 plugins.

**Your own index.** A company does not need the public one. An index is a git repository with a directory `plugins/`. Users add it with `kubectl krew index add NAME URL` and install `NAME/PLUGIN`. For archives behind a login, Krew v0.5.0 has the flag `--enable-netrc`.

## Security of plugins

A plugin runs as you. It can read your files, your kubeconfig and your cached tokens, and it can do in the cluster whatever you can. There is no sandbox. The documentation says plainly that the plugins in the Krew index **are not audited for security**. The checksum proves that you got the file that the manifest describes. It says nothing about what the file does.

As a user:

- Read the source, or at least look at who maintains it. Prefer few plugins.
- Keep directories that others can write to out of your `PATH`. The first match wins.
- Try an unknown plugin with an identity that can only read.

As an author:

- Ask for nothing that you do not need. Document the RBAC rules. `kubectl expiry` needs `list` and `watch` to show, `get` and `patch` to set, and `delete` to purge.
- Never print the REST config, request headers or the environment, not even with high verbosity.
- Do not send usage data without asking.
- Treat names, labels and annotations from the cluster as foreign input. Never put them into a shell command.

### The credential plugin policy

A kubeconfig can name a program, and client-go runs it as you. A kubeconfig from a stranger is therefore as dangerous as a script from a stranger. kuberc lets you say which login programs may run. The policy was new and beta in v1.35, and with kuberc it is stable in v1.38:

```yaml
apiVersion: kubectl.config.k8s.io/v1
kind: Preference
credentialPluginPolicy: Allowlist
credentialPluginAllowlist:
- command: /usr/local/bin/example-login
```

| `credentialPluginPolicy` | Effect |
|---|---|
| `AllowAll`, or nothing | Every program runs. This is the default, so that old setups keep working |
| `DenyAll` | None runs |
| `Allowlist` | Only programs in `credentialPluginAllowlist`. An empty list is an error |

An entry is a name or a full path. A path is better, because a name matches whatever `PATH` finds first. Links are not followed. In v1.35 the field was called `name`. The present name is `command`.

> [!danger] The policy belongs to kubectl, not to every client
> client-go has the check, but not the file. The authors of the feature write that other programs get it by filling in `ExecProvider.PluginPolicy` themselves. In the test, stage 2 of our plugin, which does nothing about it, ran the login program although kuberc said `DenyAll`. So a user who trusts in `DenyAll` is not protected in your plugin until **you** add it.

It takes a few lines, because kubectl's reader for the file can be used:

```go
// readPolicy takes over the credential plugin policy that the user set for kubectl.
func (p *plugin) readPolicy() error {
	preferences, err := kuberc.DefaultGetPreferences("", p.ErrOut)
	if err != nil || preferences == nil {
		return err
	}
	p.policy.PolicyType = api.PolicyType(preferences.CredentialPluginPolicy)
	for _, entry := range preferences.CredentialPluginAllowlist {
		p.policy.Allowlist = append(p.policy.Allowlist, api.AllowlistEntry(entry))
	}
	return nil
}
```

With it, kubectl and the plugin gave the same answer in all twelve combinations of the test:

| kuberc | Login program | `kubectl get` and `kubectl expiry list` |
|---|---|---|
| `AllowAll` | By name or path | Both work |
| `DenyAll` | By name or path | `plugin "example-login" not allowed: policy set to "DenyAll"` |
| Allowlist with the name, or with the full path | By name or path | Both work |
| Allowlist with another program | By name or path | `plugin path "/usr/local/bin/example-login" is not permitted by the credential plugin allowlist` |
| Allowlist without entries | Any | `credential plugin policy set to "Allowlist", but allowlist is unspecified` |

The check looks at the program, not at its arguments. An entry for `sh`, `env` or `kubectl` would therefore allow very much. List the login program itself.

## How client-go talks to a login plugin

Now the second kind. The contract has one request and one answer.

```mermaid
sequenceDiagram
  participant K as kubectl (client-go)
  participant P as example-login
  participant I as Identity provider
  participant A as API server
  K->>P: start, KUBERNETES_EXEC_INFO in the environment
  alt cached token is good
    P->>P: read the cache
  else expired
    P->>I: refresh, or a new login
    I-->>P: ID token
  end
  P-->>K: ExecCredential on standard output
  K->>A: request with the token
  A-->>K: answer
  Note over K: keeps the credential in memory
```

This is a real request for a kubeconfig with `provideClusterInfo: true`. The certificate is cut:

```text
{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1","spec":{"cluster":{"server":"https://127.0.0.1:PORT","certificate-authority-data":"...","config":{"clientID":"kube-blue"}},"interactive":false}}
```

There are only two pieces of information in `spec`: the cluster, if asked for, and whether the plugin may talk to a person. Without `provideClusterInfo` only `interactive` is left. The plugin does not learn which request is waiting, who the user is, or why it was started.

### The settings in the kubeconfig

```yaml
apiVersion: v1
kind: Config
current-context: blue
contexts:
- name: blue
  context: {cluster: blue, user: jane, namespace: shop}
- name: green
  context: {cluster: green, user: jane, namespace: shop}
clusters:
- name: blue
  cluster:
    server: https://blue.example.com:6443
    extensions:
    - name: client.authentication.k8s.io/exec
      extension: {clientID: kube-blue}
- name: green
  cluster:
    server: https://green.example.com:6443
    extensions:
    - name: client.authentication.k8s.io/exec
      extension: {clientID: kube-green}
users:
- name: jane
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: example-login
      args: [token, --issuer, "https://login.example.com"]
      interactiveMode: IfAvailable
      provideClusterInfo: true
      installHint: Get example-login from https://example.com/login
```

| Field | Meaning for the author |
|---|---|
| `apiVersion` | The version that you must answer with. `v1` and `v1beta1` have the same fields. A different version in the answer is an error |
| `command` | A name for `PATH`, or a path. A relative path starts at the directory of the kubeconfig |
| `interactiveMode` | Required in `v1`. In `v1beta1` the default is `IfAvailable` |
| `provideClusterInfo` | Passes server, CA and the extension `client.authentication.k8s.io/exec` of the cluster |
| `installHint` | Printed if the program is missing. Use it, it saves support work |
| `env` | More variables for the plugin. Not a place for secrets |

With the extension, one user entry serves many clusters. Each cluster entry carries its own client ID. That matters, because a token should be valid for one cluster only. A token for "all clusters" that leaks from one of them opens the others.

`interactiveMode` describes **standard input**, not the browser. `Never` means that the plugin does not read from it. `IfAvailable` means that it can use it but does not need it. `Always` means that it cannot work without. A plugin that only prints an address could use `Never`. But then it could not know whether a person is there, and a CI job would wait for a login that never comes. So use `IfAvailable`, and look at `spec.interactive`.

### Token or client certificate

| | Token | Client certificate |
|---|---|---|
| Fields | `token` | `clientCertificateData` and `clientKeyData`, always both |
| The API server needs | An OIDC issuer or a token webhook | A client CA |
| Taking it back early | At the issuer: no new ones. The present one lives until it expires | Not possible. Kubernetes checks no revocation lists |
| Behind a proxy that ends TLS | Works | Does not work |
| On renewal in a running client | The next request uses it | client-go closes **all** connections to use it. Watches end |
| Can be stolen from | A log, a proxy, a command line | A file. The key is never sent |

**Rule of thumb:** use tokens for people. Use certificates if something in your environment needs them, and then for hours and not for months.

The last-but-one row is measured. A watch was open with a certificate for 4 seconds. Nothing happened when it expired, because an open connection is not checked again. The next request of the same client brought a new certificate, and at that moment the watch ended. Long-running clients must be able to restart a watch anyway.

### What client-go remembers

client-go keeps the credential in the memory of the process. It starts the plugin again in three cases:

1. The process is new. **Each kubectl command is a new process.**
2. `expirationTimestamp` has passed.
3. The server answered 401.

Look at the details, because your plugin has to make up for them:

- **No margin.** client-go uses a token until the last second. A request that leaves just before the end can arrive after it. The plugin should give an earlier time.
- **Without a timestamp, a token is used until a 401.** So always set it.
- **The request that got the 401 is not repeated.** client-go gets a new credential, but the caller sees `Unauthorized` and has to try again.
- **The plugin is not told about the 401.** It sees a normal start. If it has a cache of its own, it will give the same token again.

## A login plugin in Go

### The first version

This program is 39 lines long, and it works in every demonstration:

```go
func main() {
	issuer, client, file := os.Args[1], os.Args[2], os.Args[3]
	var s session
	text, _ := os.ReadFile(file)
	json.Unmarshal(text, &s)
	if time.Now().After(s.Until) {
		http.DefaultTransport.(*http.Transport).TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
		res, err := http.PostForm(issuer+"/token", url.Values{"grant_type": {"refresh_token"}, "client_id": {client}, "refresh_token": {s.RefreshToken}})
		if err != nil || res.StatusCode != 200 {
			fmt.Fprintln(os.Stderr, "naive: the refresh failed, please log in again")
			os.Exit(1)
		}
		json.NewDecoder(res.Body).Decode(&s)
		s.Until = time.Now().Add(time.Duration(s.ExpiresIn) * time.Second)
		text, _ = json.Marshal(s)
		os.WriteFile(file, text, 0o644)
	}
	fmt.Printf(`{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":%q}}`, s.IDToken)
}
```

It has five faults:

1. It does not check the certificate of the issuer (`InsecureSkipVerify`). Anyone in between can read the refresh token.
2. It writes tokens to a file that every user of the machine can read (mode `0644`).
3. Several processes read and write that file at the same time, without any order.
4. It repeats a refused token until its own clock says that the token has expired.
5. It does not look at the request, and it does not tell client-go when the token expires.

The rest of this chapter replaces it.

### Request and answer

```go
// ReadRequest reads what client-go asks for. The JSON of v1 and v1beta1 is the same, so one Go type serves both.
func ReadRequest() (*clientauth.ExecCredential, error) {
	text := os.Getenv(execInfo)
	request := &clientauth.ExecCredential{}
	if text == "" { // started by a person, not by client-go
		request.APIVersion = clientauth.SchemeGroupVersion.String()
		request.Spec.Interactive = term.IsTerminal(int(os.Stdin.Fd()))
		return request, nil
	}
	if err := json.Unmarshal([]byte(text), request); err != nil {
		return nil, fmt.Errorf("%s: %w", execInfo, err)
	}
	switch request.APIVersion {
	case "client.authentication.k8s.io/v1", "client.authentication.k8s.io/v1beta1":
		return request, nil
	}
	return nil, fmt.Errorf("%s asks for %q, but this program speaks client.authentication.k8s.io/v1 and v1beta1", execInfo, request.APIVersion)
}
```

client-go has a helper for this, `LoadExecCredentialFromEnv` in `tools/auth/exec`. It returns an error if there is no cluster information. So it works only with `provideClusterInfo: true`, and here the program reads the variable itself.

```go
// WriteAnswer prints the only thing that may ever appear on standard output.
func WriteAnswer(w io.Writer, request *clientauth.ExecCredential, s *Session, certificate bool) error {
	answer := &clientauth.ExecCredential{TypeMeta: metav1.TypeMeta{APIVersion: request.APIVersion, Kind: "ExecCredential"}}
	if certificate {
		answer.Status = &clientauth.ExecCredentialStatus{
			ClientCertificateData: s.Certificate, ClientKeyData: s.Key, ExpirationTimestamp: stamp(s.CertificateUntil),
		}
	} else {
		answer.Status = &clientauth.ExecCredentialStatus{Token: s.IDToken, ExpirationTimestamp: stamp(s.TokenUntil)}
	}
	return json.NewEncoder(w).Encode(answer)
}
```

**Standard output belongs to client-go.** One friendly "Hello" before the JSON made every kubectl command fail with `decoding stdout: couldn't get version/kind; json parse error`. All words for people go to standard error, which client-go passes through. The program also sends its help text there.

### The file with the session

An OIDC login gives two things. The **ID token** is what the API server wants. It is valid for minutes or an hour. The **refresh token** gets new ID tokens, often for days. The refresh token is the more valuable of the two.

Without a file, the user would log in for every kubectl command. So the plugin needs one, with these rules:

- The directory has mode `0700`, and the file `0600`.
- Each combination of issuer, client ID, CA and kind has its own file. Otherwise the token for one cluster is sent to another.
- The plugin refuses a file that others can read. It does not repair the mode silently, because somebody may already have read or placed it.
- A new version replaces the old one in one step, by renaming.
- A damaged file counts as no session. The user logs in again.

```go
// private refuses files that somebody else can read or could have placed.
func private(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return fmt.Errorf("%s is neither a file nor a directory", path)
	}
	if !ownedByMe(info) {
		return fmt.Errorf("%s belongs to another user", path)
	}
	if mode := info.Mode().Perm(); mode&0o077 != 0 && checkMode {
		return fmt.Errorf("%s has mode %04o, but only its owner may have access; if you trust its content: chmod go= %q", path, mode, path)
	}
	return nil
}
```

```go
// save replaces the file in one step, so that no reader ever sees half of it.
func (s *store) save(session *Session) error {
	text, err := json.Marshal(session)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(s.dir, s.name+".*.tmp") // mode 0600
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(text)
	if err := errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), s.path())
}
```

`os.CreateTemp` creates the file with mode `0600` from the start. Writing first and calling `chmod` after it leaves a moment in which others can open the file.

> [!info] Better places exist
> A keyring of the operating system protects a token from other programs' simple file access, and some login plugins offer it. It is not available on every server and in every container, so a file is the usual fallback. Neither helps against a program that runs as you.

### Ten processes at once

A deployment script or a tool such as `make -j` starts many kubectl processes together. If the token has just expired, all of them start the plugin, and all plugins see an old token.

Many providers give a **new refresh token with each refresh**, and cancel the old one. This is called rotation. If an old one comes back, the provider cannot tell a thief from a race. The safe answer, and the one that the OAuth security guide (RFC 9700) describes, is to end the whole login.

The test expired the token and started ten `kubectl get` at once. It did this 20 times for each plugin, and was run seven times:

| | First version | With a lock |
|---|---|---|
| Refresh requests per round | 1 to 9 | 1 |
| kubectl processes that failed | 0 | 0 |
| Rounds of 20 in which the provider ended the login | 11 to 19 | 0 |
| Rounds of 20 in which kubectl failed at the **next** expiry | 11 to 19 | 0 |

The second row is the nasty part. Nobody sees an error. kubectl asks for the list of API groups several times if it fails, each attempt starts the plugin again, and by then another process has written a good token. An hour later, everybody has to log in again "for no reason".

The lock is short, but it has details:

```go
// lock waits until no other process works on this session. The lock is on a file of its own, because save replaces the session file.
func (s *store) lock(ctx context.Context) (func(), error) {
	f, err := os.OpenFile(filepath.Join(s.dir, s.name+".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	for {
		busy, err := tryLock(f)
		if err != nil {
			f.Close()
			return nil, err
		}
		if !busy {
			return func() { f.Close() }, nil // closing gives the lock back, and so does the end of the process
		}
		select {
		case <-ctx.Done():
			f.Close()
			return nil, errors.New("another process is logging in and did not finish; finish that login, or stop that process")
		case <-time.After(50 * time.Millisecond):
		}
	}
}
```

- **The lock is on a separate file.** `save` replaces the session file by renaming. A lock on the old file would protect nothing, because the next process opens the new one.
- **The lock ends with the process.** `flock` belongs to an open file. If the plugin is killed, the system releases it. A file whose mere existence means "locked" would stay for ever after a crash. The test kills a login with `SIGKILL`, and the next process gets the lock.
- **There is a deadline.** One process may wait minutes for a person. The others stop after a time and say why.
- **Read after you have the lock.** The process that waited must look at the file again. Most of the time the token is new, and nothing is left to do.

```go
func tryLock(f *os.File) (busy bool, err error) {
	err = unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	if errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EINTR) {
		return true, nil
	}
	return false, err
}
```

On Windows the same is done with `LockFileEx`. `flock` on network file systems depends on the system and its settings, so keep the cache on a local disk.

### Finding out about a refused token

client-go does not tell the plugin that the server answered 401. But the plugin can work it out. client-go keeps the credential in memory. If the **same process** asks again before the end, there is only one good reason: the server refused it.

So the plugin writes down which processes got the present credential, by the number of the parent process and the server:

```go
// Credential returns a usable credential. The asker names the process that wants it, and is empty for a person.
func (l *Login) Credential(ctx context.Context, asker string, interactive bool) (*Session, error) {
	unlock, err := l.store.lock(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	s, err := l.store.load()
	if err != nil {
		return nil, err
	}
	// client-go keeps a credential in memory. If the same process asks again before the end, the server answered 401.
	// A credential that is only seconds old would not get better, and a server that never accepts us must not make us flood the provider.
	refused := slices.Contains(s.GivenTo, asker) && time.Since(s.Since) > 10*time.Second
	if !l.usable(s) || refused {
		if s, err = l.renew(ctx, s, interactive); err != nil {
			return nil, err
		}
	}
	if asker == "" || slices.Contains(s.GivenTo, asker) {
		return s, nil
	}
	s.GivenTo = append(s.GivenTo, asker)
	return s, l.store.save(s)
}
```

To see the difference, the test puts a token into the cache that looks good to the plugin but has a broken signature. A client in Go made four requests in a row:

```text
example-login:
Unauthorized (runs 2, refreshes 1)
ok (runs 2, refreshes 1)
ok (runs 2, refreshes 1)
ok (runs 2, refreshes 1)
naive:
Unauthorized (runs 2, refreshes 0)
Unauthorized (runs 3, refreshes 0)
Unauthorized (runs 4, refreshes 0)
Unauthorized (runs 5, refreshes 0)
```

The first request fails in both cases, because client-go does not repeat it. After that, our plugin recovers. A kubectl command even repaired itself: its first request for API groups got the 401, and the ones after it had the new token.

The method has limits, and they are worth a comment in your own code:

- If a wrapper script starts the plugin, the parent is the script, and each start looks new. Let the kubeconfig name the program itself, or use `exec` in the script.
- Process numbers are used again. The worst result is one unnecessary refresh.
- A server that never accepts the user would cause a refresh for each request. The limit of 10 seconds stops that.

Other plugins solve this by hand. For example, `kubelogin` has a flag `--force-refresh`.

### Expiry

The plugin gives client-go an earlier end than the real one:

```go
// until turns a lifetime into a moment of the local clock, with a margin for requests that are on their way.
func until(lifetime time.Duration) time.Time {
	return time.Now().Add(lifetime - min(lifetime/10, 30*time.Second)).Truncate(time.Second)
}
```

It uses the **lifetime** of the token, `exp` minus `iat`, and not the absolute time. The laptop's clock may be wrong. The lifetime is right anyway, and the end is then correct in the time of the clock that client-go will look at. This assumes that the provider makes a new ID token for each answer. If it sends one that it made earlier, the calculated end is too late, and the 401 has to repair it. A token without `iat` is refused. A certificate has only an absolute end, so there the local clock must be right.

With tokens of 5 seconds, a client sent 70 requests in 12 seconds. None failed, and the plugin ran 3 to 4 times.

### Client certificates

For a certificate, the plugin makes a new key on the machine and sends a signing request, together with the ID token. The key never travels:

```go
// certify makes a new key and gets a short-lived client certificate for it. The key never leaves this machine.
func (l *Login) certify(ctx context.Context, p *provider, s *Session) error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	request, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "set by the issuer"}}, key)
	if err != nil {
		return err
	}
	var answer struct {
		Certificate string `json:"certificate"`
	}
	body := strings.NewReader(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: request})))
	if err := p.call(ctx, http.MethodPost, p.Certificate, s.IDToken, body, &answer); err != nil {
		return fmt.Errorf("certificate: %w", err)
	}
	block, _ := pem.Decode([]byte(answer.Certificate))
	if block == nil {
		return errors.New("certificate: the answer holds none")
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return fmt.Errorf("certificate: %w", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}
	s.Certificate, s.Key = answer.Certificate, string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	s.CertificateUntil = until(leaf.NotAfter.Sub(time.Now()))
	return nil
}
```

The service that signs is not part of OIDC or Kubernetes. It could be a small server of your own or a feature of your secret store. Do not use the API server's own `CertificateSigningRequest` with the signer `kubernetes.io/kube-apiserver-client` for logins of people without thinking about the rights: whoever may approve these requests can become any user.

### What must never be printed

The refresh token, the ID token, the private key, the authorization code and the PKCE verifier must not appear in messages, logs, error texts or command lines. Other users of a machine can often see command lines.

Errors are the usual leak. The OAuth library puts the body of the provider's answer into its error text. That body can contain tokens. So the plugin translates:

```go
// plain keeps the body of a provider's answer out of our messages, because it can hold tokens.
func plain(err error) error {
	var answer *oauth2.RetrieveError
	if !errors.As(err, &answer) {
		return err
	}
	if answer.ErrorCode == "invalid_grant" {
		return errLoginOver
	}
	return fmt.Errorf("the provider answered %s, error %q", answer.Response.Status, answer.ErrorCode)
}
```

A test runs kubectl and the plugin with `-v=10` and searches everything for the two tokens of the session. It found none. Repeat such a test after each upgrade of client-go, and never write a debug mode that prints the session "for now".

The user can always print the credential by starting the plugin by hand. That is by design, and it is a reason to say in your documentation that nobody should paste this output into a ticket.

## Logging in with OIDC

The plugin tries the cheapest way first:

```go
// renew uses the refresh token, and asks the person only if that is not possible.
func (l *Login) renew(ctx context.Context, old *Session, interactive bool) (*Session, error) {
	p, err := discover(ctx, l.client, l.Issuer, l.ClientID)
	if err != nil {
		return nil, err
	}
	s, err := (*Session)(nil), errLoginOver
	if old.RefreshToken != "" {
		s, err = p.refresh(ctx, old.RefreshToken)
	}
	if errors.Is(err, errLoginOver) {
		if !interactive {
			return nil, fmt.Errorf("a login is needed, but nobody can answer here; run in a terminal: %s", l.hint())
		}
		if l.Device {
			s, err = p.device(ctx, l.Say)
		} else {
			s, err = p.browser(ctx, l.Say)
		}
	}
	// The old refresh token may be used up from here on. Save the new one before anything else can fail.
	if s != nil {
		if err := l.store.save(s); err != nil {
			return nil, err
		}
	}
	if err != nil {
		return nil, err
	}
	if l.Certificate {
		if err := l.certify(ctx, p, s); err != nil {
			return nil, err
		}
		return s, l.store.save(s)
	}
	return s, nil
}
```

Note the order at the end. After a refresh, the old refresh token may be dead. So the new session is saved before anything else can fail. That includes an answer with a new refresh token but without an ID token, which OIDC allows for a refresh: the plugin reports the error, but it keeps the new refresh token. A certificate is saved in a second step.

If a login is needed and nobody is there, the plugin says what to do and ends. It does not wait. The suggested command repeats every setting that chooses the session file, such as `--issuer-ca` or `--credential certificate`. Without them, the login would fill another file, and the next kubectl would ask again:

```text
example-login: a login is needed, but nobody can answer here; run in a terminal: example-login login --issuer https://login.example.com --client-id kube-blue
```

### In the browser: authorization code with PKCE

1. The plugin listens on a free port of 127.0.0.1.
2. It prints an address of the provider. The person opens it and logs in.
3. The provider sends the browser back to the local port, with a **code**.
4. The plugin exchanges the code for tokens, over TLS.

```go
// browser is the authorization code flow with PKCE and a listener on this machine (RFC 8252).
func (p *provider) browser(ctx context.Context, say io.Writer) (*Session, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	config := p.config
	config.RedirectURL = fmt.Sprintf("http://%s/callback", listener.Addr())
	state, nonce, verifier := rand.Text(), rand.Text(), oauth2.GenerateVerifier()

	type result struct {
		code string
		err  error
	}
	results := make(chan result, 1)
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.URL.Path != "/callback" || subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(state)) != 1 {
			http.Error(w, "This is not the answer to the login that is running.", http.StatusBadRequest)
			return // somebody else's request must not end our login
		}
		answer := result{code: q.Get("code")}
		if answer.code == "" {
			answer.err = fmt.Errorf("the provider refused: %q", q.Get("error"))
		} else if iss := q.Get("iss"); iss != "" && iss != p.Issuer {
			answer = result{err: fmt.Errorf("the answer comes from another issuer: %q", iss)}
		}
		fmt.Fprintln(w, "Done. You can close this window and go back to the terminal.")
		select {
		case results <- answer:
		default:
		}
	})}
	go server.Serve(listener)
	defer server.Shutdown(context.WithoutCancel(ctx))

	fmt.Fprintf(say, "To log in, open this address:\n\n  %s\n\n", config.AuthCodeURL(state, oauth2.S256ChallengeOption(verifier), oauth2.SetAuthURLParam("nonce", nonce)))
	select {
	case <-ctx.Done():
		return nil, errors.New("the login was not finished")
	case r := <-results:
		if r.err != nil {
			return nil, r.err
		}
		token, err := config.Exchange(p.context(ctx), r.code, oauth2.VerifierOption(verifier))
		return p.session(token, nonce, err)
	}
}
```

A program on a laptop cannot keep a client secret, since every user has a copy. So it has none, and three random values take over:

| Value | Protects against |
|---|---|
| `state` | An answer that belongs to another login, for example sent by a web page that knows the port |
| PKCE verifier | A stolen code. Only the process that started the login knows the verifier, and the provider asks for it |
| `nonce` | An ID token that was made for another login |

A wrong `state` gets an error page, but it does **not** end the login. Otherwise any web page could stop you from logging in. The test sends such an answer first and then finishes the real one.

Listen on `127.0.0.1` and never on all addresses. Register `http://127.0.0.1` as the redirect address. According to RFC 8252, the provider has to accept any port there. Not every provider does, so some plugins use fixed ports.

The plugin checks issuer, audience and nonce of the ID token, but not its signature. OIDC allows that if the token came over TLS directly from the provider. So the plugin refuses a discovery document in which any endpoint is not an `https` address. The refresh token goes there too. The API server checks the signature on every request.

### Without a browser: the device flow

On a server reached over SSH, the browser is on another machine. In the device flow, the plugin shows an address and a short code. The person opens the address anywhere and types the code. The plugin asks the provider every few seconds whether it is done.

```go
// device is the device authorization grant (RFC 8628), for a machine without a browser.
func (p *provider) device(ctx context.Context, say io.Writer) (*Session, error) {
	if p.Device == "" {
		return nil, errors.New("this provider does not offer the device flow")
	}
	answer, err := p.config.DeviceAuth(p.context(ctx))
	if err != nil {
		return nil, plain(err)
	}
	fmt.Fprintf(say, "To log in, open %s on any device and enter the code %s\nOnly do this if you started this login yourself.\n", answer.VerificationURI, answer.UserCode)
	token, err := p.config.DeviceAccessToken(p.context(ctx), answer)
	return p.session(token, "", err)
}
```

> [!warning] The device flow can be abused
> An attacker can start a login and send **you** the code: "please enter this to join the meeting". You then log the attacker in. The plugin's last line warns about this. Many organisations switch the flow off, or allow it only for some clients. Offer it, but do not make it the default.

### Refresh

Refreshing needs no person. It works until the provider says `invalid_grant`. That has many causes: the session was too old, an administrator ended it, the password changed, or a refresh token was used twice. The plugin treats all of them the same: a new login.

An error of the network is something else. The plugin reports it and keeps the session. If it asked for a new login whenever the provider is slow, people would learn to log in without thinking.

`example-login logout` deletes the local file. The provider still knows the session. A complete logout would also call the revocation endpoint of the provider, if there is one.

## Testing both kinds

### The laboratory

Unit tests with a fake client do not show any of the faults above. They are in the space between processes: exit codes, environment, files, signals, and what the server really answers. So the tests start real programs. envtest gives a real API server and etcd, without nodes.

The safety of your own cluster comes first. A test that inherits your environment can reach production. Three rules prevent that:

```go
// onlyOurServer stops the tests if a kubeconfig points anywhere but at the server that we started.
func onlyOurServer(file, port string) error {
	c, err := clientcmd.LoadFromFile(file)
	if err != nil {
		return err
	}
	for name, cluster := range c.Clusters {
		u, err := url.Parse(cluster.Server)
		if err != nil || u.Hostname() != "127.0.0.1" || u.Port() != port {
			return fmt.Errorf("cluster %q of %s is %s, not our test server", name, file, cluster.Server)
		}
	}
	return nil
}
```

```go
func newBox(t *testing.T, kubeconfig string) *box {
	t.Helper()
	u, _ := url.Parse(server)
	if err := onlyOurServer(kubeconfig, u.Port()); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	return &box{t, home, []string{"HOME=" + home, "PATH=" + bin, "KUBECONFIG=" + kubeconfig, "KUBERC=off", "TERM=dumb"}}
}
```

1. **The environment is built from nothing.** `HOME`, `PATH`, `KUBECONFIG` and `KUBERC` are set, and nothing is inherited.
2. **`HOME` is a temporary directory.** kubectl writes its cache there, and a plugin its session.
3. **Each kubeconfig is checked** before a program gets it. The server must be the one that the test has started.

Also set `UseExistingCluster` to `false` in the code. Otherwise an environment variable can point envtest at a real cluster.

### Why a real OIDC issuer

The API server can accept the plugin's tokens in two ways, and both can be built in a test:

| | A token webhook of our own | An OIDC issuer of our own |
|---|---|---|
| Work | A few lines | About 280 lines |
| Who checks the token | Our own code | The API server: signature, issuer, audience, expiry, claims |
| What a passed test proves | That the plugin prints what our webhook expects | That the plugin's tokens are good for a real API server |

We chose the issuer, because it proves more. A wrong audience, a wrong claim or an expired token fails as it would in production. The issuer is `httptest.NewTLSServer`, so it listens on 127.0.0.1 with a certificate of its own. The API server gets this configuration, with the address and the CA of the test:

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
jwt:
- issuer:
    url: https://login.example.com
    audiences: [kube-blue]
  claimMappings:
    username: {claim: email, prefix: "oidc:"}
    groups: {claim: groups, prefix: "oidc:"}
```

A webhook is the better choice if your plugin returns tokens in a format of your own.

The issuer also plays the person. A request to its login page is answered at once with a code. So the test "opens the browser" with one HTTP request:

```text
$ kubectl auth whoami
To log in, open this address:

  https://127.0.0.1:ISSUER/authorize?client_id=...&code_challenge=...&code_challenge_method=S256&nonce=...&redirect_uri=...&response_type=code&scope=openid+groups+offline_access&state=...

ATTRIBUTE                                           VALUE
Username                                            oidc:jane@example.com
Groups                                              [oidc:shop-devs system:authenticated]
Extra: authentication.kubernetes.io/credential-id   [JTI=DXBPE3YH3LLB7MS4SBIQTHDXOF]
```

### Tests that found something

- **A terminal.** `spec.interactive` and the question of `purge` depend on a real terminal. A pair of pseudo-terminals from `/dev/ptmx` gives the test a keyboard. Without it, half of the code is never run.
- **The built-in role `view` was empty.** Its rules are collected by a controller of the controller manager, and envtest has none. Jane had no rights until the test created a role of its own.
- **A test that passes for the wrong reason.** In the first version of the race test, "kubectl did not fail" looked like good news for the naive plugin. Only counting at the provider showed the damage.

If a result depends on timing, repeat it and write down the range.

## Worked examples

### Example 1: a check in CI

> [!info] Illustrative
> The commands and exit codes were tested one by one. The job around them is an example.

A nightly job should warn about expired objects and delete nothing. It has no person and no terminal:

```sh
kubectl expiry list deployments,services,configmaps -n shop --expired --exit-code -o name > expired.txt
case $? in
  0) echo "nothing has expired" ;;
  3) echo "expired:"; cat expired.txt ;;
  *) echo "the check itself failed" >&2; exit 1 ;;
esac
```

The three branches are the point. A check with only "0 or not 0" reports a network failure as an expired object, or worse, an expired object as a network failure that everybody ignores.

Such a job should not use a person's login plugin. Give it a service account token or the identity of the CI system.

### Example 2: why did everybody have to log in at ten?

> [!info] Illustrative
> The times are invented. The behaviour is the one that the race test measured.

| Time | What happens |
|---|---|
| 08:55 | Jane logs in. The ID token is valid for one hour, and the refresh token is R1 |
| 09:55 | The token has expired. A script starts ten kubectl. Two plugins send R1 at the same moment |
| 09:55 | The provider answers the first with R2. For the second, R1 is a used token. It ends the login, and R2 is dead too |
| 09:55 | One plugin has written a good ID token. All ten kubectl work |
| 10:55 | The ID token expires. R2 is refused. Jane has to log in again |

The log of the provider shows the refused refresh at 09:55, one hour before the complaint. The search has to start there. The cure is the lock, not a longer session.

### Example 3: one user entry for two clusters

> [!info] How this was built
> The kubeconfig above was parsed with the real types. The test used one cluster and gave the wrong client ID as an argument, so that only the one from the cluster entry could work.

Jane uses `blue` and `green` with one user entry. For `blue`, the plugin gets `clientID: kube-blue` and asks the provider for a token with the audience `kube-blue`. For `green` it is `kube-green`. The two sessions are in two files.

If the token for `blue` is stolen from a log, the API server of `green` refuses it, because the audience is wrong. If both clusters accepted one shared audience, one leak would open both.

## Good practice

| Advice | Label | Why, and how to test it |
|---|---|---|
| Support `-h`, `-n` and `-A`, and take the global flags from `genericclioptions` | **Documented** (Krew, best practices) | Users expect it. Try each command with `--context` and `-n` |
| Show `kubectl NAME` in the usage text, not the name of the file | **Documented** (Krew, best practices) | People copy it. Read `kubectl NAME --help` |
| Give plugins specific names, without `kube-` | **Documented** (Krew, naming guide) | Names are shared by everybody. Search the index |
| Install third-party plugins at your own risk; they are not audited | **Documented** (Kubernetes, kubectl plugins) | They are arbitrary programs. Prefer few |
| Return the API version that was asked for | **Documented** (Kubernetes, authentication) | client-go refuses others. Test with `v1` and `v1beta1` |
| Decide on context and namespace once per run | **Rule of thumb** | Change the context in the middle, as in the shell test |
| Delete with UID and resource version | **Rule of thumb** | Change the object while the question is open |
| Put the UID into every apply that must not create | **Rule of thumb** | Delete the object before the patch |
| Data to standard output, words to standard error | **Rule of thumb** | Run with `2>/dev/null` and parse the rest |
| Honour the credential plugin policy in your plugin | **Rule of thumb** | Set `DenyAll` and start the plugin |
| Take a lock around read, refresh and write | **Rule of thumb** | Start ten kubectl with an expired token, and count at the provider |
| Always set `expirationTimestamp`, a little early | **Rule of thumb** | Use tokens of a few seconds and count failures |
| Let the login plugin fail quickly if nobody is there | **Rule of thumb** | Run it with `</dev/null` |

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `unknown command "foo-bar" for "kubectl"`, although `kubectl-foo-bar` exists | `foo-bar` means `kubectl-foo_bar` | Type `kubectl foo bar`, or rename the file |
| `flags cannot be placed before plugin name` | `kubectl -n shop expiry ...` | Put flags after the plugin name |
| The plugin never runs, and the built-in command does | Same name | Choose another name. `kubectl plugin list` warns |
| An old version of the plugin runs | Another directory comes first in `PATH` | `kubectl plugin list` shows both |
| The plugin acts on the wrong cluster | It reads the kubeconfig itself, or drops `--context` | Use `ConfigFlags`, or pass the context to every call |
| An empty object appears after a change | Apply without a UID, after a deletion | Send the UID |
| The plugin is slow with many objects | The limit of 5 requests a second in client-go | Set `QPS` and `Burst` |
| `<TAB>` shows nothing | `kubectl_complete-NAME` is missing, or Krew installed the plugin | Create the link, check with `kubectl __complete` |
| `decoding stdout: couldn't get version/kind` | The login plugin prints words on standard output | Send them to standard error |
| `plugin returned version ...` | The answer has a fixed version | Copy it from the request |
| `exec plugin didn't return a token or cert/key pair` | An empty `status` | End with an error message and a code other than 0 |
| `standard input is not a terminal` | `interactiveMode: Always` in a script | Use `IfAvailable`, and another identity for scripts |
| `Unauthorized` until the token expires by itself | The plugin repeats a refused token | Refresh if the same process asks again |
| People have to log in again after busy moments | Refresh token used twice | Lock |
| `not allowed: policy set to "DenyAll"` | kuberc | Add the program to an allowlist, if you trust it |
| Watches end now and then with certificate logins | client-go closes all connections for a new certificate | Expected. Restart the watch |

## Debugging

**Is it the right file?** `kubectl plugin list` shows all candidates. `command -v kubectl-expiry` shows the first one.

**Is it kubectl or the plugin?** Start the plugin by its file name. If the result differs, look at `KUBECTL_PATH` and at an alias in kuberc. `KUBERC=off` switches kuberc off, and with it the credential plugin policy.

**What does the plugin send?** If you added klog's `-v` flag, as this plugin does, `-v=6` shows each request with its status and `-v=8` also bodies. Output at that level can contain the content of Secrets. Do not post it.

**What does the login plugin get and say?** Run it by hand. Without the variable it acts for a person. With it, you play client-go. The answer contains a real credential, so show only the parts you need:

```sh
export KUBERNETES_EXEC_INFO='{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","spec":{"interactive":false}}'
example-login token --issuer https://login.example.com --client-id kube-blue | jq '{apiVersion, expires: .status.expirationTimestamp}'
```

**Who does the server think I am?** `kubectl auth whoami`. If the plugin works and this fails with `Unauthorized`, the token is fine as JSON but the API server does not accept it. The reasons are in the log of the API server, not in the answer. Compare `iss` and `aud` of the token with the server's configuration.

**How often does it run?** A failing plugin is started several times by one kubectl command, because kubectl repeats its first requests. Five identical messages are one problem, not five.

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means |
|---|---|---|---|
| Variables for plugins | kubectl creates no plugin-specific variables (Extend kubectl with plugins) | Sets `KUBECTL_PATH`, since v1.37 (`staging/src/k8s.io/kubectl/pkg/cmd/plugin.go`) | Use it, with a fallback |
| `kubectl plugin list` | The first line is "The following kubectl-compatible plugins are available:" (same page) | "The following compatible plugins are available:" (`pkg/cmd/plugin/plugin.go` in the same module) | Do not parse this text. `--name-only` exists |
| `interactiveMode: Always` with `-f -` | The plugin runs only if standard input is available for the user (Authentication) | Only the clients of the resource builder know that standard input is taken (`staging/src/k8s.io/cli-runtime/pkg/resource/builder.go`). In a terminal, `kubectl create -f -` started a login from its discovery client | Finish the login before you type a manifest |
| Import for cloud providers | Go plugins need `import _ "k8s.io/client-go/plugin/pkg/client/auth"` to log in at many clouds (Krew, best practices) | The package holds the old `oidc` provider and stubs that report the removal of the others (`staging/src/k8s.io/client-go/plugin/pkg/client/auth`). Exec plugins work without it | Not needed for exec plugins. Our plugin has no such import |
| Case of `sha256` | An example manifest shows upper case (Krew, developer guide) | The validator accepts only lower case (Krew v0.5.0, `internal/index/validation`) | Use the output of `sha256sum` |

## Checklist

For a kubectl plugin:

- [ ] The name is specific, and `kubectl plugin list` shows no warning
- [ ] `--context`, `-n`, `-A` and `KUBECONFIG` work, also in every kubectl call of a script
- [ ] It works with a CRD that you have never seen
- [ ] `-o json` and `-o name` are clean, and words go to standard error
- [ ] Exit codes are documented, and Ctrl-C gives 130
- [ ] Changes use patches with your own field manager and with the UID
- [ ] Dry runs are tested for changing nothing
- [ ] Deletions show the place, ask, and use preconditions
- [ ] The credential plugin policy is honoured
- [ ] There is a `version` command, a checksum and a license

For a login plugin:

- [ ] Only the answer is on standard output, in the version of the request
- [ ] `expirationTimestamp` is set, with a margin
- [ ] Files have mode `0600`, and the directory `0700`
- [ ] A lock on a separate file covers read, refresh and write
- [ ] A refused token leads to a refresh
- [ ] Nothing waits for a person if `spec.interactive` is false
- [ ] TLS of the issuer is checked, and `state`, PKCE and `nonce` are used
- [ ] A test searches output at the highest verbosity for tokens
- [ ] Each cluster has its own audience

## Try it yourself

1. Write `kubectl-where` in shell. It prints context, server and namespace. Then call it with `--context` of a context that does not exist. What is the exit code?
2. Take stage 2 and add `--exit-code`. Then decide what the code should be if some objects were found and one type could not be read.
3. Remove the UID from `apply`, and delete the object between the read and the patch. What is in the cluster afterwards? Then think of a type for which an empty object would do harm.
4. Write a login plugin with a lock that covers only the refresh, and not the reading before it. Start ten of them with an expired token, and count the requests at the issuer. Is that enough?

## Sources

Kubernetes documentation:

- Extend kubectl with plugins: `/docs/tasks/extend-kubectl/kubectl-plugins/`
- Kubectl user preferences (kuberc): `/docs/reference/kubectl/kuberc/`
- Authenticating, client-go credential plugins: `/docs/reference/access-authn-authz/authentication/`
- Client Authentication (v1): `/docs/reference/config-api/client-authentication.v1/`
- Version Skew Policy: `/releases/version-skew-policy/`
- Kubernetes blog, 2026-01-09: "Kubernetes v1.35: Restricting executables invoked by kubeconfigs via exec plugin allowList added to kuberc"

Kubernetes source, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0, below `staging/src/k8s.io`:

- `kubectl/pkg/cmd/plugin.go`, `kubectl/pkg/cmd/cmd.go`, `kubectl/pkg/cmd/plugin/plugin.go`, `kubectl/pkg/cmd/plugin/plugin_completion.go`
- `kubectl/pkg/kuberc`, `kubectl/pkg/config/v1/types.go`, `kubectl/pkg/cmd/get`, `kubectl/pkg/cmd/util/helpers.go`
- `cli-runtime/pkg/genericclioptions`, `cli-runtime/pkg/resource/builder.go`, `cli-runtime/pkg/resource/helper.go`
- `client-go/plugin/pkg/client/auth/exec/exec.go`, `client-go/tools/auth/exec/exec.go`, `client-go/tools/watch/retrywatcher.go`
- `apiserver/pkg/endpoints/handlers/patch.go`
- `CHANGELOG/CHANGELOG-1.37.md` at the root, for `KUBECTL_PATH`

Enhancement proposals, the GitHub repository `kubernetes/enhancements`: 541 (exec credential plugins), 3104 (kuberc).

Krew, the GitHub repository `kubernetes-sigs/krew` at v0.5.0: the developer guide (naming, best practices, manifest, local installation, submission, custom indexes) and `cmd/validate-krew-manifest`. The index was read on 2026-12-30.

Standards: OpenID Connect Core 1.0, RFC 7636 (PKCE), RFC 8252 (OAuth for native apps), RFC 8628 (device flow), RFC 9700 (OAuth security).

For comparison: the README of `int128/kubelogin`.

## Self-check questions

1. `kubectl-shop` and `kubectl-shop-stop` are on the `PATH`. What runs for `kubectl shop stop web`, and what for `kubectl shop --all stop`?
2. Why does the exit code of a plugin reach your shell unchanged on Linux?
3. A plugin applies a patch with server-side apply. Why is the UID in it?
4. The user confirms a deletion after five minutes. Which two values protect against a wrong deletion, and what does each one catch?
5. Your kuberc says `DenyAll`. A plugin that you installed still starts the login program of the kubeconfig. How can that be?
6. How does `example-login` notice that the server refused a token, although client-go does not say so?
7. Why did no kubectl fail in the race test, although the login was already lost?
8. Why is the lock not on the session file itself?

> [!success]- Answers
> 1. `kubectl-shop-stop` with `web`. In the second case `kubectl-shop` with `--all stop`, because the search ends at the first flag.
> 2. kubectl replaces itself by the plugin with `exec`. There is no process in between that could change the code.
> 3. Apply creates an object that does not exist. With a UID the server refuses instead, because a new object cannot have a given UID.
> 4. The UID catches a new object with the same name. The resource version catches any change to the object, for example a later end date.
> 5. The policy is in a file that kubectl reads. Other clients of client-go have to fill in `ExecProvider.PluginPolicy` themselves, and this plugin does not.
> 6. client-go keeps a credential in memory until it expires. If the same process asks again earlier, it must have been refused. The plugin stores to whom it gave the credential.
> 7. One plugin had written a good ID token, and kubectl repeats its first requests. The API server does not know that the provider ended the login. The loss shows only when the next refresh is refused.
> 8. The session file is replaced by renaming. A process that waits for a lock on the old file would then hold a lock that nobody else looks at.

**Next:** [[Kubernetes/10 Extending Kubernetes/05 The Project/_landing]]
