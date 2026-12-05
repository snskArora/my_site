#iam-ory #capstone

# Capstone requirements and inventory

> [!abstract] What you will learn
> - What the capstone has to deliver, written as a numbered requirement list you can test against later, and where each requirement comes from.
> - How to take an inventory of a real platform before designing identity for it: every app, its version, every hostname that reaches it, and how it logs people in today.
> - A read-only inventory script over the homelab's GitOps repository and its live hostnames, with its captured output, and how to read git and the live system against each other.
> - The gaps the inventory already exposes in the homelab: no HSTS anywhere, plain-HTTP logins on public hostnames, an Airflow session cookie without `Secure`, metrics and logs with no login, a public Grafana without the Cloudflare Access it was planned with, no NetworkPolicy and no Postgres backups.
> - Which gaps block Ory from going live and which can wait, presented as options for you to choose from.
> - The scope, user and login-method decisions that every later capstone chapter depends on, each with its trade-offs and the open item it closes.

## The problem

The capstone puts every user-facing tool and API in the homelab behind one Ory login. Before you can design that, you need two lists that most identity projects skip: what the finished system must do, and what exists today.

Skipping the first list produces a system nobody can test. "Single sign-on works" is not testable; "R7: signing out of the platform ends access to vmui on the next request" is. Skipping the second list produces a design for an imaginary platform. In this homelab, Grafana answers on two hostnames, one of them public; Airflow's login page is on the internet; vmui answers on a hostname that only speaks plain HTTP; and a comment in the gateway configuration says browsers are forced onto HTTPS by a header the site does not send. A design built from memory would miss every one of those.

This chapter produces both lists. The inventory is built only from things you can re-check: files tracked in the lab's GitOps repository and read-only requests to the live hostnames. Nothing in this chapter changes the homelab. Every choice is left to you, in the closing "Decisions for you" section.

> [!info] Where the facts come from
> Repository facts were read on 2026-11-29 from `~/github/lab` at commit `0322450`, tracked files only. The lab's own notes (`decision.md`, `pad.md`, `todo.md`) are gitignored working notes in the same folder; they are quoted where they record an intent the configuration does not show yet. The secrets file `passwords.json` was never opened. No `kubectl`, `helm` or `flux` command was run against the cluster, so the inventory describes what git declares and what the network answers, not what the cluster's API reports.

## What the capstone must deliver

The requirement list comes from three places: the capstone scope in the [[IAM and Ory/_landing|book plan]] (the scope the book was planned around), the book plan's ready-to-move-on goals for this module ("every user-facing tool and API in the homelab requires an Ory login, GitHub sign-in works"), and the open items earlier chapters raised about this homelab. Each requirement gets an ID so the test plan in [[12 - Capstone Test Plan]] can point at it.

### Functional requirements

| ID | Requirement | Source | Decided by |
|---|---|---|---|
| R1 | Every user-facing tool (Grafana, Airflow, vmui, the VictoriaLogs UI, Jellyfin, GoatCounter if deployed, your own tools) requires an Ory-backed login on every hostname that reaches it | Module goal in the book plan | Scope decision D1 below |
| R2 | Sign-in with GitHub works | Module goal, book plan | [[07 - Federating GitHub]] |
| R3 | Email and password login, email verification and password recovery are available, or are explicitly ruled out | Book plan | Decision D4 below |
| R4 | Multi-factor authentication (MFA) with TOTP (time-based one-time passwords from an authenticator app) and passkeys (WebAuthn credentials bound to the site) | Book plan | D4, then [[03 - Capstone Identity Schema and Data Model]] |
| R5 | Who may use the platform at all is decided in one place and enforced on every path, so a stranger with a GitHub account gets nothing | [[12 - Self-Hosted Platform SSO]] decision 1 | D3 below |
| R6 | Role-based and relationship-based permissions (RBAC and ReBAC) with Keto where a tool needs more than "is a platform user" | Book plan | [[03 - Capstone Identity Schema and Data Model]] |
| R7 | Session management and logout: you can see and end sessions, and you know exactly what "sign out" ends in each tool | Book plan | [[02 - Capstone Architecture Options and Trust Boundaries]], [[05 - Capstone Sequence Diagrams]] |
| R8 | API access with OAuth 2.0 and OpenID Connect (OIDC), including refresh token handling, for your own APIs, CLIs and CI | Book plan | [[04 - Capstone API Contracts]], [[10 - Securing Your Own Tools, APIs and CLIs]] |
| R9 | Tools without a login of their own are protected at the gateway and cannot be reached around it | Book plan, `todo.md` "Login wall for vmui" | [[08 - Login Wall for vmui and VictoriaLogs]] |
| R10 | Offboarding a person removes access everywhere within a known, written-down time | [[06 - Offboarding Done Completely]] | [[13 - Operating Identity in the Homelab]] |
| R11 | Audit logging: identity events (logins, failures, admin changes, session revocations) are recorded somewhere you can search | Book plan | [[11 - Observability for Identity]] options, decided in chapter 13 |
| R12 | Break-glass access: you can still reach the tools you need to repair the identity platform when it is down | [[12 - Self-Hosted Platform SSO]] decision 5 | Chapter 13 |

### Non-functional and security requirements

| ID | Requirement | Source |
|---|---|---|
| N1 | Open-source, self-hosted Ory v26.2.0 only; Ory Network and Enterprise License features are not used | Your decision recorded on 2026-11-28 for this book |
| N2 | Deployed with the existing stack: Flux, MicroK8s 1.35, Envoy Gateway v1.9.1, cert-manager, CloudNativePG; real hostnames under `sanskararora.in` | Book plan |
| N3 | Every login hostname is HTTPS-only, with an HTTP-to-HTTPS redirect and HTTP Strict Transport Security (HSTS) | [[08 - Open Redirects, Fixation, Hijacking and Replay]] (Kratos `return_to` open redirect over plain HTTP) |
| N4 | Kratos, Hydra and Keto admin APIs are reachable only from named callers, never through the gateway or the tunnel | [[10 - Admin APIs and Identity Management]], [[07 - Threat Model - Machine-to-Machine Services]] |
| N5 | Identity data (Kratos, Hydra, Keto databases and `secrets.system`) is backed up and a restore has been rehearsed once | Module goal, [[10 - Databases, Migrations and Backups]] |
| N6 | The platform passes its own threat model and test plan; one key rotation and one restore drill have been done | Module goal |
| N7 | Logs that can contain credentials (Kratos CSRF failures log session cookies) are filtered or access-controlled before Ory is deployed | [[06 - Reading Ory Logs and Errors]], [[06 - CSRF]] |
| N8 | Load, failure and recovery behaviour is written down for a two-node cluster in which "msi down = everything down" (lab `pad.md`) | Book plan |

