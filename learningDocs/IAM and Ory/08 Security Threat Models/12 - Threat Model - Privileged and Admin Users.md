#iam-ory #threat-models #kratos

# Threat model: privileged and admin users

> [!abstract] What you will learn
> - The three kinds of privilege an identity platform has to protect: administrators inside applications, operators of the identity stack itself, and administrators of the infrastructure underneath it.
> - Assets, actors, trust boundaries, attack vectors, impact, controls, detection signals and residual risks for privileged users, in the eight-part format of Module 08.
> - Why a role stored where the user can edit it is a self-service privilege escalation, demonstrated against Ory Kratos v26.2.0.
> - Why network reachability of the Kratos and Hydra admin APIs is itself an administrator credential: a captured run in which an unauthenticated caller takes over an admin account and obtains an ID token for him.
> - Why Kratos's `highest_available` MFA (multi-factor authentication) rule does not make MFA mandatory for administrators, and what the application must check instead.
> - What the open-source Ory logs record about admin actions, and what they leave out.
> - How these threats apply to the homelab: a shared internet-facing Airflow `admin` account and a `system:masters` kubeconfig.

## The system in scope

"Privileged user" covers three different populations, and a design that protects one often forgets the others:

1. **Application administrators.** Ravi has `role: admin` in the product. He can see other users' data, change their settings, suspend accounts or grant roles. His privilege lives in the identity record (Kratos traits or metadata), in a permission system ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]], Keto), or in the application's own database.
2. **Identity-stack operators.** Whoever can call the Kratos admin API, the Hydra admin API, or read the Kratos and Hydra databases and secrets. They need no role at all: in open-source Ory v26.2.0 both admin APIs accept unauthenticated requests ([[01 - What Kratos Is]], [[01 - What Hydra Is]]), so reaching the port is the privilege.
3. **Infrastructure administrators.** Whoever holds a Kubernetes credential that can read Secrets or exec into pods, write to the Git repository that GitOps deploys from, or log into the hosts. They can become the second population whenever they want.

The model below uses `app.example.com` (an application with an admin panel), `auth.example.com` (Kratos public API and the login UI), Hydra issuing OpenID Connect tokens to relying parties such as Grafana, and a Kubernetes cluster hosting all of it. Asha is an ordinary user, Ravi an administrator, Mallory the attacker.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Ravi's admin account in the application (his identity record, credentials and sessions) | One login that acts on every user |
| A2 | The role assignment itself: where "Ravi is an admin" is written | Whoever can write it can make anyone an admin |
| A3 | The Kratos admin API (`/admin/identities`, `/admin/sessions`, `/admin/recovery/*`) | Creates identities, changes passwords, deletes second factors, issues recovery codes, exports password hashes and decrypted social-login tokens |
| A4 | The Hydra admin API (`/admin/oauth2/auth/requests/*`, `/admin/clients`, `/admin/keys`) | Accepts a login for any subject; whatever it is told becomes a signed ID token for every relying party |
| A5 | Databases and secrets: Kratos and Hydra databases, `secrets.cookie`, `secrets.cipher`, `secrets.system`, signing keys | Offline equivalent of A3 and A4, plus the ability to forge cookies or decrypt stored tokens |
| A6 | Infrastructure credentials: kubeconfigs, the GitOps repository, CI (continuous integration) deploy credentials, host SSH keys | Each one leads to A3 to A5 |
| A7 | Audit logs of privileged actions | Without them nobody can tell what an admin, or someone posing as one, did |
| A8 | Break-glass credentials | Deliberately powerful accounts kept for emergencies |

## 2. Actors

| Actor | Position | Capability |
|---|---|---|
| Ravi, a legitimate administrator | Trusted inside the application, often also an operator | Full admin rights; can make mistakes, reuse a password, approve a phishing prompt |
| Asha, an ordinary user | Authenticated, outside every admin role | Can call every self-service endpoint with her own session, including the settings flow |
| Mallory, external attacker | Internet | Phishing pages that relay logins, password lists, help-desk social engineering |
| Mallory with a foothold | A compromised pod in the cluster, a device on the operator's network, or a stolen laptop | Can reach internal ports that are not reachable from the internet |
| A malicious or careless insider | Any staff member with some privilege | Uses legitimate access for illegitimate ends, or leaves access behind when changing roles |
| Support staff | Can trigger account recovery or MFA resets for users | A social-engineering target with real power over accounts |
| Leaver | A former administrator whose access was never fully removed | Still holds sessions, tokens, kubeconfigs or a shared password |

