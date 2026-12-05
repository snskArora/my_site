#iam-ory #threat-models #hydra

# Threat model: API keys and service accounts

> [!abstract] What you will learn
> - What is at stake when programs authenticate with long-lived credentials: customer API keys, the key store, Hydra clients used as service accounts, and Kubernetes service account tokens.
> - The trust boundaries of a key's life, from issuance through use, logging, scanning and rotation to offboarding, including the organisational boundary when the person who owns a key leaves.
> - Fourteen attack vectors, from a key pasted into a public repository and keys in URLs to a forged secret-scanning alert, a silent extra key added through Hydra's admin API, and Kubernetes tokens that never expire.
> - Controls and detection signals for each, with the lifecycle gaps that Ory Hydra v26.2.0 leaves to you: no secret expiry, no last-used record and no secret overlap.
> - A captured run against Hydra that verifies those gaps, rotation with overlap through two registered public keys, a silent key takeover, and what deleting a client does to its tokens.
> - Which residual risks remain, and when to replace static credentials with workload identity.

## The system under review

PrintShop has two kinds of non-human credentials, and this model covers both because they fail in the same ways.

**Customer API keys.** PrintShop's public developer API on `api.example.com` authenticates partners with API keys designed as in [[15 - API Keys and Service Credentials]]: an `exk_` prefix, a key ID, a 32-character secret and a checksum, stored as a key ID plus a SHA-256 verifier, with scopes and expiry. Partners create and revoke keys in a dashboard. PrintShop is registered with GitHub's secret scanning partner program, so leaked keys found in public repositories are reported to a revocation endpoint.

**Service accounts.** Internally, programs act through service accounts: OAuth clients in Ory Hydra (`svc-backup`, `svc-archive`) that use the client credentials grant ([[06 - Client Credentials]]), and Kubernetes ServiceAccounts whose tokens let pods call the Kubernetes API and, through Hydra's JWT (JSON Web Token) bearer grant, other services ([[02 - Kubernetes ServiceAccount Tokens]]). Some third-party tools in the stack issue their own API tokens too.

A **service account** is an identity for a program rather than a person. An **API key** is one way such an identity proves itself: a long-lived bearer secret that the program presents on every request. OWASP's (Open Worldwide Application Security Project) API Security Top 10 is clear about the limit: "API keys should not be used for user authentication. They should only be used for API clients authentication" ([OWASP API2:2023](https://owasp.org/API-Security/editions/2023/en/0xa2-broken-authentication/)).

> [!info] Related models
> Service-to-service token flows (audience, replay, the admin port as a token mint) are in [[07 - Threat Model - Machine-to-Machine Services]]; CI (continuous integration) pipelines and CLIs (command-line tools), which hold many of these credentials, are in [[15 - Threat Model - CLI Tools and CI Pipelines]]; people with admin rights over the key systems in [[12 - Threat Model - Privileged and Admin Users]].

The model uses the eight-part format from [[11 - Trust Boundaries and Threat Modeling Basics]] ([[00 - How These Threat Models Work]] explains how to read it). STRIDE tags: S spoofing, T tampering, R repudiation, I information disclosure, D denial of service, E elevation of privilege.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Issued customer API keys | Each one is a partner's access to their data, valid until it expires or is revoked |
| A2 | The key store (key IDs, SHA-256 verifiers, scopes, expiry, owner) | If it held keys rather than verifiers, one leak would be every partner's access |
| A3 | Key management: the partner dashboard, the support tooling, Hydra's admin API for service accounts | Whoever controls issuance controls access, and can add credentials silently |
| A4 | Hydra client credentials: client secrets and private keys | The service account's identity |
| A5 | Kubernetes ServiceAccount tokens: projected (short-lived) and legacy Secret-based (long-lived) | Access to the Kubernetes API with the account's RBAC (role-based access control) permissions, and to anything that trusts those tokens |
| A6 | Inventory and ownership records | Without them, nobody knows which keys exist, who uses them or whether they can be deleted |
| A7 | The secret-scanning revocation endpoint | It revokes keys on request; an attacker who can trigger it can revoke your customers' keys |
| A8 | Data and actions behind the APIs | What all the credentials protect |

## 2. Actors

