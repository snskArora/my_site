#iam-ory #threat-models #hydra

# Threat model: CLI tools and CI pipelines

> [!abstract] What you will learn
> - Why command-line tools (CLIs) and CI (continuous integration) jobs are the places where long-lived credentials collect: developer laptops, build runners, environment variables, token files and job logs.
> - Assets, actors, trust boundaries, attack vectors, impact, controls, detection signals and residual risks for CLIs and pipelines, in the eight-part format of Module 08.
> - A captured run on Linux showing four everyday leaks: a token in a command-line argument readable by every local user, an environment variable inherited by grandchildren, `set -x` writing the token into the job log, and a token file created world-readable.
> - A captured run against Ory Hydra v26.2.0 in which a CI trust relationship with `allow_any_subject` hands deploy tokens to pull requests and to someone else's repository, and a pinned subject does not.
> - Why a CI provider's token issuer is shared by every repository on that platform, so trusting the issuer alone trusts everyone's workflows.
> - How the homelab's own CLI and CI credentials (a Cloudflare API token, Access service tokens in another repository's CI secrets, the Flux deploy key) fit this model.

## The system in scope

Two kinds of non-browser clients that act on behalf of someone:

1. **CLI tools** run by a person: `examplectl login`, `kubectl`, `gh`, `pulumi`, the Ory CLI. They obtain credentials by a loopback redirect with PKCE (Proof Key for Code Exchange) or the device authorization grant ([[07 - OAuth for Native Apps and CLIs]], [[07 - Device Authorization Flow]]), or by pasting a personal access token, and keep them on the developer's machine.
2. **CI pipelines**: jobs on hosted or self-hosted runners that build, test and deploy. They authenticate to registries, clouds, clusters and APIs, either with stored secrets (client credentials, API keys, deploy keys) or with workload identity federation, where the CI platform issues a short-lived OpenID Connect token per job and the target exchanges it ([[03 - CI and CD Workload Identity Federation]]).

The model uses `auth.example.com` (Hydra), `api.example.com` (a deploy API), a GitHub-style CI platform whose token issuer is `https://token.actions.githubusercontent.com`, and a developer laptop. Asha is a developer, Ravi owns the deployment, Mallory is the attacker.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | CLI refresh tokens and session tokens on laptops (Hydra `ory_rt_`, Kratos `ory_st_`, cloud CLI tokens) | Long-lived; often the most powerful credential a developer holds |
| A2 | Personal access tokens and API keys pasted into CLIs or CI secrets | Usually broad and long-lived ([[15 - API Keys and Service Credentials]]) |
| A3 | CI secrets: client secrets, deploy keys, registry passwords, kubeconfigs | Available to any code the pipeline runs |
| A4 | Federated CI trust relationships (issuer, subject, scope) at the authorization server | Decide which jobs get which tokens; a loose one is a standing grant to strangers |
| A5 | Short-lived job tokens (CI OIDC (OpenID Connect) tokens, exchanged access tokens) | Brief, but enough to deploy |
| A6 | Job logs and build artefacts | Where leaked secrets end up and stay |
| A7 | The deployment target itself: the cluster, the cloud account, the release channel | What all of the above unlocks |

## 2. Actors

| Actor | Position | Capability |
|---|---|---|
| Asha, a developer | Laptop with CLIs logged in | Runs tools, scripts and dependencies with her own privileges |
| Ravi, deployment owner | Configures CI secrets and trust relationships | Can make them too broad |
| Mallory, outside contributor | Opens pull requests, forks the repository | Controls the code a `pull_request` job runs |
| Mallory with any repository on the same CI platform | Her own repository, same issuer | Can obtain a validly signed CI token for *her* workflow at will |
| Malicious dependency or build step | Runs inside the job or on the laptop | Reads environment variables, files and process listings; makes network calls |
| Other local users and processes | Same host or shared runner | Read world-readable files and `/proc` entries |
| Log readers | Anyone with access to job logs or log storage | Read whatever the job printed |
| Phisher | Remote | Sends a device-flow code she started herself ([[07 - Device Authorization Flow]]) |

## 3. Trust boundaries

