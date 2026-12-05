#iam-ory #protocols

# Machine identity basics

> [!abstract] What you will learn
> - What a machine (non-human) identity is: services, jobs, pipelines, devices, and the people's tools that act on their behalf, and why they outnumber human identities.
> - The three generations of machine credentials: shared static secrets, issued per-workload credentials, and attested short-lived identity.
> - The "secret zero" problem: every credential needs another credential to fetch it, unless the platform can vouch for the workload.
> - Where static secrets leak, shown by recovering a "deleted" key from a container image layer, build arguments from image metadata, and a removed key from git history.
> - The building blocks this sub-module covers: Kubernetes ServiceAccount tokens, CI/CD (continuous integration and delivery) workload identity federation, mutual TLS (mTLS) with SPIFFE, and service-to-service patterns with Ory Hydra.
> - A decision table for choosing a machine-credential approach.

## The problem

Asha logs in once a day. The reports service that shows her dashboards calls the billing API thousands of times an hour, a nightly job copies data to object storage, the CI pipeline deploys to the cluster, and Grafana scrapes a dozen metrics endpoints. Each of those callers needs to prove who it is, and each callee needs to decide what it may do. Those callers are machine identities, also called workload identities or non-human identities.

They differ from people in ways that break human-oriented identity tooling:

| | Human | Machine |
|---|---|---|
| Number | One per person | Many per service, per environment, per replica |
| Authentication | Something you know, have or are; interactive | No one to type a password or tap a passkey |
| Lifetime | Years | Seconds (a pod, a CI job) to years (a legacy server) |
| Lifecycle owner | HR ([[01 - Joiner, Mover, Leaver]]) | Often nobody: created by a script, forgotten when the service is retired |
| Typical credential | Password plus MFA, session cookie | API key, client secret, certificate, platform token |

The usual result is long-lived shared secrets copied into configuration files, environment variables, container images, CI settings and chat messages. They never expire, nobody knows who has them, and rotating one breaks something unknown. The rest of this chapter shows how they leak and what replaces them.

## Three generations of machine credentials

```mermaid
flowchart LR
    G1["1. Shared static secret: one API key in many places"] --> G2["2. Issued per-workload credential: client ID and secret or key pair per service"]
    G2 --> G3["3. Attested, short-lived identity: the platform vouches for the workload and issues a credential that expires in minutes"]
```

**1. Shared static secrets.** A password, API key or token created once and pasted wherever needed. Simple, and the source of most machine-credential incidents: no attribution (every caller looks the same), no expiry, painful rotation. API keys get their own chapter ([[15 - API Keys and Service Credentials]]).

**2. Issued per-workload credentials.** Each service gets its own credential from an authority: an OAuth client with a secret or, better, a key pair used with `private_key_jwt` for the client credentials grant ([[06 - Client Credentials]]); or a TLS client certificate. Calls are attributable and revocable per service. But the credential is still a long-lived secret that has to be delivered to the workload and stored somewhere.

**3. Attested, short-lived identity.** The platform the workload runs on already knows what it is: Kubernetes knows the pod and its ServiceAccount, GitHub Actions knows the repository, branch and workflow, a SPIFFE agent knows the process's Unix user or container labels. The platform issues a credential that names the workload and expires in minutes, and the receiving side trusts the platform's issuer. Nothing long-lived is stored in the workload. This is the model behind:

- Kubernetes projected ServiceAccount tokens ([[02 - Kubernetes ServiceAccount Tokens]]);
- CI/CD OpenID Connect (OIDC) tokens exchanged for cloud or API access ([[03 - CI and CD Workload Identity Federation]]);
- SPIFFE (Secure Production Identity Framework for Everyone) SVIDs (SPIFFE Verifiable Identity Documents) used for mutual TLS ([[04 - mTLS and SPIFFE]]).