| Actor | Position | Capability |
|---|---|---|
| A partner developer | Their laptop, CI and servers | Legitimate; also the most common source of leaks (keys in repositories, chat, screenshots) |
| Mallory, scanning | Watches public repositories, paste sites, package registries and container images | Finds and uses leaked keys within minutes of publication |
| Mallory, inside the logs | Access to a log pipeline, an error tracker or a support tool | Reads whatever was logged: URLs, headers, request bodies |
| A support engineer | Support tooling with partner account access | Legitimate access that can be abused or phished |
| A compromised pod | Inside the cluster | Reads its own mounted credentials; reaches whatever the network allows, possibly Hydra's admin port |
| A departed employee or ex-contractor | Outside the organisation now | Still holds any personal or shared key nobody revoked |
| Mallory, forging alerts | The internet | Sends requests to the revocation endpoint pretending to be GitHub |
| Ravi | Operator | Issues, rotates and revokes; can make mistakes |

## 3. Trust boundaries

```mermaid
flowchart LR
    subgraph HOLD["Key holders"]
        DEV["Partner code, CI, laptops"]
        POD["Pods with service accounts"]
    end
    subgraph PUBLIC["Public internet"]
        GH["GitHub secret scanning"]
        MAL["Mallory"]
    end
    subgraph EDGE["PrintShop edge"]
        API["api.example.com"]
        REV["Revocation endpoint"]
        DASH["Partner dashboard"]
    end
    subgraph CORE["PrintShop core"]
        KS[("Key store: id, verifier, scopes, expiry, owner")]
        LOG[("Logs and traces")]
        INV[("Inventory and owners")]
    end
    subgraph PLAT["Platform"]
        HA["Hydra admin: clients, keys"]
        HP["Hydra token endpoint"]
        KAPI["kube-apiserver"]
    end
    DEV -->|"F1 key in a header"| API
    API -->|"F2 lookup by key id"| KS
    API -.->|"F3 request logs"| LOG
    DASH -->|"F4 issue, rotate, revoke"| KS
    GH -->|"F5 signed leak report"| REV
    MAL -.->|"F6 forged report"| REV
    REV --> KS
    POD -->|"F7 client auth"| HP
    POD -->|"F8 SA token"| KAPI
    POD -.->|"F9 reaches admin port?"| HA
    HA --- HP
    INV -.->|"F10 ownership, last use"| KS
```

| Boundary | Between | What crosses it |
|---|---|---|
| B1 | Key holder and API | F1: the key on every request, from environments PrintShop does not control |
| B2 | API and key store | F2: the key ID and a verifier comparison |
| B3 | Management plane and everyone else | F4, F9: issuance, rotation, revocation, and for Hydra the unauthenticated admin API |
| B4 | GitHub and the revocation endpoint | F5, F6: a report that must be authenticated before anything is revoked |
| B5 | Pod and kube-apiserver | F8: the ServiceAccount token |
| B6 | Pod and Hydra | F7: client credentials |
| B7 | Request path and observability | F3: whatever the logs record |
| B8 | The organisation and people who leave it | Ownership and offboarding: F10 |

## 4. Attack vectors

| ID | Boundary, STRIDE | Attack vector |
|---|---|---|
| T1 | B1; S | **Public leak.** A partner commits a key to a public repository, a container image or a paste; Mallory finds and uses it |
| T2 | B1, B7; I, S | **Keys in URLs and logs.** Keys passed as `?api_key=` end up in access logs, proxy logs, browser history and `Referer` headers ([[01 - HTTP for Identity Engineers]]); keys in headers end up in logs that record all headers |
| T3 | B2; I | **Key store leak.** A backup or replica of the key store is exposed. If it held keys, every key is compromised |
| T4 | B1, B2; S, I | **Online guessing and enumeration.** Mallory guesses keys, or distinguishes "unknown key ID" from "wrong secret" in responses or timing to learn which key IDs exist |
| T5 | B4; D | **Forged leak reports.** Mallory posts fake "leaked key" reports to the revocation endpoint to revoke partners' keys |
| T6 | B1, B3; E | **Over-privileged and shared keys.** One key with full account access, shared by several programs or people, so any leak is total and rotation means changing everything at once |
| T7 | B8; S | **Orphaned and non-expiring credentials.** Keys and service accounts whose owner left, that never expire and whose last use nobody records. Hydra v26.2.0 forces `client_secret_expires_at` to 0 and keeps no last-used time (verified below) |
| T8 | B3; D, then S | **Rotation that causes outages.** A rotation with no overlap breaks the program until it is redeployed, so teams stop rotating. Hydra keeps exactly one secret per client (verified below) |
| T9 | B3; S, E, R | **Silent credential addition.** Anyone who reaches Hydra's admin API adds their own public key to a `private_key_jwt` client, or resets a client secret, and authenticates as that service account. Adding a key breaks nothing, so nobody notices (verified below) |
| T10 | B5; S, E | **Long-lived Kubernetes tokens.** A Secret-based ServiceAccount token, which does not expire, leaks from a manifest, a backup or a CI variable and gives cluster API access with the account's RBAC permissions |
| T11 | B5, B6; S | **Wrong-audience or unbound SA tokens.** A projected token meant for the kube-apiserver is accepted by another service, or a service validates SA tokens offline and accepts one whose pod has been deleted |
| T12 | B3, B8; R, S | **Incomplete offboarding.** A service account is deleted or a person leaves, but credentials and tokens derived from them keep working somewhere |
| T13 | B1; R | **People using service account keys.** Engineers use a service account's key from their laptops for convenience, so actions cannot be attributed to a person and the key spreads |
| T14 | B3; S, E | **Management-plane takeover.** A phished support engineer or a dashboard bug lets Mallory issue keys for a partner's account |