> [!tip] Requirements are not designs
> None of these requirements names a mechanism. R9 says "protected at the gateway", not "Oathkeeper" or "Envoy OIDC"; that choice is in [[02 - Capstone Architecture Options and Trust Boundaries]]. Keeping mechanisms out of requirements is what lets the test plan check the outcome whichever option you choose.

## Who the users are

Identity design starts from the actors, not the apps ([[11 - Trust Boundaries and Threat Modeling Basics]]).

| Actor | Today | What they need from the platform | Open question |
|---|---|---|---|
| You, the owner and only administrator | A separate password per tool (Grafana `admin`, Airflow `admin`, Jellyfin's own users), stored in `passwords.json`; a `system:masters` kubeconfig ([[12 - Threat Model - Privileged and Admin Users]]) | One identity with a phishing-resistant second factor; admin rights in each tool; break-glass access | None |
| Other people (household, friends, guests) | Jellyfin's own users are the only per-person accounts in git | Possibly Jellyfin or a viewer role in Grafana | Do they exist, and which tools may they use? (D2) |
| Machines: CI in the `my_site` repository | Calls `hooks.sanskararora.in` with a Cloudflare Access service token plus the Flux Receiver's HMAC | Nothing new unless you move it | Does machine access move to Hydra? ([[04 - Capstone API Contracts]]) |
| Machines: scripts calling Airflow or Grafana APIs | No script calls them yet; the only recorded API use is a manual check of Airflow `POST /auth/token` with the admin login (lab `pad.md`) | Their own credentials, not a person's password | Chapter 10 |
| Mallory | Anyone on the internet for the public hostnames; anyone on the house network for the `*.lab` names | Nothing | |

## The inventory, captured

The inventory script reads only files that git tracks in the lab repository, so the gitignored secrets file cannot be read even by accident, and then sends `HEAD` and `GET` requests to the public hostnames and, from the house network, to the `*.lab` hostnames. It never runs `kubectl`, `helm` or `flux`: on this machine the default kube context is the real cluster, and an inventory has no business touching it.

`demos/10-capstone/01-inventory/inventory.sh` (bash, grep, awk, curl, dig; nothing to install):

```bash
#!/usr/bin/env bash
# Read-only inventory for "01 - Capstone Requirements and Inventory".
# Reads only files tracked by git in a checkout of the lab GitOps repo (so the gitignored passwords.json is never opened),
# then sends HEAD and GET requests to the public sites and, when LAN=1 (default), to the *.lab names.
# Usage: ./inventory.sh [path to the lab repo, default ~/github/lab]. Never runs kubectl, helm or flux.
set -u
cd "$(dirname "$0")"
REPO=${1:-$HOME/github/lab}
LAN=${LAN:-1}
git -C "$REPO" rev-parse --git-dir > /dev/null 2>&1 || { echo "not a git checkout: $REPO" >&2; exit 1; }
tracked() { git -C "$REPO" ls-files --error-unmatch "$1" > /dev/null 2>&1 && cat "$REPO/$1"; }
chart() { tracked "$1" | awk '/chart:/{c=1} c && /version:/{gsub(/"/,"",$2); print $2; exit}'; }
tag() { tracked "$1" | grep -m1 -E '^\s+tag: ' | sed -E 's/.*tag: "?([^"@ ]+).*/\1/'; }
routes() { tracked "$1" | awk '/hostnames:/{h=1; next} h && /^ *- /{gsub(/[-" ]/,""); printf "%s ", $0; next} {h=0}'; }
tunnel() { tracked infrastructure/iac/cloudflare/Pulumi.lab.yaml | awk -v s="$1" '/- hostname:/{h=$3} /service:/{if (index($2, s)) printf "%s ", h}'; }
count() { git -C "$REPO" ls-files -z | grep -zv '^clusters/homelab/flux-system/' | xargs -0 -I{} grep -l -E "$1" "$REPO/{}" 2>/dev/null | wc -l; }
```

The rest of the script prints five sections: platform versions, one row per application (version, the hostnames Envoy Gateway routes, the hostnames the Cloudflare tunnel routes, and the login configured in git), a count of identity-relevant controls in git, and the live answers of the public and LAN hostnames. Its `probe` function records the status code, whether a `Strict-Transport-Security` header came back, any redirect, and the flags of every `Set-Cookie`. The full script is in the demo folder.

Output (captured 2026-11-29 from the house network, lab repository at commit `0322450`; a second run five seconds later produced byte-identical output, because nothing in it is random):

```text
run on 2026-11-29 with curl 8.14.1, GNU bash, version 5.2.37(1)-release
== 1. Repository (read-only, tracked files only)
commit: 0322450 2026-11-29 Jellyfin on msi: USB media disk, Intel iGPU transco
Envoy Gateway    v1.9.1
cert-manager     v1.21.3
CloudNativePG    chart 0.29.2, operator 1.30.2
Postgres image   18.7-minimal-trixie, instances 2
Flux             v2.9.4
cloudflared      2026.11.1
apps listed in apps/homelab/kustomization.yaml: cloudflared postgres monitoring airflow exposed_sites media 

== 2. Applications: version, LAN route, tunnel route, login configured in git
APP          VERSION                    LAN HOSTNAMES (Envoy Gateway)                              TUNNEL HOSTNAMES           LOGIN IN GIT
Grafana      chart 14.6.1               grafana.lab.sanskararora.in                                grafana.sanskararora.in    local admin (1 existingSecret), allow_sign_up false, no auth.generic_oauth/jwt: 0
Airflow      3.2.2 chart 1.22.0         airflow.lab.sanskararora.in                                airflow.sanskararora.in    createUserJob user admin role Admin, auth_manager set: 0
vmui         v1.157.0 chart 0.52.0      metrics.lab.sanskararora.in metrics.sunny                                             none (no SecurityPolicy)
VictoriaLogs v1.54.0 chart 0.13.13      logs.lab.sanskararora.in                                                              none (only /select routed)
Jellyfin     12.4 chart 3.7.0           jellyfin.lab.sanskararora.in                                                          Jellyfin's own users
GoatCounter  2.7.0                      stats.lab.sanskararora.in                                                             own login; folder listed: 0
Main site    20261128205117-ce03033     -                                                          sanskararora.in www.sanskararora.in  public static site
Notes site   20261128205117-ce03033     -                                                          notes.sanskararora.in      public static site
Flux hooks   -                          -                                                          hooks.sanskararora.in      Cloudflare Access service token + HMAC

== 3. Identity-relevant controls found in git (outside Flux's own manifests)
SecurityPolicy (Envoy Gateway auth)            0 files
NetworkPolicy                                  0 files
CNPG ScheduledBackup / ObjectStore / backup:   0 files
Strict-Transport-Security header set           0 files (a comment mentions HSTS: 1 file)
Cloudflare Access applications                 hooks.sanskararora.in (service token only)
Ory components (kratos|hydra|keto|oathkeeper)  0 files

== 4. Public hostnames, live (read-only requests)
HEAD   https://sanskararora.in/                         200  HSTS=no  
HEAD   http://sanskararora.in/                          200  HSTS=no  
HEAD   https://notes.sanskararora.in/                   200  HSTS=no  
GET    https://grafana.sanskararora.in/login            200  HSTS=no  
GET    http://grafana.sanskararora.in/login             200  HSTS=no  
GET    https://airflow.sanskararora.in/auth/login/      200  HSTS=no  session(no-Secure,HttpOnly,persistent) 
GET    http://airflow.sanskararora.in/auth/login/       200  HSTS=no  session(no-Secure,HttpOnly,persistent) 
HEAD   https://hooks.sanskararora.in/hook/              401  HSTS=no  
Grafana /api/health without login: {"database":"ok","version":"13.3.2","commit":"bd754986872f554d30a147ebd605a7fe15881a28"}
Airflow /api/v2/version without login: {"version":"3.2.2","git_version":".dev0+...
Airflow /api/v2/dags without login: HTTP 401
DNS *.lab.sanskararora.in (public resolver view): 10.10.10.1

== 5. LAN hostnames, live (status of the first page only; no queries, no data read)
GET    https://grafana.lab.sanskararora.in/login        200  HSTS=no  
GET    https://airflow.lab.sanskararora.in/auth/login/  200  HSTS=no  session(no-Secure,HttpOnly,persistent) 
GET    https://metrics.lab.sanskararora.in/vmui/        200  HSTS=no  
GET    https://logs.lab.sanskararora.in/select/vmui/    200  HSTS=no  
GET    https://jellyfin.lab.sanskararora.in/web/        200  HSTS=no  
GET    http://grafana.lab.sanskararora.in/login         301  HSTS=no  -> https://grafana.lab.sanskararora.in/login
```

### Reading the output

- **Section 1, the platform.** These are the versions the capstone deploys onto: Envoy Gateway v1.9.1 (the gateway whose `SecurityPolicy` can do OIDC or external authorization), CloudNativePG operator 1.30.2 with a two-instance Postgres 18.7 cluster (where the Ory databases will live), Flux v2.9.4. GoatCounter is not in the app list: its folder exists but is not wired in (its README says so), which is why `stats.lab.sanskararora.in` has a route in git but nothing live behind the gateway.
- **Section 2, two entry paths.** Grafana and Airflow each have a LAN hostname routed by Envoy Gateway *and* a public hostname routed by the Cloudflare tunnel. The tunnel's routes point straight at the in-cluster Services (`http://grafana.monitoring.svc.cluster.local:80` in `Pulumi.lab.yaml`), so public requests never pass through Envoy. Anything you configure only on Envoy, such as a `SecurityPolicy`, does not protect the public hostname. [[02 - Capstone Architecture Options and Trust Boundaries]] starts from this fact.
- **Section 2, logins today.** Grafana has a local `admin` from a Secret and self-sign-up off; nothing in git configures generic OAuth, JWT or proxy authentication. Airflow creates one `Admin` user called `admin` and sets no auth manager, so it uses the chart's default (the lab's notes record that chart 1.22.0 defaults to the FAB auth manager). vmui and the VictoriaLogs UI have no login at all.
- **Section 3, missing controls.** No `SecurityPolicy`, no `NetworkPolicy` outside Flux's own manifests, no CloudNativePG backup configuration, and no place that sets `Strict-Transport-Security`. The only HSTS in the repository is a comment. Cloudflare Access protects exactly one hostname, the machine-only webhook.
- **Section 4, the public hostnames.** No response carried HSTS. `http://sanskararora.in/`, `http://grafana.sanskararora.in/login` and `http://airflow.sanskararora.in/auth/login/` all answered `200` over plain HTTP instead of redirecting. Airflow's session cookie has no `Secure` flag, is persistent (the captured `Expires` was 30 days ahead) and is set over plain HTTP too. Grafana's public login page is reachable by anyone, and its health endpoint reports the exact version without a login. Airflow's API refuses unauthenticated calls (`/api/v2/dags` → `401`) but reports its version. The public DNS answer for `*.lab.sanskararora.in` is the private address `10.10.10.1`: harmless for access, but it tells anyone the internal address plan.
- **Section 5, the LAN.** vmui and the VictoriaLogs UI answered `200` with their full UI and no login. On the LAN, `http://` redirects to `https://` for `*.lab` names (Envoy's redirect route), which is the behaviour the public hostnames lack.

## The inventory, app by app

The table combines the captured output with the configuration files it came from. "Integration options" lists what each tool is known to support, which is input for [[02 - Capstone Architecture Options and Trust Boundaries]], not a choice.

| App | Version | Hostnames | Login today | What a stranger who gets in can do | Integration options known for this tool |
|---|---|---|---|---|---|
| Grafana | 13.3.2 (chart 14.6.1) | `grafana.lab.sanskararora.in` (LAN, Envoy), `grafana.sanskararora.in` (public, tunnel) | Local `admin`, password in a Secret; `root_url` is the LAN hostname only | Read every metric and log through the VictoriaMetrics and VictoriaLogs datasources; as admin, add datasources | Generic OAuth/OIDC client, with PKCE and ID-token validation both off by default ([[12 - Self-Hosted Platform SSO]]); a trusted-header mode (`auth.proxy`); the lab's notes planned JWT trust in Cloudflare Access (`decision.md` R6), not configured |
| Airflow | 3.2.2 (chart 1.22.0) | `airflow.lab.sanskararora.in`, `airflow.sanskararora.in` (public) | One shared `admin` account; session cookie without `Secure` | Everything Airflow's `Admin` role allows in the UI, such as triggering and clearing DAG runs; the shared account makes actions unattributable ([[12 - Threat Model - Privileged and Admin Users]]) | Airflow 3 delegates login to an auth manager; which one supports OIDC on 3.2.2, and how it maps groups, is a per-version check ([[09 - Grafana and Airflow via OIDC]]) |
| vmui and the VictoriaMetrics API | v1.157.0 | `metrics.lab.sanskararora.in` (HTTPS), `metrics.sunny` (plain HTTP) | None | Query every metric; the lab's `decision.md` notes the VictoriaMetrics admin API is reachable too | No login of its own: forward-auth at a gateway only ([[08 - Login Wall for vmui and VictoriaLogs]]) |
| VictoriaLogs UI | v1.54.0 | `logs.lab.sanskararora.in` (only `/select` routed) | None | Read 14 days of every pod's logs, including anything Ory logs ([[11 - Observability for Identity]]) | Same as vmui |
| Jellyfin | 12.4 (chart 3.7.0) | `jellyfin.lab.sanskararora.in` (LAN only) | Jellyfin's own users; the lab's `media.md` says "Jellyfin's own users now, Ory later" | Watch and manage the media library | Not verified in this book; check whether your Jellyfin version can use OIDC, and through what, before choosing an option |
| GoatCounter | 2.7.0 (not deployed) | `stats.lab.sanskararora.in` declared; the README plans public `/count` on `stats.sanskararora.in` | Its own user login | Read site analytics | Not verified in this book |
| Main and notes sites | CI-built images | `sanskararora.in`, `www`, `notes.sanskararora.in` (public) | Public by design | Nothing secret; but they share the registrable domain with every tool | Not protected; relevant to cookie scope ([[03 - Cookies in Depth]]) |
| Flux webhook receiver | Flux v2.9.4 | `hooks.sanskararora.in`, path `^/hook/` (public) | Cloudflare Access service token, plus the Receiver's HMAC | Trigger a Flux reconcile | Machine-only; stays as it is unless you decide otherwise |
| Postgres `pg-lan` | 18.7 | `10.10.10.3` (`postgres.sunny`, `postgres.sanskararora.in` DNS-only) | Postgres roles; reachable from `192.168.0.0/24` and `10.10.0.0/16` | With a role's password: that role's data | Relevant when Kratos, Hydra and Keto get roles here ([[03 - Capstone Identity Schema and Data Model]]) |
| Your own tools and APIs | None in git yet | | | | [[10 - Securing Your Own Tools, APIs and CLIs]] |

## Gaps already found

Each gap below has evidence you can re-check. Some were found by earlier chapters' read-only checks and are confirmed by today's run. The "Blocks Ory going live?" column states the technical dependency; whether you fix the gap first is decision D5.

| ID | Gap | Evidence | Why it matters for identity | Blocks Ory going live? |
|---|---|---|---|---|
| G1 | No HSTS on any hostname, contrary to the comment in `envoy-gateway-setup.yaml` ("Browsers already force HTTPS here (HSTS includeSubDomains on sanskararora.in)") | Section 4: `HSTS=no` on every response | RFC 6797 exists so that a browser refuses plain HTTP to a host it has seen over HTTPS; without it, the first request of every visit can go over HTTP | Yes, together with G2: Kratos's `return_to` check accepts `https:evil.example` whenever an `https` root entry in `allowed_return_urls` covers the default return URL's host, and that value is an open redirect when the browser reached Kratos over plain HTTP ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) |
| G2 | Public hostnames serve `200` over plain HTTP instead of redirecting | Section 4: `http://sanskararora.in/`, `http://grafana.sanskararora.in/login`, `http://airflow.sanskararora.in/auth/login/` | RFC 6797 §7.2: a host receiving plain HTTP "SHOULD send an HTTP response message containing a status code indicating a permanent redirect". A login form served over HTTP can be read or altered on the path | Yes: Kratos sets `Secure` cookies outside `--dev`, so a login started over `http://` turns into a login loop ([[01 - Browser DevTools for Identity]]) |
| G3 | Airflow's `session` cookie has no `Secure` flag, lives 30 days, and is set over HTTP | Sections 4 and 5 | RFC 6265 §4.1.2.5: with `Secure`, "the user agent will include the cookie in an HTTP request only if the request is transmitted over a secure channel"; without it, any plain-HTTP request to the host carries the session | No, but it is the current session for an internet-facing admin login |
| G4 | Grafana is public through the tunnel with only its local admin login; Cloudflare Access was planned for it (`decision.md` items 13, E and R6) but only `hooks` has an Access application | Section 2 and 3; the Cloudflare README's "Known gaps": "Airflow and Grafana rely on their own logins" | A password-only admin login on the internet, with no rate limit in front | No; it is what the capstone replaces |
| G5 | Airflow's shared `admin` login page is public | Section 4 | Shared, phishable, unattributable ([[12 - Threat Model - Privileged and Admin Users]]) | No; replaced by the capstone |
| G6 | vmui, the VictoriaMetrics API and the VictoriaLogs UI have no login; vmui also answers on plain-HTTP `metrics.sunny` | Section 5; monitoring README "Known gaps" | Once Ory runs, VictoriaLogs holds Kratos logs, which include session cookies on CSRF failures and one-time codes whenever mail delivery fails ([[14 - Running and Debugging Kratos]], [[11 - Observability for Identity]]) | Yes for logs.lab: protect or filter it before Kratos logs land there (N7) |
| G7 | No NetworkPolicy for any app | Section 3 | Admin APIs (N4) and tools behind a forward-auth gateway can only be protected by network policy ([[12 - Self-Hosted Platform SSO]], section 5 of its run) | Yes for N4: the Kratos and Hydra admin ports need it from day one |
| G8 | No Postgres backups | Section 3; `todo.md` "Postgres backups, waiting on a bucket or the SSDs" | Losing the Kratos or Hydra database loses every identity, passkey, client and signing key ([[10 - Databases, Migrations and Backups]]) | Depends on D5 |
| G9 | Version disclosure without login: Grafana `/api/health`, Airflow `/api/v2/version` | Section 4 | Tells an attacker which advisories apply | No; low severity, and both are product defaults |
| G10 | No mail relay for Kratos (no SMTP configuration anywhere in the repository) | Section 3 found no Ory or SMTP configuration; noted in [[06 - Recovery and Verification]] | Email verification and recovery (R3) need a sender with SPF and DKIM | Only if you keep email flows (D4) |
| G11 | No alerting | `todo.md` "Alerting"; monitoring README | Credential-stuffing or admin-API abuse would start with a user report ([[12 - Incident Response for Identity]]) | No |
| G12 | Public DNS reveals the internal gateway address | Section 4: `10.10.10.1` from a public resolver | Information only; no access is granted by it | No |