```mermaid
flowchart LR
    subgraph Laptop["Developer laptop"]
        CLI["CLI process"]
        ENV["Environment, argv"]
        FILE[("Token files, OS credential store")]
    end
    subgraph Runner["CI runner (per job)"]
        JOB["Job steps and dependencies"]
        SEC["Injected secrets"]
        LOG[("Job logs, artefacts")]
    end
    subgraph Platform["CI platform"]
        ISS["OIDC issuer (shared by all repositories)"]
        SCM["Repository, workflows, pull requests"]
    end
    subgraph Identity["auth.example.com"]
        HY["Hydra: device flow, loopback, JWT bearer trust"]
    end
    API["api.example.com / cluster / cloud"]
    CLI -->|"1 login (loopback PKCE or device code)"| HY
    CLI -->|"2 store"| FILE
    CLI -->|"3 pass to child processes"| ENV
    SCM -->|"4 triggers job, including from forks"| JOB
    SEC -->|"5 injected as env or files"| JOB
    ISS -->|"6 job OIDC token"| JOB
    JOB -->|"7 exchange (RFC 7523)"| HY
    JOB -->|"8 output"| LOG
    HY -->|"9 access token"| JOB
    JOB -->|"10 deploy"| API
    CLI -->|"11 calls"| API
```

| Boundary | Between | Crossed by |
|---|---|---|
| B1 | The CLI process and everything else on the laptop (other processes, other users, children) | 2, 3 |
| B2 | The repository's trusted branches and untrusted contributions (pull requests, forks) | 4 |
| B3 | Job steps and the secrets injected into the job (every step is inside it) | 5, 6 |
| B4 | The job and its logs and artefacts | 8 |
| B5 | The CI platform's issuer and the authorization server that trusts it | 7 |
| B6 | Authorization server and deployment target | 9, 10, 11 |

B3 is the CI equivalent of the browser's missing boundary in [[14 - Threat Model - Token Storage in Browsers and Mobile]]: any step, including a third-party action or a dependency's install script, runs with the job's secrets. B5 is where federation is won or lost.

## 4. Attack vectors

| ID | Boundary, STRIDE (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege) | Attack vector |
|---|---|---|
| T1 | B1; I | **Token in argv.** `examplectl --token=...` or `curl -H "Authorization: Bearer $T"`; the argument list is readable by other local users through `ps` and `/proc/PID/cmdline` |
| T2 | B1, B3; I | **Token in an inherited environment.** Every child process, script and dependency the CLI or job starts receives the variable |
| T3 | B4; I | **Token in logs.** `set -x`, verbose HTTP debugging, error messages that print requests, and test output write tokens into job logs that many people can read and that are kept for months |
| T4 | B1; I | **World-readable token file.** A CLI writes its token cache with the default umask, or into a shared or synced directory |
| T5 | B2, B3; E | **Poisoned pipeline execution.** A pull request changes the workflow, a build script or a dependency, and the job runs that code with secrets or with permission to request a deploy token |
| T6 | B5; S, E | **Loose federation trust.** The authorization server trusts the CI issuer with any subject, or a subject pattern too broad, so pull-request jobs or other people's repositories on the same platform obtain deploy tokens |
| T7 | B5; S | **Replay of a leaked CI token.** A job OIDC token copied from a log or an artefact is exchanged again before it expires |
| T8 | B3; E | **Long-lived CI secrets.** A client secret, API key or kubeconfig stored as a CI secret works forever from anywhere once it leaks |
| T9 | B1; S | **Device-code phishing.** Mallory starts a device flow for a developer CLI and convinces Asha to approve it ([[07 - Device Authorization Flow]]) |
| T10 | B1; S, I | **Laptop compromise.** Malware or a malicious dependency reads the CLI token caches and the OS credential store items the user can unlock |
| T11 | B6; E | **Over-scoped tokens.** The CLI or pipeline gets one token valid for every environment and every operation |

## 5. Impact

| Vector | If it succeeds |
|---|---|
| T1 to T4, T10 | Mallory holds Asha's CLI credentials: as long as the refresh token or personal token lives, she is Asha at every API the CLI can reach |
| T5, T6 | Mallory deploys to production, or reads production secrets, from a pull request or from her own repository |
| T7 | One more deploy with a legitimate job's identity, within the token's validity window |
| T8 | Persistent access that survives the pipeline, the contributor, sometimes the company |
| T9 | Mallory's device holds Asha's tokens |
| T11 | Any of the above reaches every environment instead of one |

## 6. Controls