## 3. Trust boundaries

```mermaid
flowchart LR
    subgraph Internet["Internet zone"]
        R["Ravi's browser"]
        A["Asha's browser"]
        M["Mallory"]
    end
    subgraph Edge["Edge zone"]
        GW["Gateway / ingress"]
    end
    subgraph Apps["Application zone"]
        APP["app.example.com admin panel"]
        RP["Relying parties (Grafana, ...)"]
    end
    subgraph Identity["Identity zone"]
        KP["Kratos public API"]
        KA["Kratos admin API"]
        HP["Hydra public API"]
        HA["Hydra admin API"]
        DB[("Kratos and Hydra databases, secrets")]
    end
    subgraph Ops["Operator zone"]
        OP["Operator laptop: kubeconfig, Git, SSH"]
        K8S["Kubernetes API"]
    end
    R -->|"1 login, admin actions"| GW
    A -->|"2 self-service settings"| GW
    GW -->|"3"| APP
    GW -->|"4"| KP
    APP -->|"5 admin calls on behalf of Ravi"| KA
    APP -->|"6 login and consent accept"| HA
    HP -->|"7 ID tokens"| RP
    OP -->|"8 kubectl, port-forward"| K8S
    K8S -->|"9 exec, secrets, port-forward"| KA
    K8S -->|"10"| DB
    M -.->|"11 any path to an admin port"| KA
    M -.->|"12"| HA
```

| Boundary | Between | Crossed by flows |
|---|---|---|
| B1 | Internet and edge | 1, 2 |
| B2 | Edge and application or identity zone | 3, 4 |
| B3 | Application zone and identity admin APIs | 5, 6 |
| B4 | Operator zone and the cluster | 8, 9, 10 |
| B5 | Anything else and the identity admin APIs (the boundary that must not have a path through it) | 11, 12 |
| B6 | Hydra and every relying party that trusts its ID tokens | 7 |

The important observation is B3 and B5. Kratos and Hydra put the admin APIs on separate listeners but do not authenticate callers on them. The boundary exists only if the network makes it exist.

## 4. Attack vectors

| ID | Boundary, STRIDE (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege) | Attack vector |
|---|---|---|
| T1 | B1, B2; E | **Self-service promotion.** The role is stored in a Kratos trait. Asha registers with `role: admin`, or changes it later through the settings flow, which lets the owner edit any trait that is not a credential identifier or verifiable address |
| T2 | B1; S | **Phishing the admin.** A relay page captures Ravi's password and one-time code (OTP) in real time, or an MFA push is approved out of fatigue. Passwords, OTPs and push approvals are all phishable |
| T3 | B1; S | **No MFA at all for the admin.** Kratos's default `required_aal: highest_available` only demands a second factor from identities that have one, so an admin who never enrolled logs in with a password |
| T4 | B1, B2; S | **Admin session theft.** XSS (cross-site scripting) in the admin panel, a session cookie in a log line, a stolen laptop: the long-lived admin session is used from elsewhere |
| T5 | B5; S, E, T, I | **Reaching the Kratos admin API.** Through a misrouted ingress, a `LoadBalancer` Service, another pod, or `kubectl port-forward` with a stolen kubeconfig. Then: set Ravi's password, delete his second factor, issue a recovery code, export hashes |
| T6 | B5, B6; S, E | **Reaching the Hydra admin API.** Start an authorization request, accept the login challenge with `subject` set to Ravi, accept consent, and receive an ID token for Ravi at any relying party |
| T7 | B4; E, I | **Infrastructure credential theft.** A kubeconfig in `system:masters`, a CI token with cluster-admin, write access to the GitOps repository: each one reads Secrets or deploys a sidecar into the identity zone |
| T8 | B3; E | **Confused deputy in the admin panel.** The admin panel calls the Kratos admin API with its own unlimited reach and checks Ravi's role in only some handlers; or it trusts a role claim from the browser |
| T9 | B1; S | **Recovery and help-desk takeover.** Mallory takes over Ravi's email and runs account recovery, or convinces support to reset his MFA |
| T10 | all; R | **Unattributable admin actions.** Shared admin accounts, admin APIs without caller identity, logs that record the request but not who asked |
| T11 | all; E | **Standing and stale privilege.** Admin rights that are permanent, never reviewed, and survive role changes and departures |

## 5. Impact