> [!danger] Production-critical
> G1, G2 and G7 are not hygiene. With them open, a Kratos deployment in this homelab has a working open redirect, login forms over plain HTTP, and admin APIs that anything in the cluster can call. Earlier chapters verified each mechanism against Kratos and Hydra v26.2.0; the links in the table lead to the captured runs.

> [!question] Verify against current documentation
> Whether `sanskararora.in` is on a browser's built-in HSTS preload list was not checked (the lab's `pad.md` once recorded a preload header that today's responses do not carry). Preload status only helps browsers that ship the list, and only if the site keeps sending the header, so the fix in either case is to send HSTS and redirect HTTP at the edge that answers the public hostnames.

## How it looks in Ory

Each requirement maps to an Ory component or to glue you write. This mapping is fixed by what Ory v26.2.0 provides; which options you take inside it are the later chapters' decisions.

| Requirement | Ory piece | Where it was covered |
|---|---|---|
| R2, R3, R4 (GitHub, password, verification, recovery, TOTP, passkeys) | Kratos self-service methods `oidc`, `password`, `code`, `totp`, `webauthn`, `passkey`, `lookup_secret` | [[04 - Registration and Login]], [[06 - Recovery and Verification]], [[07 - Social Sign-In and Account Linking]], [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| R5 (who may sign in) | Kratos registration settings or a registration webhook; a group check at consent and at the gateway | [[09 - Hooks, Webhooks and Customization]], [[12 - Self-Hosted Platform SSO]] |
| R1, R9 (every tool, gateway protection) | Hydra as the OIDC provider for tools that speak OIDC; Kratos `whoami` behind a gateway for tools that do not; optionally Oathkeeper | [[09 - Hydra and Kratos Together]], [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] |
| R6 (RBAC, ReBAC) | Kratos `metadata_public` for coarse groups; Keto for relationships | [[06 - Keto Modeling Cookbook]] |
| R7, R10 (sessions, logout, offboarding) | Kratos session APIs, Hydra consent and login session revocation | [[05 - Sessions, Cookies and Tokens in Kratos]], [[08 - Logout in Hydra]] |
| R8 (APIs, refresh) | Hydra authorization code with PKCE, refresh rotation, client credentials, device flow, introspection | [[05 - Refresh Tokens and Rotation]], [[07 - Device Authorization Flow]], [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] |
| R11 (audit) | No audit log in open-source Kratos; identity events come from traces or logs you ship | [[07 - Audit Trails and Identity Events]] |
| B2B requirements (organizations, SAML, SCIM) | Not in open-source Kratos; Polis plus your own code, optional | [[14 - Extending to Multi-Tenant B2B]] |

> [!info] Standard versus implementation
> R2 to R8 name standards (OAuth 2.0, OIDC, WebAuthn, TOTP in RFC 6238). R5, R9 and R11 have no standard behind them: "who is a platform user", forward-auth and audit events are product features and your own glue, which is why they need the most testing.

## In the homelab

The inventory shows two separate ways into the cluster. Every architecture option in the next chapter must cover both.

```mermaid
flowchart LR
    subgraph Internet["Internet (untrusted)"]
        U1["Browser anywhere"]
    end
    subgraph House["House and lab networks (192.168.0.0/24, 10.10.0.0/16)"]
        U2["Browser at home"]
    end
    CF["Cloudflare edge: TLS, Access only for hooks"]
    subgraph Cluster["MicroK8s cluster"]
        CFD["cloudflared (tunnel)"]
        EG["Envoy Gateway 10.10.10.1: TLS for *.lab, http to https redirect"]
        GR["Grafana"]
        AF["Airflow API server"]
        VM["vmui, VictoriaLogs UI, Jellyfin"]
        PG["Postgres pg-lan 10.10.10.3"]
    end
    U1 --> CF
    CF --> CFD
    CFD -->|"plain HTTP to the Service, bypasses Envoy"| GR
    CFD -->|"plain HTTP to the Service, bypasses Envoy"| AF
    U2 --> EG
    EG --> GR
    EG --> AF
    EG --> VM
    U2 -.->|"Postgres protocol"| PG
```

Three consequences follow, and the next chapter turns each into options:

- **Protection on one path only protects that path.** A `SecurityPolicy` on Envoy's `grafana` route does nothing for `grafana.sanskararora.in`, and a Cloudflare Access application does nothing for `grafana.lab.sanskararora.in` (the lab's `decision.md` notes: "Cloudflare Access does not apply to DNS-only .lab names").
- **One Kratos has one public base URL.** If people sign in on both paths, either one auth hostname serves both or two deployments exist ([[08 - Session Loss After Deployment and Other Production Surprises]]).
- **The tunnel's last hop is plain HTTP inside the cluster.** That is normal for a tunnel, but it means headers such as `X-Forwarded-For` reach Kratos from cloudflared, not from Envoy, and the gateway rules that strip or reset client-IP headers ([[11 - Observability for Identity]]) must exist on both paths.