SPIFFE states the goal in one line: "a framework capable of bootstrapping and issuing identity to services across heterogeneous environments and organizational boundaries" ([SPIFFE](https://github.com/spiffe/spiffe/blob/main/standards/SPIFFE.md)). Its Workload API makes the "no stored secret" property explicit: it "explicitly does not include an authentication handshake or authenticating token from the workload", and implementations identify the caller "via an out-of-band method, such as inspecting the properties of the process calling the Unix domain socket that are provided by the operating system" (same document, §4).

### Secret zero

Every scheme in generation 2 hits the same wall: to fetch its credential from a vault, the workload must authenticate to the vault, which needs a credential, which must be delivered somehow. That first credential is "secret zero". Generation 3 breaks the loop with **attestation**: instead of presenting a secret, the workload is identified by facts the platform can observe and the workload cannot forge (the kubelet knows which pod a volume belongs to; the GitHub runner knows which repository started the job; the operating system knows a process's user ID). The trust moves from "who holds this string" to "what is this process, according to the platform it runs on".

### Identity is not authorization

A machine identity says *which* workload is calling. Deciding *what* it may do is a separate step, exactly as for people: scopes and audiences in OAuth ([[05 - Service-to-Service Authentication Patterns]]), permission checks in Keto ([[07 - Fine-Grained Permissions with Keto]]), or a policy on the receiving service. An identity system that issues every workload the same broad token has solved attribution, not least privilege.

## Seeing it: where static secrets leak

The demo shows two of the most common leaks: a container image that "removes" a secret after using it, and a git repository where a committed key was "removed" in the next commit. All three secrets are random throwaway values generated by the script and deleted on exit.

`Dockerfile`:

```dockerfile
FROM docker.io/library/alpine:3.20
ARG DB_PASSWORD
ARG REPORTS_TOKEN
ENV REPORTS_API_TOKEN=$REPORTS_TOKEN
COPY api-key.txt /app/api-key.txt
RUN test -n "$DB_PASSWORD" && echo "migrating schema with the db password" && rm /app/api-key.txt
CMD ["ls", "-la", "/app"]
```

`run.sh` builds the image with the two build arguments and a random API key file, runs it, then looks for the secrets with `docker image inspect`, `docker history` and `docker save` (the layer search is `findlayers.py`, Python standard library). It then creates a throwaway git repository, commits a config file with the key, replaces the key with a placeholder in a second commit, and searches the history. It uses the `docker` CLI with `DOCKER_BUILDKIT=0` (the classic builder API, which Podman also serves); rootless Podman users set `DOCKER_HOST` to the Podman socket. Secrets are shown only as a 16-character prefix.

Output (rootless Podman 5.4.2 through Docker CLI 29.6.1, alpine 3.20, git 2.47.3, Python 3.13.5, captured 2026-12-03 UTC; a second run differed only in the random secret values, layer digests and one metadata file size (2648 instead of 2649 bytes)):

```text
== 1. Build an image that 'removes' its API key after use
  built localhost/secret-sprawl-demo:demo
  inside a running container:
    total 8
    drwxr-xr-x    1 root     root          4096 Dec  3 21:18 .
    dr-xr-xr-x    1 root     root          4096 Dec  3 21:18 ..

== 2. docker image inspect: environment baked into the image config
  REPORTS_API_TOKEN=demo-reports-tok...

== 3. docker history: build arguments recorded with each step
  2:|2 DB_PASSWORD=<DB_PASSWORD value: demo-db-pw-21de9...> REPORTS_TOKEN=<REPORTS_TOKEN value> /bin/sh -c test -n "$DB_PASSWORD" && echo "migrating schema with the db password" && rm /app/api-key.txt
  5:/bin/sh -c #(nop) ARG DB_PASSWORD REPORTS_TOKEN
  6:/bin/sh -c #(nop) ARG DB_PASSWORD
  history lines containing the real DB password: 1

== 4. docker save: every layer is still in the archive
  layer 40e46eb41684399d27b9e5b6... has /app/api-key.txt (38 bytes), content matches the original key: True
  layer c2bf744397348c9500a52714... has the whiteout app/.wh.api-key.txt (the 'deleted' marker)
  7b4fd0de9861bcb78a9ac041765635 (JSON, 2649 bytes) contains: DB_PASSWORD, REPORTS_TOKEN
  163cf31f410703b159e4c140fa2eb8 (JSON, 1239 bytes) contains: REPORTS_TOKEN
  layers: 3; copies of the key file: 1

== 5. git: a key committed, then deleted in the next commit
  commits: Read the key from the environment;Add reports config;
  key in the current tree: 0
  commits whose diff adds or removes the key (git log -S):
    <sha> Read the key from the environment
    <sha> Add reports config
  key recovered from history: yes
```

### Reading the output

**The running container looks clean.** `/app` is empty: the `RUN` step deleted the key. That is what the image's author checked, and it proves nothing.

**`ENV` is part of the image.** The token passed as a build argument and copied into `ENV` sits in the image configuration, readable by anyone who can pull the image, with `docker image inspect`.

**Build arguments are recorded.** `docker history --no-trunc` shows the `RUN` step prefixed with `|2 DB_PASSWORD=... REPORTS_TOKEN=...`: the values of the build arguments used by that step. The password was never in `ENV` and never in a file, and it is still in the image metadata.

**Deleted files stay in their layer.** Image layers are additive. The `COPY` layer contains `/app/api-key.txt` with the original content; the next layer adds only a whiteout entry (`.wh.api-key.txt`) that hides it from the running container. `docker save` exports every layer, so anyone with the image has the key. The JSON metadata in the archive also contains both build-time secrets.

**Git keeps everything.** The current tree has no key, and `git log -S` finds the commit that added it and the one that removed it; `git show HEAD~1:config.env` recovers it. Removing a secret from history requires rewriting history *and* assuming every clone, fork, CI cache and backup already has it, so the only real fix is to revoke and rotate the secret.

> [!danger] Production-critical: a leaked secret is revoked, not deleted
> Once a secret has been in an image layer, a build log or a commit, assume it is public. Revoke it, issue a new one, and then clean up. Build-time secrets belong in BuildKit secret mounts (`RUN --mount=type=secret`), which are not written to layers or history, and runtime secrets belong in the platform's secret store or, better, are replaced by short-lived platform identity.

### The common leak paths

| Where | How it leaks | Better |
|---|---|---|
| Container image | `COPY`, `ENV`, `ARG` used in `RUN`, files deleted in a later layer | BuildKit secret mounts; inject at runtime; workload identity |
| Git | Committed `.env`, config, test fixtures; "removed" in a later commit | Pre-commit and server-side secret scanning; secrets never in the repository |
| CI logs | `set -x`, verbose tools, error messages printing headers | Masking, short-lived OIDC credentials ([[03 - CI and CD Workload Identity Federation]]) |
| Environment variables | Visible in `/proc/<pid>/environ`, crash dumps, debug endpoints, child processes | Files with tight permissions, or no static secret at all |
| Kubernetes Secrets | Base64, not encryption; readable by anyone with `get secrets` in the namespace | RBAC (role-based access control), encryption at rest, projected tokens ([[02 - Kubernetes ServiceAccount Tokens]]) |
| Chat, tickets, wikis | Pasted to "quickly test" | Secret-sharing tools with expiry; revoke after |

## How it looks in Ory

| Need | Ory building block (v26.2.0) |
|---|---|
| Machine-to-machine OAuth tokens | Hydra `client_credentials` grant, one OAuth client per service, `private_key_jwt` client authentication ([[06 - Client Credentials]], [[05 - Service-to-Service Authentication Patterns]]) |
| Trusting tokens from a workload platform | Hydra's JWT bearer grant (RFC 7523) with trusted issuers, used in [[02 - Kubernetes ServiceAccount Tokens]] and [[03 - CI and CD Workload Identity Federation]] |
| Checking tokens at an API | Hydra introspection, or Oathkeeper in front of the API |
| Permissions for services | Keto relation tuples with the service as subject ([[07 - Fine-Grained Permissions with Keto]]) |
| Human-held API keys | Not in open-source Kratos ([[15 - API Keys and Service Credentials]]) |
| Issuing workload certificates | Not an Ory feature; SPIFFE/SPIRE, cert-manager or a service mesh ([[04 - mTLS and SPIFFE]]) |

> [!info] Standard versus implementation
> Hydra has no token exchange grant (RFC 8693) in v26.2.0 ([[08 - Token Exchange]]). Where a platform token must become an Ory-issued access token, the JWT bearer grant is the available path, with the limits shown in the next chapters.

## In the homelab

From a read-only look at the homelab repository: Kubernetes Secrets are created out of band by numbered scripts (for example `scripts/12-airflow-secrets.sh`) that generate the values once, record them in a gitignored local file and create the Secrets from it; the script refuses to run if that file is not gitignored. The manifests reference Secrets by name (`valuesFrom`, `existingSecret`, `secretKeyRef`). That keeps secrets out of git, which is the leak the demo shows. The repository's to-do list includes "Key vault, then move every secret onto it." Machine identity for the homelab (for example Flux, Grafana data sources, the Cloudflare tunnel token) is a decision for you in the capstone.

## Failure modes

| Symptom | Likely cause |
|---|---|
| A key "removed" from an image is found in a scan | Deleted in a later layer; still in the `COPY` layer |
| Database password visible to anyone who can pull an image | Passed as a build argument used in `RUN` |
| A revoked key keeps working somewhere | The same shared secret is used by several services; only one was updated |
| Nobody can say which service made a call | Shared credential, no per-workload identity |
| An outage when a secret is rotated | Unknown consumers of a static secret |
| A retired service's credential still works years later | No owner or lifecycle for machine identities |

## Debugging

- **Scan images, not just repositories**: `docker history --no-trunc`, `docker image inspect`, and a layer scan like `findlayers.py` (or an image secret scanner).
- **Scan full git history**, not just `HEAD`: `git log -p -S '<prefix>'` or a dedicated scanner.
- **Inventory machine identities**: list OAuth clients, Kubernetes ServiceAccounts with bound roles, cloud service accounts and API keys, each with an owner and a last-used date.
- **Track last use**: an unused credential is the cheapest one to revoke.

## When to use which approach

| Situation | Approach |
|---|---|
| Workload runs on Kubernetes and calls the API server or an in-cluster service | Projected ServiceAccount token with an audience ([[02 - Kubernetes ServiceAccount Tokens]]) |
| CI/CD pipeline deploys or calls an API | The CI platform's OIDC token, federated to a short-lived credential ([[03 - CI and CD Workload Identity Federation]]) |
| Service mesh or many services across platforms needing mutual authentication | SPIFFE/SPIRE or mesh-issued certificates with mTLS ([[04 - mTLS and SPIFFE]]) |
| Service calls an OAuth-protected API | Hydra `client_credentials` with `private_key_jwt`, short token lifetime, narrow audience ([[05 - Service-to-Service Authentication Patterns]]) |
| Third-party SaaS that only accepts API keys | A static key per consumer, stored in a secret store, with an owner, a rotation date and monitoring |
| Build needs a secret | BuildKit secret mount; never `ARG`, `ENV` or `COPY` |

## Key takeaways

- Machine identities outnumber people, lack an interactive login and usually lack a lifecycle owner.
- Static shared secrets leak through images, git, logs and environments, and cannot be attributed or rotated safely.
- Per-workload credentials add attribution; attested short-lived identity removes the stored secret entirely.
- Secret zero is solved by attestation: the platform vouches for the workload.
- Deleted files and build arguments remain in image layers and metadata; removed commits remain in history. Revoke, then clean.
- Identity says which workload; authorization (scopes, audiences, permissions) says what it may do.

## Common misconceptions

- **"We deleted the secret in the Dockerfile, so it is not in the image."** It is in the earlier layer and possibly in the history.
- **"Kubernetes Secrets are encrypted."** They are base64-encoded; encryption at rest is a separate cluster setting, and anyone with `get secrets` can read them.
- **"A private repository is a safe place for secrets."** Every clone, fork, CI cache and laptop has a copy.
- **"Rotating secrets regularly is enough."** It shrinks the window; short-lived, attested credentials remove it.
- **"One service account for all our jobs is simpler."** It is simpler until you need to know which job did something, or revoke one.

## Self-check questions

1. Give three ways machine identities differ from human identities.
2. What is "secret zero", and how does attestation avoid it?
3. In the demo, the running container showed no key. Name the three places the secrets were still found.
4. Why is `git log -S` able to find a key that is no longer in any file?
5. What does a per-workload credential give you that a shared secret does not, and what problem does it still have?
6. Why is a machine identity not enough for least privilege?

> [!success]- Answers
> 1. Any three of: far more of them; no interactive authentication; lifetimes from seconds to years; no natural lifecycle owner; typically authenticated with static secrets or platform tokens.
> 2. The first credential a workload needs in order to fetch its other credentials. Attestation identifies the workload from facts the platform observes (pod, repository, process user), so no initial secret has to be delivered.
> 3. The image configuration (`ENV` via `docker image inspect`), the image history and metadata (the build arguments in the `RUN` step), and the `COPY` layer inside the `docker save` archive (the key file itself).
> 4. Git stores every commit; `-S` searches the diffs of all commits for the string, so it finds the commit that added the key and the one that removed it.
> 5. Attribution and per-service revocation. It is still a long-lived secret that must be delivered and stored, with secret zero and leak risks.
> 6. Identity only says which workload is calling. What it may do needs scopes, audiences or permission checks; issuing broad tokens to identified workloads still over-privileges them.

## Exercises

1. Rewrite the `Dockerfile` to use a BuildKit secret mount (`RUN --mount=type=secret,id=dbpw`) and rerun the layer and history checks with BuildKit enabled. Confirm no secret appears.
2. Install a secret scanner (for example gitleaks or trufflehog) in a throwaway directory and point it at the demo's git repository and image archive. Which findings does it report, and which does it miss?
3. Inventory the machine identities in a system you know: list each credential, its owner, where it is stored, its lifetime and when it was last rotated.
4. Pick one static secret from that inventory and sketch how generation 3 (platform identity) would replace it.

## What changed in your mental model?

Before: machine authentication means an API key in an environment variable. After: machine identities are the majority of identities, static secrets leak through paths you do not watch (layers, history, metadata), and the goal is short-lived credentials issued on the basis of attestation by the platform the workload runs on, followed by authorization on top.

## Can you explain this to a teammate?

A teammate says "the key is safe, I `rm` it in the Dockerfile right after the migration runs". Show them sections 3 and 4 of the output and explain in two minutes what to do instead, both for the build and for the key that is already in the registry.

## Red-team this design

> All twelve microservices share one API key for the internal billing API. It is passed as a build argument so each image "has it built in". The key was committed once to the monorepo and removed the same day. It has never been rotated because nobody knows every place it is used.

What can go wrong?

> [!success]- Discussion
> - **Every image leaks it**: anyone with registry read access (CI runners, developers, a compromised pull secret) recovers it from the history or metadata.
> - **Git history leaks it**: every clone and fork of the monorepo contains it.
> - **No attribution**: billing cannot tell which service made a call, so abuse cannot be traced or blocked selectively.
> - **No rotation**: a leaked key stays valid forever, and rotating it is an outage across twelve services.
> - **Fix**: revoke the key now; give each service its own identity (OAuth client with `private_key_jwt`, or platform tokens trusted by an authorization server), short-lived tokens with an audience for the billing API, and per-service permissions.

## Common interview and system-design question

*"How do services in your platform authenticate to each other, and how do you avoid long-lived secrets?"* A strong answer distinguishes identity from authorization, uses the platform's attested identity (Kubernetes projected tokens, CI OIDC, SPIFFE) to obtain short-lived credentials, uses mTLS or OAuth access tokens with narrow audiences between services, keeps any unavoidable static secrets per consumer in a secret store with owners and rotation, and scans images and history for leaks. Strong candidates explain secret zero and how attestation removes it.

## What to build next

Continue with [[02 - Kubernetes ServiceAccount Tokens]], which takes the most common workload platform and shows its identity tokens end to end, including trusting them in Ory Hydra.

**Next:** [[02 - Kubernetes ServiceAccount Tokens]]