| Vector | If it succeeds |
|---|---|
| T1 | Any user is an admin. Every authorization decision that reads the role is wrong |
| T2, T3, T4, T9 | Mallory is Ravi in the application for as long as the session lasts, and can create persistence: a new admin account, a new second factor, an API key |
| T5 | Every account in Kratos is Mallory's: she can set any password, remove any second factor and log in as anyone. Exported hashes enable offline cracking; decrypted social-login tokens give access at the social provider |
| T6 | Mallory is any subject at every OpenID Connect relying party, with no trace in Kratos at all |
| T7 | All of the above, plus the signing keys and cookie secrets, so she can forge sessions and tokens offline |
| T8 | An ordinary user drives admin operations through the panel |
| T10, T11 | Incidents cannot be scoped, leavers keep access, and an attacker who becomes an admin blends in |

## 6. Controls

| Vector | Control | Enforced where |
|---|---|---|
| T1 | Never store roles in traits. Use `metadata_public` (readable, not writable by the user) or `metadata_admin`, or a permission system such as Keto. Ory's documentation: metadata "can't be updated or modified by the identity owner. The only way to update the metadata is through the `/admin/identities` APIs" ([Identity metadata and traits](https://www.ory.com/docs/kratos/manage-identities/managing-users-identities-metadata), read 2026-11-29; see [[02 - Identity Schemas and Traits]]) | Identity zone, by schema design |
| T2 | Phishing-resistant authentication for every admin: passkeys or security keys (WebAuthn). NIST SP 800-63B-4 §3.2.5 says authenticators that rely on manual entry, such as OTP and out-of-band codes, "SHALL NOT be considered phishing-resistant"; §2.2.2 requires AAL2 verifiers to offer a phishing-resistant option ([NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)) | Kratos (`webauthn` or `passkey` method) plus the application's check of the session's methods |
| T3 | The application, not Kratos, requires MFA for admin actions: for any admin request, check `authenticator_assurance_level == aal2` and that `authentication_methods` contains `webauthn` or `passkey`; refuse to grant the admin role to an identity without such a credential. OWASP: "Require MFA for administrative or other high privileged users" ([MFA Cheat Sheet, Quick Recommendations](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html#quick-recommendations)) | Application zone |
| T4 | Separate, short admin sessions; recent authentication for each sensitive action (`max_age` at Hydra, `privileged_session_max_age` in Kratos settings, see [[05 - Session Lifetimes, Reauthentication and Step-Up]]); strict CSP (Content Security Policy) on the admin panel; revoke all sessions on password change, which the admin API does not do by itself (see the verification below) | Application and identity zone |
| T5, T6 | Admin listeners never routed or exposed: ClusterIP only, a NetworkPolicy admitting only the pods that need them, no HTTPRoute, access for humans through `kubectl port-forward` only. Where the admin panel must call them, put an authenticating proxy in front (mutual TLS or a token check in Oathkeeper, Envoy or your own middleware) so the admin API boundary has a credential | Network (identity zone ingress) |
| T7 | Kubernetes least privilege. The Kubernetes RBAC good practices: "Avoid adding users to the `system:masters` group. Any user who is a member of this group bypasses all RBAC rights checks and will always have unrestricted superuser access, which cannot be revoked by removing RoleBindings or ClusterRoleBindings" ([RBAC good practices](https://kubernetes.io/docs/concepts/security/rbac-good-practices/#least-privilege), read 2026-11-29). Short-lived, individually issued credentials; branch protection and review on the GitOps repository | Operator zone and cluster |
| T8 | The admin panel checks the role server-side on every handler, from Kratos metadata or Keto, never from a request parameter. OWASP's Authorization Cheat Sheet: "Validate the Permissions on Every Request" and "Deny by Default" ([Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html#validate-the-permissions-on-every-request)) | Application zone |
| T9 | Admin accounts excluded from self-service recovery by email alone, or recovery followed by a mandatory second factor; MFA resets for admins require a second person and an out-of-band identity check ([[06 - Recovery and Verification]]) | Process plus identity zone |
| T10 | Named accounts only; the admin panel writes an audit record with the acting admin, target identity, action and result before calling the admin API. OWASP's Logging Cheat Sheet lists "User administration actions such as addition or deletion of users, changes to privileges" and "Use of default or shared accounts or a "break-glass" account" among events to log ([Logging Cheat Sheet, Which events to log](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#which-events-to-log)); see [[07 - Audit Trails and Identity Events]] | Application zone, log pipeline |
| T11 | Just-in-time elevation (a normal account plus a time-limited admin grant), periodic access review, and leaver processing that removes roles, revokes sessions and rotates any shared secret ([[06 - Offboarding Done Completely]]) | Process plus Keto or metadata |

Least privilege is the principle behind most rows. OWASP defines it as "assigning users only the minimum privileges necessary to complete their job" and notes that it "must be applied both horizontally and vertically" ([Authorization Cheat Sheet, Enforce Least Privileges](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html#enforce-least-privileges)).

## 7. Detection signals

| Signal | Source | Catches |
|---|---|---|
| Any change to a role field, from any path | A scheduled diff of identities with admin roles (`GET /admin/identities`, compare with the expected list) | T1, T5, T11 |
| Admin API requests from an address that is not the admin panel's pod or an operator's port-forward | Kratos and Hydra request logs (`http_request.remote`), NetworkPolicy logs if the network plugin records them | T5, T6 |
| `PUT`/`PATCH`/`DELETE` on `/admin/identities/...` or `DELETE .../credentials/totp` without a matching audit record from the admin panel | Correlate Kratos request logs with the application's audit log | T5, T8 |
| Login accepts at Hydra without a matching Kratos login | Hydra request logs vs Kratos session issuance | T6 |
| Admin login from a new device or network, admin session used from two networks | Kratos session devices (`/sessions/whoami` returns devices), gateway logs | T2, T4 |
| MFA reset or recovery for an admin identity | Kratos recovery events, support tickets | T9 |
| An identity holding the admin role with no `webauthn` or `passkey` credential, or an admin session at `aal1` | A scheduled check of admin identities (`GET /admin/identities/{id}` lists each credential type with its configuration emptied, `WithDeclassifiedCredentials` in `identity/identity.go`); the application's log of the session's `authenticator_assurance_level` on admin requests | T3 |
| Use of a break-glass account | Alert on every single use | A8 |
| Admin actions in the application's audit log without a named acting admin, or performed from a shared account | Review of the admin panel's audit log; the correlation with Kratos request logs above | T10 |
| Kubernetes audit log: `secrets` reads in the identity namespace, `pods/exec`, `pods/portforward` to Kratos or Hydra | API server audit log, if enabled | T7 |

What the open-source Ory components actually log matters here, and the verification below checks it.

## 8. Residual risks

- **Whoever controls the cluster controls identity.** No control inside Kratos or Hydra can stop someone with `system:masters` or write access to the GitOps repository. Accept it, keep that population tiny, and log it.
- **Admin APIs have no caller identity.** Even with network restrictions, every request that reaches the admin port is anonymous to Ory. Attribution depends on the admin panel's own audit trail and on correlating source addresses.
- **Phishing-resistant MFA does not stop a compromised admin device.** Malware on Ravi's laptop can act through his live session. Short admin sessions and step-up per action limit the window, not the possibility.
- **Insiders.** A legitimate admin abusing legitimate access is detected, if at all, by review and anomaly detection, not prevented.
- **Break-glass accounts.** They exist to bypass controls; the residual risk is the trust in whoever holds the sealed credential.

## Verifying it: privilege in open-source Kratos and Hydra

The script in `demos/08-threat-models/12-admin-users/` runs Kratos v26.2.0 (public `127.0.0.1:22400`, admin `22401`) with an identity schema that has a `role` trait, and Hydra v26.2.0 (public `22402`, admin `22403`). It checks the claims behind T1, T3, T5, T6 and the detection section.

The `traits` part of the identity schema (the deliberately wrong design, a role in traits):

```json
"traits": {
  "type": "object",
  "properties": {
    "email": {
      "type": "string",
      "format": "email",
      "ory.sh/kratos": { "credentials": { "password": { "identifier": true } } }
    },
    "role": { "type": "string", "enum": ["user", "admin"] }
  },
  "required": ["email"],
  "additionalProperties": false
}
```

The key steps of `run.sh`, simplified (output formatting, `Content-Type` headers and some query parameters left out; the full script, `kratos.yml` and `hydra.yml` are in the demo folder):

```bash
# 2. Asha promotes herself through the settings flow, with her own session token
SF=$(curl -s -H "X-Session-Token: $AST" "$KP/self-service/settings/api" | j 'd["id"]')
curl -s -H "X-Session-Token: $AST" -H 'Content-Type: application/json' "$KP/self-service/settings?flow=$SF" \
  -d '{"method":"profile","traits":{"email":"asha@example.com","role":"admin"},"metadata_public":{"role":"admin"}}'

# 5. Mallory, with no credentials, sets Ravi's password through the Kratos admin API and logs in
curl -s -X PUT $KA/admin/identities/$RID -H 'Content-Type: application/json' \
  -d '{"schema_id":"staff","state":"active","traits":{"email":"ravi@example.com","role":"user"},
       "metadata_public":{"role":"admin"},"credentials":{"password":{"config":{"password":"mallory-owns-this-now-7"}}}}'
login ravi@example.com mallory-owns-this-now-7

# 6. Mallory starts an authorization request at Hydra and accepts the login herself
LOC=$(curl -s -c "$TMP/jar" -o /dev/null -w '%{redirect_url}' "$HP/oauth2/auth?client_id=grafana&response_type=code&scope=openid&...")
curl -s -X PUT "$HA/admin/oauth2/auth/requests/login/accept?login_challenge=$LC" -d '{"subject":"ravi@example.com"}'
# ... follows the redirect, accepts consent the same way, redeems the code at /oauth2/token
```

Output (Ory Kratos and Hydra v26.2.0 built from the release tag with SQLite support, curl 8.14.1, Python 3.13, captured 2026-11-29; two consecutive runs were identical apart from the bcrypt salt, session tokens, identity IDs and client ports, which are random):

```text
== 1. Registration: Asha signs up and quietly asks for role=admin
identity created, traits.role = admin

== 2. Asha registers again as a user, then promotes herself through the settings flow
before: traits.role = user
settings flow state: success
after:  traits.role = admin, metadata_public = None

== 3. The right place for a role: metadata_public, writable only through the admin API
admin PATCH: traits.role = user, metadata_public = {'role': 'user'}
after Asha sends metadata_public in settings: metadata_public = {'role': 'user'}
whoami shows Asha her metadata_public: {'role': 'user'} | metadata_admin key present: False

== 4. Ravi, the administrator, registers
ravi metadata_public = {'role': 'admin'}

== 5. Mallory reaches the Kratos admin port (no credentials of any kind)
GET /admin/identities -> 200
ravi password hash: $2a$12$PThNxw1yrNtEZ...
PUT /admin/identities/{ravi} with a new password -> 200
Mallory logs in as Ravi: session ory_st_zPvBM... aal aal1 metadata_public {'role': 'admin'}
Ravi's own old session still works: whoami -> 200
Ravi tries his real password: 4000006

== 6. Mallory reaches the Hydra admin port and becomes Ravi at every OpenID Connect client
authorize -> login UI: http://127.0.0.1:22409/login?login_challenge=...
PUT /admin/oauth2/auth/requests/login/accept {subject: ravi@example.com} -> redirect_to issued
PUT /admin/oauth2/auth/requests/consent/accept -> redirect_to issued
browser lands on http://127.0.0.1:22409/cb with a code
ID token claims: {'aud': ['grafana'], 'iss': 'http://127.0.0.1:22402/', 'sub': 'ravi@example.com'}

== 7. What the logs recorded about the admin calls
kratos DELETE /admin/identities/90b6e9a6-1ce6-46a3-83cf-71 status=204 remote=127.0.0.1:60244 query=''
kratos PATCH  /admin/identities/411f45da-95f3-4a19-a283-74 status=200 remote=127.0.0.1:60276 query=''
kratos PATCH  /admin/identities/0dbc6e3d-5d12-443f-a3d9-bc status=200 remote=127.0.0.1:60282 query=''
kratos GET    /admin/identities/0dbc6e3d-5d12-443f-a3d9-bc status=200 remote=127.0.0.1:60294 query='Value is sensitive and has b...'
kratos PUT    /admin/identities/0dbc6e3d-5d12-443f-a3d9-bc status=200 remote=127.0.0.1:60308 query=''
hydra  POST   /admin/clients                               status=201 remote=127.0.0.1:58752 query=''
hydra  PUT    /admin/oauth2/auth/requests/login/accept     status=200 remote=127.0.0.1:58764 query='Value is sensitive and has b...'
hydra  PUT    /admin/oauth2/auth/requests/consent/accept   status=200 remote=127.0.0.1:58768 query='Value is sensitive and has b...'
Kratos log lines about identities, sessions and logins (not request logs):
  3x A new identity has registered using self-service registration.
  1x Identity authenticated successfully and was issued an Ory Kratos Session Token.
  1x Encountered self-service login error.
```

### Reading the output

- **Steps 1 and 2 confirm T1.** The schema allowed `role: admin` at registration, and the settings flow changed `role` from `user` to `admin` with nothing but Asha's own session. That is the documented behaviour of traits, not a bug. In the source, the profile strategy (`continueFlow` in `selfservice/strategy/profile/strategy.go`) asks for a recent login only when a *protected* field changes, and `requiresPrivilegedAccess` in `identity/manager.go` counts only credentials (identifiers) and verifiable addresses as protected. An ordinary trait is never protected.
- **Step 3 shows the fix.** The admin API wrote `metadata_public`; Asha's attempt to set it through settings was ignored (the field is not part of the settings payload); `whoami` showed her `metadata_public` but not `metadata_admin`.
- **Step 5 confirms T5.** With no credential of any kind, the admin API listed identities, returned Ravi's bcrypt hash, and replaced his password. Mallory logged in as Ravi and got an `aal1` session carrying `role: admin`. Two details matter for incident response: Ravi's existing session kept working after the password change (the admin API does not revoke sessions on a password change), and Ravi's real password now failed with `4000006` (invalid credentials), which is often the first thing a victim notices. The same API can also delete his second factor: `DELETE /admin/identities/{id}/credentials/{type}` removes `totp` and `lookup_secret` credentials unconditionally, removes every second-factor `webauthn` key (keeping only passwordless ones), and removes `password`, `oidc` or `saml` as long as another first factor remains; other types, passkeys among them, are refused as "cannot be deleted" in this version (`deleteIdentityCredentials` in `identity/handler.go`).
- **Step 6 confirms T6.** Hydra issued a signed ID token with `sub: ravi@example.com` to the `grafana` client because the admin API said so. Kratos was never involved: Ravi's Kratos record could have MFA, a strong password and an alert on every login, and none of it would fire.
- **Step 7 is the detection reality.** Both components log each admin request with method, path, status and the caller's source address, and nothing about who the caller was, because they do not know. The query string is replaced by "Value is sensitive and has been redacted" (the demo leaves `log.leak_sensitive_values` unset, and the output shows that redaction is what you get unless you set it), so the log does not show that `?include_credential=password` exported a hash. The only identity-related application log lines were self-service registration and login; the admin password change produced none. Kratos emits identity changes as OpenTelemetry span events (`IdentityUpdated` in `UpdateIdentity`, `persistence/sql/identity/persister_identity.go`), which you see only if tracing is configured. Your admin panel's own audit log is the record of who did what.

## How it looks in Ory

| Concern | Open-source Ory v26.2.0 | What you add |
|---|---|---|
| Where roles live | Traits (user-editable), `metadata_public` (user-readable), `metadata_admin` (backend only), or Keto relationships | Roles in metadata or Keto, never traits |
| MFA for admins | `required_aal: highest_available` (default) on `whoami` and settings enforces aal2 only for identities that have a second factor (`SetAvailableAAL` in `identity/identity.go`, see [[08 - MFA, Passkeys and Step-Up in Kratos]]) | Application check: admin actions need `aal2` with a phishing-resistant method; refuse to grant admin without one |
| Recent authentication | `selfservice.flows.settings.privileged_session_max_age` (default `1h`) for the user's own credential changes; Hydra `max_age` and `prompt=login` | Step-up for every admin action, not only for the admin's own settings |
| Admin API authentication | None on Kratos or Hydra admin listeners | Network isolation plus an authenticating proxy where a service must call them |
| Admin audit | Request logs with source address; sensitive query values redacted; identity changes as tracing span events | An audit record written by the admin panel with the acting admin |
| Session revocation | `DELETE /admin/identities/{id}/sessions`, `DELETE /admin/sessions/{id}` | Call it after every admin-initiated password or MFA change |
| Recovery for admins | `POST /admin/recovery/code` and `/admin/recovery/link`; self-service recovery by email | Restrict admin recovery to an assisted, two-person process |

Kratos organizations are not part of open-source Kratos (Ory Network and the Ory Enterprise License only); the open-source route for fine-grained admin permissions is Keto ([[07 - Fine-Grained Permissions with Keto]]).

## In the homelab

Two privileged credentials in the homelab repository (`~/github/lab`, read 2026-11-29) map directly onto this model:

- **Airflow's `admin` account is internet-facing.** `apps/homelab/airflow/README.md` documents the UI at `https://airflow.sanskararora.in` "from anywhere (Cloudflare tunnel -> `airflow-api-server`)" with user `admin` and a password from the secrets file. A read-only check on 2026-11-29 returned `200` for `https://airflow.sanskararora.in/auth/login/`. That is T2 and T10 in one: a shared admin account with a password, phishable and unattributable. The capstone's options put this login behind Ory with a passkey and give each human a named account ([[09 - Grafana and Airflow via OIDC]]); which option to build is your decision.
- **The operator kubeconfig is in `system:masters`.** `scripts/06-enable-rbac.sh` checks that MicroK8s's `client.config` authenticates as user `admin` in group `system:masters`. Per the Kubernetes RBAC good practices quoted above, that access cannot be withdrawn by removing role bindings. That is A6 and the first residual risk. A lower-privilege daily kubeconfig, with the `system:masters` one kept as a break-glass credential, would shrink it.

> [!question] Verify against current documentation
> MicroK8s generates its own credentials and its group mappings can change between releases. Check `kubectl auth whoami` with each kubeconfig on the version you run before relying on this description.

These are action items for the operator, not changes this book makes to the cluster.

## Security review checklist

- [ ] No role, tenant or permission is stored in a Kratos trait; an ordinary user who edits her traits through the settings flow gains nothing.
- [ ] Every admin action requires `aal2` with a `webauthn` or `passkey` method, checked by the application; the admin role cannot be granted to an identity without such a credential.
- [ ] Admin sessions are short, sensitive actions require recent authentication, and an admin-initiated password or MFA change is followed by `DELETE /admin/identities/{id}/sessions`.
- [ ] From any pod other than the admin panel, the Kratos and Hydra admin ports cannot be reached; no ingress route or `LoadBalancer` Service exposes them.
- [ ] The admin panel checks the role server-side in every handler and writes an audit record naming the acting admin before each admin API call.
- [ ] Admin recovery and MFA resets need a second person and an out-of-band identity check.
- [ ] Nobody uses `system:masters` day to day; the GitOps repository has branch protection and review.
- [ ] There are no shared admin accounts; every use of a break-glass account raises an alert.
- [ ] Admin rights are time-limited or reviewed on a schedule, and leaver processing removes them.

## Key takeaways

- Privilege lives in three places: application roles, the identity stack's admin APIs and data, and the infrastructure under both. Each needs its own controls.
- A role in a Kratos trait is a self-service privilege escalation; roles belong in `metadata_public`, `metadata_admin` or Keto.
- In open-source Ory, reaching the Kratos or Hydra admin port is equivalent to being every user. Network isolation is the control, and the admin API has no caller identity to log.
- `highest_available` enforces MFA only for identities that enrolled one; the application must require phishing-resistant MFA for admin actions itself.
- An admin-initiated password change in Kratos does not revoke existing sessions; revoke them explicitly.
- Audit trails for admin actions come from your admin panel, not from Ory's request logs.

## Common misconceptions

- **"Only admins can change roles."** Only if the role is stored somewhere the user cannot write. Traits are user-writable by design.
- **"Our identity provider enforces MFA, so admins have MFA."** `highest_available` enforces what the identity has, not what its role needs.
- **"The admin API is internal, so it is safe."** "Internal" includes every pod and every compromised laptop on that network.
- **"MFA stops phishing."** OTP codes and push approvals are relayed by phishing proxies. Only phishing-resistant authenticators such as passkeys stop relay.
- **"We can see what admins did in the Kratos logs."** You can see that someone at an address called a path, with the query redacted, and nothing about who it was.
- **"A password reset locks the attacker out."** Not if their existing sessions survive it.

## Self-check questions

1. Name the three populations of privileged users in an identity platform, and one asset each can reach.
2. Why could Asha change her `role` trait without a recent login, while changing her email would have required one?
3. What exactly does `required_aal: highest_available` enforce, and why is it not enough for admins?
4. In step 6 of the demo, why did Ravi's Kratos MFA play no part?
5. After Mallory changed Ravi's password through the admin API, what still worked that an incident responder would need to revoke?
6. What does Kratos's request log tell you about the `?include_credential=password` call, and why?
7. Why does the Kubernetes documentation advise against `system:masters` membership?

> [!success]- Answers
> 1. Application admins (other users' data and roles), identity-stack operators (the Kratos and Hydra admin APIs, databases and secrets), infrastructure admins (kubeconfigs, the GitOps repository, hosts, and through them everything else).
> 2. Kratos asks for a privileged (recent) session only when protected fields change: credential identifiers and verifiable addresses. The email was a password identifier; `role` was an ordinary trait.
> 3. That a session reaches the highest AAL (authentication assurance level) the identity has credentials for. An admin who never enrolled a second factor has an available AAL of aal1, so a password session satisfies it.
> 4. Hydra's admin API accepted the login challenge with whatever subject the caller sent. Kratos was never asked; Hydra trusts its admin caller completely.
> 5. Ravi's existing Kratos session (and Mallory's new one). Revoke all sessions with `DELETE /admin/identities/{id}/sessions`, and revoke Hydra tokens and consent for the subject.
> 6. A `GET` on the identity's path, the status and the source address. The query is redacted unless `log.leak_sensitive_values` is set, and there is no caller identity because the admin API has no authentication.
> 7. Members bypass all RBAC checks, and that superuser access cannot be revoked by removing role bindings.

## Exercises

1. Extend the demo's identity schema with a `passkey` method and write a small Go middleware that allows `/admin/*` only when `whoami` shows `aal2` and an AMR entry with method `webauthn` or `passkey`. Show it refusing Mallory's step-5 session.
2. Put a reverse proxy that requires a client certificate in front of the Kratos admin port in the demo, and rerun step 5 without the certificate.
3. Add `DELETE /admin/identities/{id}/sessions` after the password change in step 5 and confirm that Ravi's old session now fails.
4. Configure Kratos tracing to an OpenTelemetry collector and find the `IdentityUpdated` span event for the step-5 change. What does it contain about the caller?
5. Write this model for your own team's admin panel: list every place a role is written and who can write it.

## What changed in your mental model?

Before: admins are users with a flag, protected by the same login as everyone else plus MFA. After: privilege is a property of *positions*, not only of accounts. A trait an owner can edit, a port someone can reach, a kubeconfig in a group that bypasses RBAC are all admin credentials, and the strongest login on Ravi's account protects none of them. The identity stack decides who someone is; the boundaries around its admin interfaces decide who can rewrite that answer.

## Can you explain this to a teammate?

A teammate proposes putting `role: admin` in the Kratos identity schema "because the frontend needs it" and says the Kratos admin API is fine on the cluster network "because it's internal". Using steps 2, 5 and 6 of the demo, explain in two minutes why both are admin credentials for anyone who finds them, and what to do instead.

## Red-team this design

> The company runs Kratos and Hydra on Kubernetes. Admins have `role: admin` in Kratos metadata, set by a support tool. Admins must use TOTP. The support tool is a small web app on the internal network that calls the Kratos admin API directly; it checks that the logged-in support agent has `role: support` on its main page. Hydra's admin API is reachable from every namespace so that teams can register their own OAuth clients. All engineers share one kubeconfig with cluster-admin rights, stored in the team password manager. Admin password resets are done by support over chat.

What can go wrong?

> [!success]- Discussion
> - **TOTP for admins:** phishable through a relay proxy (NIST SP 800-63B-4 §3.2.5). Require passkeys or security keys, and check the method in the application.
> - **Support tool checks the role only on its main page:** every other handler is a confused deputy with unlimited admin API reach (T8). Check on every request, deny by default.
> - **Support tool calls the admin API directly from the internal network:** anyone who reaches the tool's network reaches the admin API too, and the tool itself is the only audit trail. Restrict the admin API to the tool's pod with a NetworkPolicy and authenticate the tool at a proxy.
> - **Hydra admin API reachable from every namespace:** any pod in any namespace can accept a login as any subject and obtain ID tokens for every relying party (T6). Client registration needs a separate, authenticated path.
> - **Shared cluster-admin kubeconfig:** no attribution, no revocation when someone leaves, and it reads every secret in the identity namespace (T7, T10, T11). Individual, short-lived credentials with namespace-scoped roles.
> - **Password resets over chat:** help-desk social engineering (T9). Admin recovery needs an out-of-band identity check and a second approver, and must revoke existing sessions.

## Common interview and system-design question

*"How would you protect administrator access in an identity platform?"* A strong answer separates the three populations (application admins, identity operators, infrastructure admins) and treats network reachability of admin APIs as a credential. It stores roles where users cannot write them, requires phishing-resistant MFA and recent authentication for admin actions in the application rather than trusting the identity provider's defaults, and uses just-in-time elevation with periodic review. It names concrete detection signals (role diffs, admin API calls from unexpected sources, Hydra login accepts without matching logins) and admits the residual risks: cluster administrators can always become identity administrators, and insiders are detected, not prevented.

## What to build next

Do exercise 1 and keep the middleware: the capstone's admin routes need exactly that check. Then read [[13 - Threat Model - API Keys and Service Accounts]], where the privileged actor is a program rather than a person.

**Next:** [[13 - Threat Model - API Keys and Service Accounts]]