## Failure modes

| Symptom | Likely cause in an inventory like this |
|---|---|
| The design protects Grafana, but Grafana is still reachable without the new login | It answers on a second hostname through a second entry path (here: the tunnel) |
| A control "everyone knows is there" is missing | It exists only as a comment or an intent in a decision log (here: HSTS, Cloudflare Access for Grafana) |
| A tool breaks after SSO because its redirect URI does not match | The tool's configured base URL (Grafana's `root_url`) names one hostname while users arrive on another |
| An app thought to be deployed is not there | Its folder exists but is not listed in the kustomization (here: GoatCounter) |
| The inventory disagrees with what the cluster runs | Git describes intent; Flux may be suspended or failing. Confirm with Flux's status when you have a safe way to query it |
| Secrets leak into notes during an inventory | The inventory read files it did not need to; reading only tracked files prevents it |

## Debugging

- **Re-run the inventory after every change.** `LAN=0 ./inventory.sh` from outside the house network shows what the internet sees; the full run from inside shows both paths. A diff between two runs is your change log.
- **Compare git and live for one hostname.** `curl -sS -o /dev/null -D - https://<host>/` shows the live headers; `grep -rn <host> ~/github/lab` (tracked files) shows who routes it. A hostname in one list but not the other is a finding.
- **Check cookies from the server, not the browser.** Browsers hide `Secure` problems once HSTS or a cached redirect forces HTTPS. `curl -D -` over `http://` shows what a plain-HTTP client receives.
- **Never query the cluster with your default context to "just check".** The default context here is the real cluster. For cluster-side facts, use a read-only kubeconfig you created for that purpose, and pass it explicitly.