| Vector | Control | Where |
|---|---|---|
| T1 | Never accept secrets as command-line arguments; read them from a file descriptor, standard input, a file or the credential store. Send headers from a file (`curl -H @file`, `--data-urlencode name@file`). On shared hosts, mount `/proc` with `hidepid` | CLI design, host |
| T2 | Scope environment variables to the single step that needs them; clear them before starting children; prefer files with `0600` | CLI and pipeline |
| T3 | No `set -x` in steps that handle secrets; redact `Authorization` and `Cookie` in debug output; rely on the CI platform's secret masking only as a backstop; secret-scan logs and artefacts, which token prefixes make easy (`ory_at_`, `ory_rt_`, `ory_st_`). OWASP: "secrets must not be printed out to the console, logged, or stored in a system's command history files" ([CI/CD Security Cheat Sheet, Secrets Management](https://cheatsheetseries.owasp.org/cheatsheets/CI_CD_Security_Cheat_Sheet.html#secrets-management)) | Pipeline |
| T4, T10 | OS credential store first; otherwise a `0600` file in a `0700` directory, created with the right mode, not fixed afterwards ([[07 - OAuth for Native Apps and CLIs]]). Short CLI sessions and refresh rotation | CLI |
| T5 | Jobs triggered by untrusted contributions get no secrets and no permission to request deploy tokens; deploys run only from protected branches or protected environments with required reviewers; pin third-party actions and dependencies by hash | CI platform configuration |
| T6 | Pin the trust to immutable, specific subjects: the environment or branch that deploys, and owner and repository IDs where the platform provides them. GitHub's documentation: "you **must** define at least one condition, so that untrusted repositories can't request access tokens for your cloud resources" ([OpenID Connect reference](https://docs.github.com/en/actions/reference/security/oidc), read 2026-11-29). In Hydra, set `subject`, never `allow_any_subject`, and grant only the scopes that job needs | Authorization server (B5) |
| T7 | Short CI token lifetimes; the authorization server keeps used `jti` values (RFC 7523 §3, item 7: it "MAY ensure that JWTs are not replayed by maintaining the set of used "jti" values", [RFC 7523](https://www.rfc-editor.org/rfc/rfc7523#section-3)); keep Hydra's `jti_optional` at its default `false` and lower `oauth2.grant.jwt.max_ttl` from its `720h` default | Authorization server |
| T8 | Replace stored secrets with workload identity federation; where a secret must stay, scope it to one environment, rotate it, and give it an expiry | CI platform, authorization server |
| T9 | Prefer loopback PKCE on machines with a browser; device-flow consent pages that name the client and ask the user to confirm the device is theirs (RFC 8628 §5.4) | Authorization server, login UI |
| T11 | One client or trust per environment, audience-restricted tokens, least-privilege scopes ([[03 - Resource Indicators and Audience]]) | Authorization server |

## 7. Detection signals

| Signal | Source | Catches |
|---|---|---|
| Token exchanges whose subject is not on the expected list (pull requests, unknown repositories) | Hydra request logs and the access token's `sub` at the deploy API | T6 |
| `jti_known` errors on the JWT bearer grant | Hydra token endpoint responses | T7 |
| Deploys not preceded by a run on a protected branch or environment | CI audit log correlated with deploy API logs | T5, T6 |
| Secret-scanner hits in job logs, artefacts or repositories | Log and repository scanning for token prefixes | T3, T8 |
| CLI refresh tokens used from two networks, or refresh token reuse (Hydra revokes the family) | Hydra, API gateway | T1, T2, T4, T10 |
| Device-flow approvals where the approving browser and the polling client are on different networks | Hydra login and device logs | T9 |
| Workflow file changes in pull requests | Repository rules, code owners on `.github/workflows/` | T5 |
| A token used at an environment or API outside its intended audience, or a CLI or CI client whose registered scopes cover more environments than its job | Deploy API rejection logs by `aud` and `client_id`; a scheduled review of client registrations (`audit.py` from [[03 - Threat Model - OAuth Clients]] reports clients without an audience) | T11 |

## 8. Residual risks

- **Anything that runs in the job runs with the job's power.** Pinning and review reduce the chance of malicious code in a deploy job; they do not remove it.
- **The CI platform is a trusted third party.** If its issuer key or its own permissions model fails, federated trust fails with it.
- **Hydra's trust matches issuer and subject only.** A Hydra JWT-bearer trust relationship has `issuer`, `subject` or `allow_any_subject`, `scope`, `jwk` and `expires_at` (`oauth2/trust/handler.go`); it cannot also require claims such as `ref`, `event_name` or `repository_id`. Anything finer must be encoded in the subject (GitHub lets you customise the `sub` claim) or checked by the API that receives the token. Hydra also needs the issuer's key registered in the trust (`jwk`); it does not fetch the CI platform's JWKS (its published set of signing keys), so key rotation at the platform means updating the trust.
- **Developer laptops remain high-value targets.** OS credential stores protect against other users and some malware, not against code running as the user.
- **Device-flow phishing** with a cooperative-looking real-time phisher is only made harder, not prevented.

## Verifying it: four local leaks and a loose CI trust

The script in `demos/08-threat-models/15-cli-ci/` has two parts. Part A runs on the local Linux host with a random fake token (`ory_at_demo` plus 24 hex characters; the output replaces it with a marker). Part B runs Ory Hydra v26.2.0 on `127.0.0.1:22420` (public) and `22421` (admin) and a small Go program, `mint.go`, that plays the CI platform's issuer: it signs GitHub-Actions-shaped tokens (issuer string `https://token.actions.githubusercontent.com`, a fresh local RSA key, `aud` set to Hydra's token endpoint, a random `jti`, five-minute `exp`) for three subjects.

The key part of Part B, simplified from `run.sh` (the admin URL shortened to `$ADMIN`, the `Content-Type` headers, the key and expiry values and the loop around the three subjects left out):

```bash
PROD="repo:octo-org/octo-repo:environment:prod"
PR="repo:octo-org/octo-repo:pull_request"
OTHER="repo:mallory/any-repo:ref:refs/heads/main"
# a public client that may only use the JWT bearer grant
curl -s -X POST $ADMIN/admin/clients -d '{"client_id":"deployer","token_endpoint_auth_method":"none",
  "scope":"deploy","grant_types":["urn:ietf:params:oauth:grant-type:jwt-bearer"]}'
# the trust relationship, once with "allow_any_subject": true, once with "subject": "$PROD"
curl -s -X POST $ADMIN/admin/trust/grants/jwt-bearer/issuers -d '{"issuer":"https://token.actions.githubusercontent.com",
  "allow_any_subject":true,"scope":["deploy"],"jwk":{...},"expires_at":"..."}'
# each job's token exchanged for a Hydra access token
curl -s $TOKURL -d grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer -d client_id=deployer -d scope=deploy \
  --data-urlencode "assertion@$TMP/t$i"
```

Output (Linux 6.12, bash, Go 1.27.4, Ory Hydra v26.2.0 built from the release tag, curl 8.14.1, captured 2026-11-29; two consecutive runs produced identical output; token values are random and shortened):

```text
== A1. A token passed as a command-line argument is visible in the process list
ps -o args shows:          bash -c sleep 30; true examplectl --token=ory_at_demo<redacted-in-book>
/proc/PID/cmdline mode:    -r--r--r-- owner=sunny
/proc mount options:       rw,nosuid,nodev,noexec,relatime

== A2. A token in an environment variable is inherited by every child process
grandchild sees:           EXAMPLE_TOKEN=ory_at_demo<redacted-in-book>
/proc/PID/environ mode:    -r-------- owner=sunny

== A3. bash xtrace (set -x), common in CI scripts, prints the expanded token into the job log
+ curl -s -o /dev/null -H 'Authorization: Bearer ory_at_demo<redacted-in-book>' http://127.0.0.1:22429/

== A4. A token file written with the default umask vs 077
-rw-r--r--  token-default
-rw-------  token-077

== B. Federated CI: Hydra trusts the CI issuer through the JWT bearer grant (RFC 7523)
trust: issuer + allow_any_subject
  repo:octo-org/octo-repo:environment:prod       -> access_token ory_at_... scope=deploy
  repo:octo-org/octo-repo:pull_request           -> access_token ory_at_... scope=deploy
  repo:mallory/any-repo:ref:refs/heads/main      -> access_token ory_at_... scope=deploy
trust: issuer + subject pinned to the prod environment
  repo:octo-org/octo-repo:environment:prod       -> access_token ory_at_... scope=deploy
  repo:octo-org/octo-repo:pull_request           -> invalid_grant
  repo:mallory/any-repo:ref:refs/heads/main      -> invalid_grant

== B2. The same prod token presented twice (replay of a leaked CI token)
  first  use -> access_token issued
  second use -> jti_known: The jti was already used.
```

### Reading the output

- **A1 (T1):** the token sat in the process's argument list, and `/proc/PID/cmdline` is readable by everyone (`-r--r--r--`). The `/proc` mount has no `hidepid` option, so any local user, including a compromised service account on a shared runner, can list it. The fix is not a permission change but never putting secrets in arguments.
- **A2 (T2):** a variable set for one command reached a grandchild process unchanged. `/proc/PID/environ` is readable only by the owner (`-r--------`), which protects against other users, not against the processes the job starts itself: every dependency's install script inherits it.
- **A3 (T3):** with `set -x`, bash printed the command after expansion, token included, to standard error, which is exactly what CI captures as the job log.
- **A4 (T4):** under the common `022` umask a freshly written token file was readable by every user on the host; under `077` it was not. A CLI must create the file with mode `0600` from the start.
- **B with `allow_any_subject` (T6):** Hydra issued `deploy` tokens to all three. The pull-request job and a job in a completely different repository were as good as the production deploy job, because the only thing Hydra checked was that the token came from the trusted issuer. On a real CI platform, that issuer signs tokens for every repository on the platform: GitHub's documentation gives a single value for the `iss` claim, `https://token.actions.githubusercontent.com`, with no per-repository part, and Mallory can make her own repository's workflow request one whenever she likes.
- **B with a pinned subject:** only the production environment's token was accepted; the other two got `invalid_grant`. GitHub builds `sub` from the repository and the environment, branch, tag or `pull_request` event, and from July 15, 2026 new repositories use an immutable format with owner and repository IDs (`repo:octo-org@123456/octo-repo@456789:...`, [OpenID Connect reference, Immutable subject claims](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims), read 2026-11-29). Pin the immutable form when it is available.
- **B2 (T7):** Hydra remembered the `jti` and refused the second exchange with `jti_known`, so a copied token works at most once, and only until its `exp`.

The OS credential store side of CLIs (where `gh` and `examplectl` keep tokens, and the `0600` fallback file) is captured in [[07 - OAuth for Native Apps and CLIs]].

## How it looks in Ory

| Need | Ory v26.2.0 (open source) |
|---|---|
| CLI login with a browser | Hydra authorization code with PKCE and loopback redirects to `127.0.0.1` on any port ([[07 - OAuth for Native Apps and CLIs]]); PKCE is not enforced by default, so set `oauth2.pkce.enforced_for_public_clients: true` (see [[03 - Authorization Code Flow with PKCE]]) |
| CLI login without a browser | Hydra device authorization grant (`/oauth2/device/auth`), with your own verification page ([[07 - Device Authorization Flow]]) |
| First-party CLI talking to Kratos directly | Kratos API flows return an `ory_st_` session token; treat it like a refresh token on disk |
| CI federation | Hydra's JWT bearer grant (RFC 7523) with trust relationships at `/admin/trust/grants/jwt-bearer/issuers`: `issuer`, `subject` or `allow_any_subject`, `scope`, `jwk`, `expires_at`; `jti` replay is rejected by default (`oauth2.grant.jwt.jti_optional: false`); assertion age capped by `oauth2.grant.jwt.max_ttl` (default `720h`) |
| CI with a stored secret | Hydra client credentials ([[06 - Client Credentials]]); secrets hashed with PBKDF2 at rest in Hydra, but the CI copy is plain |
| Token prefixes for secret scanning | `ory_at_`, `ory_rt_`, `ory_ac_`, `ory_st_` |
| API keys for automation | Not in open-source Kratos or Hydra v26.2.0; see [[13 - Threat Model - API Keys and Service Accounts]] |

The trust API is on Hydra's admin port, which has no authentication ([[12 - Threat Model - Privileged and Admin Users]]): anyone who can reach it can register their own issuer and key and mint deploy tokens. Protecting B5 starts with protecting that port.

## In the homelab

The homelab repository (`~/github/lab`, read 2026-11-29) has no CI workflows of its own, and Flux pulls the repository over SSH (`clusters/homelab/flux-system/gotk-sync.yaml`: `url: ssh://git@github.com/snskarora/lab`, key in the Secret `flux-system`). No pipeline holds a cluster credential, which removes T5 to T8 against the cluster; whoever can push to the repository's main branch deploys instead, so branch protection is the control. Two CLI and CI credentials are in scope:

- **The Cloudflare API token used by the Pulumi CLI.** `infrastructure/iac/cloudflare/README.md` documents an account API token stored in the plain-text secrets file, with permissions to edit DNS, WAF (web application firewall) rules, tunnels and Access applications and service tokens. That is T4 and T10 on the operator's laptop: one file read gives control of the public edge. Options for the operator: an OS credential store or an encrypted secrets file, and splitting the token by permission.
- **Cloudflare Access service tokens in another repository's CI.** The same README says the `flux-hooks` service token "goes into the `my_site` repo secrets `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`" and that service tokens "last a year". That is T8: a long-lived secret reachable by any step of that repository's workflows. Keep pull-request workflows in `my_site` away from it (T5).

These are observations for the operator to act on, not changes this book makes.

## Security review checklist

- [ ] No CLI accepts a secret as a command-line argument; tokens are read from a file, standard input or the OS credential store.
- [ ] CLI token caches are created `0600` in a `0700` directory, or live in the OS credential store.
- [ ] Secret environment variables are scoped to the one step that needs them.
- [ ] No step that handles a secret runs with `set -x` or verbose HTTP logging; job logs and artefacts are secret-scanned for `ory_at_`, `ory_rt_` and `ory_st_`.
- [ ] Jobs triggered by pull requests from untrusted contributors get no secrets and cannot request a deploy token; third-party actions are pinned by hash; code owners review `.github/workflows/`.
- [ ] Every CI federation trust names a specific `subject` (never `allow_any_subject`), grants only that job's scopes, keeps `jti_optional: false` and has a lowered `oauth2.grant.jwt.max_ttl`.
- [ ] No long-lived client secret, API key or kubeconfig is stored as a CI secret where workload identity federation can replace it; any that remain are scoped to one environment and have an expiry.
- [ ] Each environment has its own client or trust with audience-restricted tokens.
- [ ] The device-flow consent page names the client and asks the user to confirm the device is theirs.

## Key takeaways

- CLIs and CI jobs leak tokens through ordinary mechanics: argv, inherited environments, `set -x`, default file modes. The demo showed all four on a stock Linux host.
- Every step in a CI job runs with the job's secrets; untrusted contributions must run without them.
- A CI platform's OIDC issuer signs for every repository on the platform. Trusting the issuer without a specific, immutable subject trusts strangers, as Hydra's `allow_any_subject` demonstrated.
- Hydra's JWT-bearer trust checks issuer and subject only; encode finer conditions in the subject or check them at the API.
- `jti` replay protection and short lifetimes limit leaked CI tokens; Hydra rejects replays by default.
- Federated, short-lived job tokens beat stored secrets, and a pull-based deployer such as Flux removes cluster credentials from CI entirely.

## Common misconceptions

- **"Environment variables are the secure way to pass secrets."** They are better than argv against other users, and worse than files against your own children: every process the job starts inherits them.
- **"The CI platform masks secrets, so logs are safe."** Masking is a backstop for exact registered values; `set -x`, debug output and transformed values are your responsibility.
- **"OIDC federation means no secrets, so it is safe by default."** It moves the risk into the trust condition. With `allow_any_subject`, anyone on the platform is trusted.
- **"Pinning the repository name is enough."** Names can be recycled; GitHub introduced immutable subjects with owner and repository IDs for that reason.
- **"A short-lived CI token can't be replayed."** It can, until `exp`, unless the server tracks `jti`.
- **"The device flow is fine for every CLI."** On a machine with a browser, loopback PKCE has no code to phish.

## Self-check questions

1. Why is a token in a command-line argument readable by other users, while the same token in an environment variable is not?
2. Which processes can read an environment variable set for a CI step?
3. What did `set -x` print in the demo, and where does that output end up in CI?
4. In part B, why did a token from `repo:mallory/any-repo` get a deploy token under `allow_any_subject`?
5. Which fields does a Hydra JWT-bearer trust relationship have, and what follows for claims such as `ref` or `event_name`?
6. What did Hydra answer when the same CI token was used twice, and which setting controls that?
7. Why does Flux's pull model change this threat model for the homelab's cluster?

> [!success]- Answers
> 1. `/proc/PID/cmdline` is world-readable (`-r--r--r--` in the demo) when `/proc` has no `hidepid` option, so `ps` shows arguments to everyone. `/proc/PID/environ` is readable only by the owner.
> 2. The step's own process and every child and grandchild it starts, including scripts, tools and dependency install hooks.
> 3. The fully expanded `curl` command including `Authorization: Bearer <token>`, on standard error, which CI captures as the job log.
> 4. The trust checked only the issuer, and the issuer signs tokens for every repository on the platform. Any subject was allowed.
> 5. `issuer`, `subject` or `allow_any_subject`, `scope`, `jwk` and `expires_at`. Hydra cannot require other claims, so put them into a customised `sub` or check them at the receiving API.
> 6. `jti_known: The jti was already used.` Replay protection is on because `oauth2.grant.jwt.jti_optional` defaults to `false`.
> 7. No pipeline holds a credential to the cluster: the cluster pulls from Git. The attack moves to whoever can write to the deployed branch, so branch protection and review become the controls.

## Exercises

1. Add `--token-file` and `--token-stdin` options to the demo's fake CLI and confirm with `ps` that the token no longer appears.
2. Mount a private `/proc` with `hidepid=2` in a user namespace (or a container) and rerun A1 as a second user.
3. Extend part B with a customised subject that includes `job_workflow_ref`, so that only one reusable workflow can deploy, and show the old-format subject being refused.
4. Write a small Go deploy API that receives Hydra's access token, introspects it, and refuses unless `sub` is on an allow-list, as defence in depth behind the trust relationship.
5. List every credential your own CI uses, its lifetime, which jobs can read it, and whether workload identity could replace it.

## What changed in your mental model?

Before: CLIs and CI are plumbing, and secrets are safe once they are "in the secret store". After: the secret store is where the problem starts. A credential is exposed to every process, log line and file mode it touches on the way to the API, and in CI to every line of code the job runs, including code from strangers. Federation removes the stored secret but turns the trust condition into the credential: an issuer shared by a whole platform is not an identity, a specific immutable subject is.

## Can you explain this to a teammate?

A teammate set up Hydra's JWT bearer grant for the deploy pipeline with `allow_any_subject: true` "because the subject format keeps changing". Using part B of the demo, explain in two minutes who else can now deploy, and what to pin instead.

## Red-team this design

> The deploy workflow runs on every push and every pull request. It authenticates to Hydra with the JWT bearer grant; the trust allows any subject from the CI issuer and grants `deploy admin`. A personal access token with organisation-wide rights is stored as a CI secret for publishing packages and exported as an environment variable at the top of the workflow. Steps run with `set -x` for easier debugging. Developers install the company CLI, which stores its refresh token in `~/.examplectl/token` and accepts `--token` for scripting. Self-hosted runners are shared between all repositories.

What can go wrong?

> [!success]- Discussion
> - **Any subject from the issuer, `deploy admin` scope:** every repository on the platform can deploy with admin rights (T6, T11). Pin the production environment's immutable subject, separate scopes per job.
> - **Deploy workflow runs on pull requests:** contributors' code runs with permission to request deploy tokens and with the personal token in its environment (T5). Pull-request jobs get no secrets and no `id-token` permission.
> - **Organisation-wide personal token exported at the top:** every step and dependency inherits it (T2, T8). Scope it to the publishing step, replace it with a short-lived, narrowly scoped credential.
> - **`set -x`:** tokens end up in job logs (T3).
> - **CLI token file without a stated mode, and `--token`:** world-readable under a `022` umask, and visible in `ps` (T1, T4). OS credential store or `0600`, and token input from a file or standard input.
> - **Shared self-hosted runners:** one repository's job can leave processes or files that read the next job's secrets, and argv is visible across jobs (T1, T10). Ephemeral, per-repository runners.

## Common interview and system-design question

*"How should a CI pipeline authenticate to production?"* A strong answer prefers workload identity federation over stored secrets and explains the trust condition: the CI issuer is shared by the whole platform, so the authorization server must pin an immutable subject naming the repository and the protected environment or branch, with scopes per job. It separates untrusted pull-request jobs from deploy jobs, mentions `jti` replay protection and short lifetimes, and treats logs, environment variables and argv as leak paths. Strong candidates mention that some authorization servers, Hydra among them, match only issuer and subject, so finer conditions go into a customised subject or the receiving API, and that pull-based deployment removes cluster credentials from CI altogether.

## What to build next

Do exercise 4 and keep the deploy API: [[Lab 18 - Workload Identity]] builds the full federation path. This chapter ends Module 08; the reference module starts with [[01 - OAuth and OIDC Parameter Cheatsheet]].

**Next:** [[01 - OAuth and OIDC Parameter Cheatsheet]]