## 5. Impact

| ID | If the attack succeeds |
|---|---|
| T1 | Mallory has the partner's access within the key's scopes until revocation or expiry |
| T2 | Every reader of those logs holds working keys |
| T3 | With plaintext storage, every partner is compromised at once; with verifiers, nothing usable leaks |
| T4 | With enough entropy, guessing fails; enumeration still reveals which accounts have keys and helps target T1 and T14 |
| T5 | Mass outage for partners whose keys were revoked |
| T6 | Any leak gives full account access; incident response must break every integration |
| T7 | Credentials that work forever, for people who should no longer have them, and that nobody dares delete |
| T8 | Outages during rotation, then no rotation at all |
| T9 | Persistent access as a service account that survives secret rotation, invisible to the legitimate workload |
| T10 | Cluster API access until someone finds and deletes the Secret |
| T11 | Lateral movement with tokens issued for something else, or by pods that no longer exist |
| T12 | Former identities keep acting |
| T13 | No attribution; the key outlives the person's access |
| T14 | Legitimately issued keys in Mallory's hands, indistinguishable from the partner's own |

## 6. Controls

| ID | Controls |
|---|---|
| T1 | Key format built for detection: a unique prefix, a separator outside Base64 and a checksum, so scanners match precisely ([[15 - API Keys and Service Credentials]] shows the format and a scanner run); registration with GitHub's secret scanning partner program; push protection on your own repositories; scopes and expiry on every key; revoke first, investigate by key ID second, clean history last |
| T2 | Accept keys only in a header and reject query-string keys outright; log key IDs, never keys; strip `Authorization` and key headers from logs, traces and error reports |
| T3 | Store a key ID and a SHA-256 verifier, compare in constant time, show the key once ([[15 - API Keys and Service Credentials]]). For Hydra, client secrets are stored as PBKDF2 hashes by default |
| T4 | At least 128 bits of randomness (the `exk_` format has about 190); constant-time comparison; the same `401` body for unknown key ID and wrong secret, with the distinction only in server logs; rate limits per source and per key ID |
| T5 | Verify the signature on every partner report with GitHub's published key before acting ([[15 - API Keys and Service Credentials]]); revoke only keys that exist, are active and match the reported value; notify the partner |
| T6 | Several keys per account, one per integration, each with the narrowest scopes; no shared keys between programs; per-key rate limits |
| T7 | An inventory outside Hydra with owner, purpose and review date for every key and service account; expiry enforced by your own process, since Hydra will not store one; last use derived from logs (token requests per `client_id` in Hydra's logs, key IDs in API logs); automatic disabling after a period of non-use |
| T8 | Overlap: for API keys, a new key valid alongside the old for a grace period ([[15 - API Keys and Service Credentials]]); for Hydra service accounts, `private_key_jwt` with two public keys registered during rotation (verified below), or a second client during the switch-over |
| T9 | Network isolation of Hydra's admin port so only named automation reaches it ([[07 - Threat Model - Machine-to-Machine Services]]); every client change goes through reviewed automation; a periodic diff of each client's `jwks`, `client_secret` change time and `updated_at` against the expected state |
| T10 | Use projected tokens from the TokenRequest API, which "expires either when the pod is deleted or after a defined lifespan (by default, that is 1 hour)" ([Kubernetes: Managing Service Accounts](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/), read 2026-11-29); do not create Secret-based tokens (Kubernetes "recommends you avoid this approach", [Service Accounts](https://kubernetes.io/docs/concepts/security/service-accounts/)); set `automountServiceAccountToken: false` for pods that do not call the API; least-privilege RBAC per ServiceAccount, never the `default` account |
| T11 | Require your own audience in tokens that your services accept (`--audience` on TokenRequest, `audiences` in TokenReview); validate with the TokenReview API when the bound object must still exist, because offline validators "do not verify the claims embedded in the JWT token to be current and still valid" ([Managing Service Accounts](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/)) |
| T12 | An offboarding runbook per credential type: delete or disable the Hydra client (which, as verified below, also ends its opaque tokens), wait out JWT lifetimes, revoke personal keys, delete ServiceAccount token Secrets ([[06 - Offboarding Done Completely]]) |
| T13 | People authenticate as themselves: device flow or loopback PKCE (Proof Key for Code Exchange) for CLIs ([[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]); service account credentials reachable only from the workload's runtime |
| T14 | Phishing-resistant MFA (multi-factor authentication) and step-up for support and dashboard actions that issue keys; issuance events notify the partner; support access is time-limited and audited ([[12 - Threat Model - Privileged and Admin Users]]) |

## 7. Detection signals

| ID | What you would see |
|---|---|
| T1 | Partner program alerts; a key used from a new network, country or user agent; usage spikes outside the partner's pattern |
| T2 | Requests carrying `api_key=` in the query string (count them, then block them); key prefixes found when searching logs |
| T3 | Access to the key store or its backups by unusual principals |
| T4 | Many `401` responses from one source or spread over many key IDs; failed lookups for key IDs that never existed |
| T5 | Revocation requests failing signature verification; bursts of reports for one partner |
| T6 | One key used from many hosts or by many workloads |
| T7 | Keys and clients with no use in N days; clients whose owner is not in the directory |
| T8 | Error spikes from a workload right after a rotation |
| T9 | A change to a client's `jwks` or secret that no change record explains; tokens issued for a service account from an unexpected source address; `updated_at` moving on a client nobody touched |
| T10 | Secrets of type `kubernetes.io/service-account-token` in the cluster; the Kubernetes metric `invalid_legacy_auto_token_uses_total` and the audit annotation `authentication.k8s.io/legacy-token-invalidated` when invalidated legacy tokens are used ([Managing Service Accounts](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/)) |
| T11 | Tokens presented with the wrong audience; TokenReview failures for deleted pods |
| T12 | Activity by service accounts or keys after their offboarding date |
| T13 | Service account credentials used from employee networks or laptops |
| T14 | Keys issued by support staff; keys issued shortly after a support login from a new device |

## 8. Residual risks

- **Bearer secrets leak.** Any static key is valid for whoever holds it until it is revoked or expires. Detection and fast revocation shorten the window; only replacing static keys with workload identity or private keys removes the shared secret.
- **Scanning is not universal.** Secret scanning covers what scanners see: public repositories and, with push protection, your own. Keys leaked in private channels, screenshots or logs are found only if you look.
- **Hydra's lifecycle gaps are yours to fill.** No secret expiry, no last-used record, one secret per client. The inventory, the expiry process and the log-derived last use are custom work and can drift.
- **The management plane is the master key.** Anyone with Hydra admin access, or a support engineer with issuance rights, can create working credentials. Isolation, review and audit reduce this; they do not remove it.
- **Manually created Kubernetes token Secrets persist.** Since v1.29 Kubernetes invalidates and later purges unused *auto-generated* legacy tokens; manually created ones are not covered by that clean-up.
- **Accepted by:** the API product owner for customer keys and the platform owner for service accounts, each with a review date.

> [!question] Verify against current documentation
> GitHub's partner program requirements, Kubernetes service account behaviour (defaults, legacy-token clean-up, audience restrictions) and Ory Talos's API change between releases. Check them for the versions you run.

## Verifying the model: service accounts in Hydra

The customer-key half of this model was verified in [[15 - API Keys and Service Credentials]]: its captured run shows the key format, checksum rejection before any lookup, a forged key with a valid checksum rejected by the verifier, rotation with a 7-day overlap, a scanner that finds the real key and ignores look-alikes, and revocation. This run covers the service-account half: what Hydra v26.2.0 stores about a service account, how rotation behaves, how a key-based account can overlap, what an admin-port attacker can add, and what deletion ends.

The script `sa.py` (Python 3.13, standard library only; RSA keys and RS256 signatures come from `openssl`) drives a Hydra instance started by `run.sh`. Files are in `demos/08-threat-models/13-service-accounts/`. The parts that matter:

```python
print("== 1. Ravi creates service account svc-backup and asks for its secret to expire in one hour")
asked = int(time.time()) + 3600
code, c = http("POST", ADM + "/admin/clients", {"client_id": "svc-backup", "grant_types": ["client_credentials"],
                                                "scope": "backup.write", "client_secret_expires_at": asked})
...
print("\n== 2. Rotating the secret is a hard cut: Hydra keeps exactly one secret per client")
http("PATCH", ADM + "/admin/clients/svc-backup", [{"op": "replace", "path": "/client_secret", "value": secret2}])
...
print("\n== 3. A key-based account (private_key_jwt) can overlap: two public keys during rotation")
http("PATCH", ADM + "/admin/clients/svc-archive", [{"op": "replace", "path": "/jwks", "value": {"keys": [k1, k2]}}])
...
print("\n== 4. Mallory reaches the admin port and adds her own key to svc-archive (no credentials needed)")
http("PATCH", ADM + "/admin/clients/svc-archive", [{"op": "add", "path": "/jwks/keys/-", "value": km}])
...
print("\n== 5. Offboarding: delete svc-backup while it holds a valid access token")
code, _ = http("DELETE", ADM + "/admin/clients/svc-backup")
```

Each client assertion is a JWT with `iss` and `sub` set to the client ID, `aud` set to Hydra's token endpoint, a random `jti` and a 60-second lifetime, signed with `openssl dgst -sha256 -sign`.

Output (Ory Hydra v26.2.0, Python 3.13.5, OpenSSL 3.5.6, captured 2026-11-29; a second run produced identical output apart from timestamps):

```text
Hydra v26.2.0, Python 3.13.5, OpenSSL 3.5.6

== 1. Ravi creates service account svc-backup and asks for its secret to expire in one hour
  requested client_secret_expires_at=1795950979, stored value: 0
  fields Hydra keeps about the account: created_at=2026-11-29T10:16:19Z updated_at=2026-11-29T15:46:19.033174+05:30; last-used field present: False
  token with the secret: token issued

== 2. Rotating the secret is a hard cut: Hydra keeps exactly one secret per client
  old secret: invalid_client    new secret: token issued

== 3. A key-based account (private_key_jwt) can overlap: two public keys during rotation
  only the October key registered:   October key -> token issued
  both keys registered (overlap):    October key -> token issued, November key -> token issued
  October key removed:               October key -> invalid_request, November key -> token issued

== 4. Mallory reaches the admin port and adds her own key to svc-archive (no credentials needed)
  Mallory's assertion -> token issued; the real workload's key still works -> token issued
  what changed on the client: updated_at 2026-11-29T15:46:19.198114+05:30 -> 2026-11-29T15:46:20.358908+05:30, kids now ['svc-archive-2026-11', 'mallory']
  introspection of Mallory's token: client_id=svc-archive

== 5. Offboarding: delete svc-backup while it holds a valid access token
  before deletion: token active=True
  DELETE /admin/clients/svc-backup -> HTTP 204
  after deletion: new token -> invalid_client, existing token active=False

== Reasons Hydra logged for the rejections (not sent to the client)
Check that you provided valid credentials in the right format.
The JSON Web Token uses signing key with kid 'svc-archive-2026-10', which could not be found.
```

### Reading the output

- **Step 1 (T7).** Hydra accepted the request but stored `client_secret_expires_at` as `0`. The source says so plainly: the field "is currently not supported and its value is always 0" (`client/client.go`), and the validator sets it to 0 "because it is not supposed to be set" (`client/validator.go`). The client record has `created_at` and `updated_at` (the same instant shown in UTC and in the machine's local zone) but nothing about last use. Expiry and staleness are your inventory's job.
- **Step 2 (T8).** After the secret was replaced, the old secret failed at once with `invalid_client`. fosite can check a list of rotated secrets for clients that implement its `ClientWithSecretRotation` interface (`checkClientSecret` in `fosite/client_authentication.go`), but Hydra's client type does not implement it, so there is no grace period. A secret rotation is a coordinated cut-over, or a second client.
- **Step 3 (T8, the fix).** With `private_key_jwt`, the client's registration holds a set of public keys, and Hydra selects the key by the assertion's `kid`. While both the October and November keys were registered, assertions signed with either worked; once the October key was removed, its assertions failed (Hydra logged that the `kid` "could not be found"). That is rotation with overlap, and no shared secret is ever stored by Hydra.
- **Step 4 (T9).** The same mechanism is the risk. Without any credential, a request to the admin port added Mallory's key to `svc-archive`. Her assertions got tokens that introspect as `client_id=svc-archive`, and the legitimate workload kept working, so nothing broke and nobody was paged. The only trace on the client is a new `kid` in its key set and a moved `updated_at`: exactly what the T9 detection control compares.
- **Step 5 (T12).** Deleting the client refused new tokens and also made its existing opaque access token inactive. Hydra's database schema declares the token tables' foreign keys to `hydra_client` with `ON DELETE CASCADE` (`persistence/sql/migrations/`), so the token rows disappear with the client. JWT access tokens validated locally are not affected and remain valid until `exp` ([[07 - Threat Model - Machine-to-Machine Services]]).

Random values: secrets, keys, tokens and timestamps. Everything else matched across two runs.

## How it looks in Ory

| Product | API keys and service accounts in v26.2.0 |
|---|---|
| Kratos | Issues no API keys. Its `api_key` settings configure how Kratos itself authenticates to outbound services such as an email API. Session tokens are for people using native apps, not for services ([[15 - API Keys and Service Credentials]]) |
| Hydra | OAuth clients are the service accounts: `client_credentials` with `client_secret_basic`, `client_secret_post` or `private_key_jwt`, or the JWT bearer grant with platform tokens. Secrets hashed with PBKDF2 by default, generated with 26 characters if you supply none, minimum 6 characters if you do. One secret per client, no secret expiry, no last-used record; key overlap through `jwks`; deletion cascades to opaque tokens (all verified above or in [[15 - API Keys and Service Credentials]]) |
| Hydra admin API | `POST`, `PATCH`, `PUT` and `DELETE` on `/admin/clients` without authentication; the management plane for every service account. Isolate it |
| Oathkeeper | Can sit in front of an API and accept credentials in two relevant ways: the `oauth2_client_credentials` authenticator takes HTTP Basic credentials and verifies them by running the client credentials grant against a configured `token_url` (`pipeline/authn/authenticator_oauth2_client_credentials.go`), and the `bearer_token` authenticator forwards a token to a `check_session_url`, which can be your own API key validation service ([[02 - Oathkeeper Rules]]) |
| Ory Talos (alpha) | Ory's API key management service: issuing, verifying, deriving short-lived tokens and revoking. Its admin API (`/v2alpha1/admin/*`) "has no built-in authentication"; the open-source edition is single-node with SQLite ([Ory Talos documentation](https://www.ory.com/docs/talos), per [[15 - API Keys and Service Credentials]]). Not evaluated in this model's run |

## In the homelab

The homelab repository's todo list has the item "Key vault, then move every secret onto it", and each tool manages its own credentials today. This model suggests three things to decide when the capstone gets there, each a decision for you: where the inventory of every machine credential lives (owner, purpose, expiry, review date); whether homelab scripts use Hydra service accounts with `private_key_jwt` or Kubernetes service account tokens through the JWT bearer grant, so that no static secret sits in the repository; and whether to enable GitHub secret scanning and push protection on the infrastructure repository. Whatever is chosen, Hydra's admin port stays reachable only by the automation that manages clients.

## Security review checklist

- [ ] Keys have a unique prefix, a non-Base64 separator, a checksum and at least 128 bits of randomness; the format is registered with secret scanning.
- [ ] The store holds key IDs and SHA-256 verifiers only; comparisons are constant-time; keys are shown once.
- [ ] Keys are accepted only in a header; logs record key IDs, never keys.
- [ ] Unknown key ID and wrong secret produce identical responses; per-source and per-key rate limits exist.
- [ ] Partner leak reports are signature-verified before any revocation.
- [ ] Every key has scopes, an expiry and an owner; every account can have several keys; no key is shared between programs.
- [ ] An inventory records owner, purpose, expiry and last use for every key and service account, including Hydra clients.
- [ ] Rotation has an overlap mechanism (key overlap, `private_key_jwt` with two keys, or a second client) and is rehearsed.
- [ ] Hydra's admin port is isolated; client changes go through reviewed automation; `jwks` and secret changes are diffed and alerted.
- [ ] Pods use projected ServiceAccount tokens with explicit audiences; no Secret-based tokens; `automountServiceAccountToken: false` where not needed; least-privilege RBAC.
- [ ] Offboarding covers keys, Hydra clients, JWT lifetimes and ServiceAccount Secrets.
- [ ] People use their own identity, not service account keys.

## Key takeaways

- An API key or service account credential is a long-lived bearer secret held by software in places you do not control. Design for the leak: detectable, harmless at rest, narrowly scoped, expiring and replaceable without an outage.
- The key format is a security control because scanners depend on it; the store must hold verifiers, never keys.
- Hydra service accounts lack three lifecycle features: secret expiry, last-used tracking and secret overlap. Fill the first two with an inventory and logs, and the third with `private_key_jwt` and two registered keys.
- The same key-set mechanism that enables overlap enables a silent takeover through Hydra's unauthenticated admin API: an extra key breaks nothing. Isolate the admin port and diff client key sets.
- Deleting a Hydra client ends its opaque tokens through cascading deletes; JWT access tokens validated locally survive until `exp`.
- In Kubernetes, use projected, audience-bound, short-lived ServiceAccount tokens and avoid Secret-based tokens, which never expire.
- People should never use service account keys: it destroys attribution and spreads the key.

## Common misconceptions

- **"Removing the key from Git history fixes the leak."** Revoking the key fixes it; history cleaning is optional afterwards.
- **"A service account is safer than a user account because nobody can phish it."** Its credential sits in files, variables and images instead, never expires by default, and has no second factor.
- **"Hydra will expire the secret if I set `client_secret_expires_at`."** Hydra v26.2.0 stores 0 whatever you send.
- **"Rotating a Hydra client's secret is safe at any time."** It is an immediate cut-over; without overlap, the workload fails until it is redeployed with the new secret.
- **"Key-based authentication cannot be taken over without the private key."** Anyone who can edit the client's registered keys adds their own, and the legitimate key keeps working.
- **"Kubernetes service account tokens expire."** Projected ones do; Secret-based tokens do not, and manually created ones are not cleaned up automatically.

## Self-check questions

1. Why is the key format (prefix, separator, checksum) part of the threat model rather than a cosmetic choice?
2. What did Hydra store when asked for a secret expiry in step 1, and what does that mean for your process?
3. Why did the old secret fail immediately in step 2, and how did step 3 achieve overlap instead?
4. In step 4, why would the legitimate team not notice Mallory's access, and what would reveal it?
5. What happened to the existing access token when the client was deleted in step 5, why, and when would the result be different?
6. Name two differences between projected and Secret-based Kubernetes ServiceAccount tokens that matter for this model.
7. Why should the API return the same response for an unknown key ID and a wrong secret?

> [!success]- Answers
> 1. Leaks are certain, and detection depends on scanners matching keys precisely. A unique prefix and a non-Base64 separator make keys findable with few false positives, and the checksum lets scanners (and your API) discard look-alikes without a lookup. A format without them leaks silently.
> 2. It stored `client_secret_expires_at` as 0; the field is not supported in v26.2.0. Expiry must be enforced by your own inventory and process, for example a scheduled job that disables clients past their review date.
> 3. Hydra keeps one secret per client: its client type does not implement fosite's secret-rotation interface, so only the current secret is checked. With `private_key_jwt`, the client registers a set of public keys and Hydra picks one by `kid`, so the old and new keys can both be registered during the switch-over.
> 4. Adding a key does not disable the existing one, so the workload keeps working and nothing alerts. A diff of the client's `jwks` against the expected state (a new `kid`), a moved `updated_at` without a change record, or token requests for the client from an unexpected source would reveal it.
> 5. It became inactive at introspection, because the token tables reference `hydra_client` with `ON DELETE CASCADE`, so the token rows were deleted with the client. With JWT access tokens validated locally by APIs, the token would keep working until `exp`.
> 6. Projected tokens come from the TokenRequest API, expire (one hour by default, or when the pod is deleted), are bound to the pod and carry an audience; Secret-based tokens do not expire and live in a Secret that can be copied anywhere. Kubernetes recommends avoiding Secret-based tokens.
> 7. Different responses let Mallory learn which key IDs exist (enumeration), which helps target leaks and support-desk attacks. The distinction belongs only in server logs.

## Exercises

1. Write a script that lists all Hydra clients and flags those with no token request in Hydra's logs for 30 days, using `client_id` from the log lines. What log level and retention do you need?
2. Extend `sa.py` with a "key set diff" check: store the expected `kid` list per client in a file, compare against `GET /admin/clients`, and print differences. Run it after step 4.
3. Modify the API key service in [[15 - API Keys and Service Credentials]] so that unknown key IDs and wrong secrets return the same body and take the same time, and add per-key-ID rate limiting.
4. Design the offboarding runbook for an engineer who owned three partner integrations and a Hydra service account. Include every credential type in this model and the order of operations.
5. In [[Lab 18 - Workload Identity]], replace a Hydra client secret with a Kubernetes projected token and the JWT bearer grant. Which assets from section 1 disappear from the model?

## What changed in your mental model?

Before: an API key is a random string and a service account is a user without a password. After: both are long-lived bearer credentials with a lifecycle, and most of the risk lives in the lifecycle, not the string: how a leak is detected, what is stored, who can add credentials, how rotation avoids outages, and what happens when the owner leaves. Hydra handles authentication well but leaves expiry, last use and overlap to you, and its admin API makes anyone who reaches it a credential issuer. The strongest move is to need fewer static credentials at all.

## Can you explain this to a teammate?

A teammate asks why the platform team wants to move service accounts from client secrets to `private_key_jwt` "when secrets work fine". In two minutes, using steps 2 to 4, explain what changes for rotation and storage, and what new risk appears and how it is watched. A good explanation covers the hard cut of secret rotation, overlap through two registered keys, no shared secret held by Hydra, and the silent extra-key takeover that makes admin-port isolation and key-set diffing necessary.

## Red-team this design

> PrintShop issues each partner one API key: a UUIDv4, stored in plaintext so support can read it out on the phone, with full account access and no expiry. Keys are accepted in the `Authorization` header or as `?key=`. The revocation endpoint for leak reports revokes any key in the request body. Internal jobs use a single Hydra client, `automation`, whose secret was chosen as `automation2024` and is stored in a CI variable that every pipeline can read; it was last rotated when it was created. The cluster has several `kubernetes.io/service-account-token` Secrets created for "external tools" years ago. When someone leaves, HR disables their directory account.

What can go wrong?

> [!success]- Discussion
> - **UUIDv4 keys:** about 122 random bits, but no prefix or checksum, so scanners cannot find them reliably (T1).
> - **Plaintext storage, support reads keys aloud:** a database or support-tool compromise exposes every key (T3); support staff and anyone who phishes them hold working keys (T14). Store verifiers and show keys once.
> - **One full-access, non-expiring key per partner:** any leak is total and permanent; rotation breaks the integration (T6, T7, T8).
> - **`?key=` accepted:** keys in logs, proxies and `Referer` headers (T2).
> - **Revocation endpoint trusts any request:** anyone can revoke any partner's key (T5). Verify GitHub's signature.
> - **One shared `automation` client with a hand-chosen secret in a CI variable every pipeline reads:** guessable (Hydra accepts operator secrets as short as 6 characters), readable by every pipeline, no attribution, never rotated, and rotation would break everything at once (T6, T8, T13).
> - **Old Secret-based ServiceAccount tokens:** they never expire, and nobody knows who uses them (T10, T7).
> - **Offboarding by directory account only:** personal API keys, any service account credentials the person had, and Secret-based tokens all keep working (T12).

## Common interview and system-design question

*"How do you manage API keys and service accounts at scale?"* A strong answer separates customer API keys from internal service identities. For customer keys: a detectable format (prefix, separator, checksum), verifier storage, scopes, expiry, several keys per account, rotation with overlap, header-only transport, key IDs in logs, secret scanning with signature-verified revocation, and uniform errors with rate limits. For service identities: one per workload, no shared secrets (private keys or workload identity such as projected Kubernetes tokens through a JWT bearer grant), an inventory with owners and last use, isolated management planes with change review and diffing, and offboarding that covers every credential type. It names the residual risk that bearer secrets leak, and the goal of needing fewer of them.

## What to build next

Do exercise 2, then exercise 5: detecting silent key additions and replacing a static secret with workload identity are the two changes with the largest effect on this model. Then read [[14 - Threat Model - Token Storage in Browsers and Mobile]].

**Next:** [[14 - Threat Model - Token Storage in Browsers and Mobile]]