## When to use which source of truth

| Question | Most reliable source | Why |
|---|---|---|
| Which version should run? | Git (HelmRelease, image tag) | Flux applies git; it is the intent |
| Which version does run? | The live endpoint (`/api/health`) or the cluster's status | Rollouts fail; suspended releases drift |
| Which hostnames reach a tool? | Both: Envoy routes and the tunnel's routes in git, then live requests | Two entry paths, two configurations |
| Which login does a tool use? | Tool configuration in git, then the live login page | Defaults apply where git says nothing (Airflow's auth manager) |
| Which controls exist? | Git for declared controls, live responses for effective ones | A comment is not a control (HSTS) |
| What did you intend? | The lab's decision log | Intent that never reached configuration is a gap, not a fact |

## Decisions for you

Every decision below is yours. Each lists options with their trade-offs and names the open item from earlier chapters that it closes. Later chapters build on whichever option you choose; until then they show every option.

### D1. Which tools are in scope, and in what order

Closes: the scope of R1; the open item "Jellyfin's own users now, Ory later" (lab `media.md`).

| Option | What it means | Pros | Cons |
|---|---|---|---|
| A. Everything in R1 at once | Grafana, Airflow, vmui, VictoriaLogs UI, Jellyfin (and GoatCounter when deployed) move together | One cut-over; no period with mixed logins | Largest change; Jellyfin's OIDC support is unverified and could block the whole cut-over |
| B. Staged by exposure | Public tools first (Airflow, Grafana), then LAN tools without login (vmui, VictoriaLogs), then the rest | Removes the internet-facing password logins first (G4, G5) | The LAN tools stay open longer, including the logs that will hold Kratos logs (G6) |
| C. Staged by risk to Ory itself | VictoriaLogs and vmui first (they will hold Ory's logs and metrics), then the public tools | Protects the identity platform's own telemetry before it exists | Public password logins stay longest |
| D. Kubernetes API access in scope too | Add `kubectl` access through Ory-issued tokens to the list | One identity for everything | Outside the book's capstone scope; a mistake locks you out of the cluster you would use to fix it |

### D2. Who the users are

Closes: "DECIDE registration gating" (from [[06 - Recovery and Verification]] and [[09 - Hooks, Webhooks and Customization]]) at the requirement level; the mechanism comes in [[07 - Federating GitHub]].

| Option | Pros | Cons |
|---|---|---|
| A. Only you | Simplest policy: registration off, one pre-created identity | Any guest access later reopens the design |
| B. You plus a few named people (household, friends) with per-tool roles | Matches Jellyfin's existing per-person users | Needs groups or Keto relations, and an onboarding and offboarding path |
| C. Open to any GitHub user, with access granted by group | Smooth onboarding | Identities of strangers accumulate; every path must check the group (R5) |

### D3. Which hostnames stay public

Closes: "DECIDE: one auth hostname for LAN and tunnel paths, or separate deployments" (from [[08 - Session Loss After Deployment and Other Production Surprises]]) at the requirement level; the lab's open `decision.md` item E ("Open: login style") for public Grafana.

| Option | Pros | Cons |
|---|---|---|
| A. Keep today's public set (Grafana, Airflow) and add an auth hostname to it | Tools stay usable away from home | Ory's login pages are on the internet: rate limits, HSTS and edge hardening become mandatory (N3) |
| B. Make everything LAN-only except the static sites and hooks | The smallest attack surface; Ory never faces the internet | No access from outside without a VPN, which this homelab does not have in git today |
| C. Public only through Cloudflare Access in front of the Ory-protected tools | Two independent gates on the internet path | Two logins, or a trust link between Access and your tools to design; Cloudflare becomes part of your identity path |

### D4. Which login methods are required

Closes: "DECIDE: keep Kratos password method at all, or GitHub-only" ([[01 - Threat Model - Password Authentication]]); "Choose a homelab mail sender with SPF and DKIM, or disable email recovery/verification" ([[06 - Recovery and Verification]]); "DECIDE capstone GitHub sign-in ... a second credential for when GitHub is down" ([[09 - Threat Model - OIDC Federation]]).

| Option | Pros | Cons |
|---|---|---|
| A. GitHub only, plus a passkey on each identity as the second way in | No passwords to steal or stuff; no mail relay needed if recovery is admin-driven | GitHub outages or a lost GitHub account need the passkey or an admin recovery link |
| B. GitHub and email plus password, with TOTP or passkey as MFA | Meets requirement R3 literally | Needs a mail sender (G10), edge rate limits and the password hardening from [[01 - Threat Model - Password Authentication]] |
| C. Passkeys first (passwordless), GitHub as an alternative | Phishing-resistant by default | Passkey recovery and new-device enrollment need a flow you design and test |

### D5. Which gaps are fixed before Ory goes live

Closes: "Fix HTTP->HTTPS redirect and add HSTS ... required before Kratos goes live" (Modules 01 and 02); "DECIDE: set up CNPG ObjectStore + ScheduledBackup before or after Ory goes live" ([[10 - Databases, Migrations and Backups]]); "put logs.lab ... behind login, or filter ... BEFORE deploying Ory" ([[06 - Reading Ory Logs and Errors]]).

| Option | Pros | Cons |
|---|---|---|
| A. All blocking gaps first (G1, G2, G6 for logs, G7, G8) | Ory starts on a sound base; nothing to retrofit | The longest wait before the first login works |
| B. Only the technical blockers first (G1, G2, G6 for logs, G7); backups (G8) in parallel | Kratos works and is not trivially attackable; faster start | Identities, passkeys and signing keys exist for a while without a backup; a disk loss in that window means re-enrolling everything |
| C. Deploy Ory LAN-only first, fix public-path gaps before exposing it | Lets you learn on the real cluster early | The LAN path still needs G6, G7; two migrations of hostnames and redirect URIs |

### D6. Existing tool accounts

Closes: "DECIDE: import existing Grafana/Airflow users or recreate them" ([[10 - Admin APIs and Identity Management]]).

| Option | Pros | Cons |
|---|---|---|
| A. Recreate: first SSO login creates a new account in each tool | Clean; no shared `admin` carried over | Dashboards or ownership tied to the old account need moving; Jellyfin watch history is per user |
| B. Link: map each SSO identity to the existing tool account by email or username | Keeps history | Linking by email is the account-takeover pattern from [[05 - Identity Resolution]] unless you control the emails |
| C. Keep the old local admin as break-glass only, recreate everyone else | Recovery path without Ory (R12) | A second credential to store and audit per tool |

### D7. Whether the optional B2B chapter is built

Closes: the open items marked "Only if building capstone 14" ([[08 - Threat Model - Enterprise SAML Federation]], [[11 - Threat Model - Multi-Tenant SaaS]]).

| Option | Pros | Cons |
|---|---|---|
| A. Build it on the homelab | Practises organizations, Polis SAML and SCIM on real infrastructure | Polis account-takeover findings from Module 08 are unresolved upstream; more public surface |
| B. Build it locally only (labs, not the homelab) | Same learning, no exposure | No real-world operation of it |
| C. Skip it | Smaller platform | The book plan's B2B part stays paper-only |

### Summary list

- [ ] D1: tools in scope and order (A all at once, B by exposure, C by risk to Ory, D include the Kubernetes API).
- [ ] D2: users (A only you, B named people with roles, C any GitHub user gated by group).
- [ ] D3: public hostnames (A keep public set plus auth host, B LAN-only, C Cloudflare Access in front).
- [ ] D4: login methods (A GitHub plus passkey, B GitHub plus password with MFA, C passkeys first).
- [ ] D5: gaps fixed before go-live (A all, B blockers only with backups in parallel, C LAN-only first).
- [ ] D6: existing tool accounts (A recreate, B link, C keep local admin as break-glass only).
- [ ] D7: B2B chapter (A homelab, B local only, C skip).

## Key takeaways

- Write requirements as testable outcomes with IDs, and keep mechanisms out of them; the test plan checks outcomes whichever design you choose.
- Inventory from sources you can re-check: tracked files in git for intent, read-only requests for effect, and never the cluster through a default context you do not control.
- Every tool can have several hostnames and entry paths. In this homelab the Cloudflare tunnel reaches Grafana and Airflow without passing Envoy, so a gateway-only control protects only the LAN path.
- A comment or a decision log entry is not a control. HSTS and Cloudflare Access for Grafana exist only on paper today.
- Several gaps are technical blockers for Kratos, not hygiene: plain-HTTP logins and missing HSTS (open redirect), unprotected logs (credential leakage), and no NetworkPolicy (unauthenticated admin APIs).
- The decisions in this chapter (scope, users, public exposure, login methods, gap order, accounts, B2B) shape every later chapter, so they come first.

## Common misconceptions

- **"We already know what runs in the homelab."** The run found a second Grafana hostname on the internet, a planned-but-absent Cloudflare Access app and an HSTS header that only exists in a comment.
- **"LAN-only means safe."** Everyone on the house network can read every log and metric today, and Kratos's logs will land there.
- **"Putting a login on the gateway protects the tool."** Only on the paths through that gateway; the tunnel path skips it.
- **"Version endpoints are harmless."** They are low severity, but they tell an attacker which advisories to try first; know they exist and decide.
- **"Requirements are a formality for a homelab."** Without R7 and R10 written down, "logout" and "offboarding" mean whatever the last tool happened to do.

## Self-check questions

1. Why does the inventory script read only files tracked by git, and what would go wrong if it read the whole folder?
2. Grafana has two hostnames. Which path does each use, and what does that mean for a `SecurityPolicy` on Envoy?
3. Which three gaps block Kratos from going live in this homelab, and which earlier finding makes each one a blocker?
4. What exactly is wrong with Airflow's session cookie, and what does RFC 6265 say the missing attribute does?
5. Why is "R9: tools without a login are protected at the gateway" written without naming Oathkeeper or Envoy?
6. Which source would you trust for "which Grafana version is running", and which for "which version should be running"?

> [!success]- Answers
> 1. The secrets file `passwords.json` is gitignored, so restricting reads to `git ls-files` makes it impossible to open by accident. Reading the whole folder would also pull in working notes, virtual environments and anything else that happens to be there, and the inventory would describe the working copy instead of what Flux applies.
> 2. `grafana.lab.sanskararora.in` goes through Envoy Gateway on the LAN; `grafana.sanskararora.in` goes through the Cloudflare tunnel straight to the Grafana Service. A `SecurityPolicy` on Envoy's route protects only the first.
> 3. Missing HSTS and plain-HTTP answers on public hostnames (G1, G2): Kratos's `return_to` check can accept `https:evil.example` (when an `https` root entry covers the default return URL's host), which becomes an open redirect over plain HTTP, and Kratos's `Secure` cookies make HTTP logins fail. Unprotected VictoriaLogs (G6): Kratos logs session cookies on CSRF failures. No NetworkPolicy (G7): Kratos's and Hydra's admin APIs are unauthenticated.
> 4. It has no `Secure` attribute, is persistent for 30 days and is set over plain HTTP. RFC 6265 §4.1.2.5: with `Secure`, the browser includes the cookie "only if the request is transmitted over a secure channel"; without it, a plain-HTTP request carries the session.
> 5. Requirements state outcomes; the mechanism is a design choice made in the next chapter. Writing the outcome lets the same test verify any option.
> 6. "Running": the live endpoint (`/api/health` reported 13.3.2) or the cluster's status. "Should be running": git (the HelmRelease's chart and image digest), because Flux applies git.

## Exercises

1. Run `LAN=0 ./inventory.sh` from a phone hotspot and compare section 4 with the captured output. Does anything differ when you are outside the house network?
2. Add a row to the inventory script for any tool you deploy next, including its tunnel and Envoy hostnames, and make the script flag a tool whose `root_url` (or equivalent base URL) is not one of its routed hostnames.
3. For each requirement R1 to R12, write one sentence describing the test that proves it, without naming a product. Keep the list for [[12 - Capstone Test Plan]].
4. Draw the two entry paths for Airflow, marking where TLS ends on each and which component could add HSTS on each.

## What changed in your mental model?

Before: an identity project starts by choosing an identity provider and wiring apps to it. After: it starts with two lists. The requirement list says what "done" means in testable terms. The inventory says what exists, on every path, with evidence; in this homelab it showed that tools have more than one way in, that some controls exist only as comments, and that several "hygiene" items are hard prerequisites for Kratos. Only with both lists do architecture options mean anything.

## Can you explain this to a teammate?

A teammate says: "Let's just add an Envoy OIDC policy to every route and be done." Using the two-entry-path diagram and gaps G1, G2 and G7, explain in two minutes why that leaves the public Grafana and Airflow logins untouched and why Kratos cannot go live before three gaps are closed.

## Red-team this design

> The inventory for a homelab identity project is a spreadsheet written from memory: Grafana and Airflow "use their own logins", vmui is "LAN-only so fine", HTTPS is "forced by HSTS on the apex". The plan is to deploy Kratos and Hydra next week, put an Envoy `SecurityPolicy` with OIDC on every HTTPRoute, keep Kratos logs in VictoriaLogs for debugging, and add backups "once it works".

What can go wrong?

> [!success]- Discussion
> - **Inventory from memory:** it misses the tunnel hostnames, so the public Grafana and Airflow logins stay as they are after the project "finishes".
> - **"Forced by HSTS":** no response carries HSTS today; plain-HTTP logins are live the day Kratos launches, and so is Kratos's `return_to` open redirect over HTTP if the allow-list ever gains a root entry for the default return host.
> - **`SecurityPolicy` only on HTTPRoutes:** protects the Envoy path only; and a gateway OIDC client is a second session system to account for in logout ([[02 - Capstone Architecture Options and Trust Boundaries]]).
> - **Kratos logs into an unprotected VictoriaLogs:** anyone on the LAN can read session cookies from CSRF-failure log lines and one-time codes during mail outages.
> - **No NetworkPolicy:** the Kratos and Hydra admin APIs are reachable from every pod; that is identity export and token minting for anyone in the cluster.
> - **Backups later:** a disk failure loses every identity, passkey, client registration and signing key, and Hydra's `secrets.system` with them.
> - **Better plan:** inventory from git and live checks on both paths; fix redirects and HSTS, protect or filter logs, and add NetworkPolicy first; decide backups explicitly; then design per tool.

## Common interview and system-design question

*"You're asked to add SSO to an existing set of self-hosted tools. What do you do in the first week?"* A strong answer starts with discovery, not product choice: list every tool, its version, every hostname and network path that reaches it, and how it authenticates today, using sources that can be re-checked (configuration in version control, live requests) rather than memory. It writes testable requirements with IDs, covering login methods, who may sign in, logout, offboarding, audit and break-glass. It records gaps with evidence and separates hard prerequisites (HTTPS and HSTS, admin API isolation, log hygiene, backups) from improvements. Strong candidates notice multiple entry paths (a tunnel bypassing the gateway), treat decision logs as intent rather than fact, and leave design choices to the owner with options and trade-offs.

## What to build next

Do exercise 3 now; the test sentences become the skeleton of [[12 - Capstone Test Plan]]. Then make the decisions D1 to D7, or at least D1, D3 and D5, because [[02 - Capstone Architecture Options and Trust Boundaries]] compares architectures against the scope, exposure and prerequisites you choose.

**Next:** [[02 - Capstone Architecture Options and Trust Boundaries]]
