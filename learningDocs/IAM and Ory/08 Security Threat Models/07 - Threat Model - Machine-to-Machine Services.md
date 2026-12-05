#iam-ory #threat-models #hydra

# Threat model: machine-to-machine services

> [!abstract] What you will learn
> - What is worth protecting when services call services with OAuth client-credentials tokens: client credentials, access tokens, the authorization server's signing keys and its admin API.
> - The trust boundaries inside a "trusted" internal network, and why a compromised service is the actor that matters most.
> - Thirteen attack vectors, among them token replay between services, privilege laundering through a chain of calls, weak token validation, signing-key theft and the revocation gap of JWT (JSON Web Token) access tokens.
> - Controls and detection signals for each vector, placed on the side of the boundary where they actually run.
> - A captured run against Ory Hydra v26.2.0 with JWT access tokens that verifies cross-service replay, admin API abuse, an offline forged token signed with a key read from the admin API, and what secret rotation and revocation do and do not stop.
> - The residual risks that remain with Hydra v26.2.0 (no sender-constrained tokens, no token exchange) and the workload-identity route that removes stored secrets.

## The system under review

PrintShop runs several internal services in a Kubernetes cluster. A nightly `reports-job` reads from the `orders` API. The `orders` API in turn calls the `billing` API. Each service is a confidential OAuth client of Ory Hydra and gets access tokens with the client credentials grant ([[06 - Client Credentials]], [[05 - Client Credentials, Refresh Tokens and Other Grants]]). Hydra issues JWT access tokens (`strategies.access_token: jwt`), and each API validates them locally against Hydra's published keys (its JWKS, JSON Web Key Set), as many teams do to avoid an introspection call per request. Client secrets live in Kubernetes Secrets. Ravi operates the platform.

No user is involved anywhere. That changes the threat model in three ways compared with user-facing flows. There is no browser, so cookie, CSRF (cross-site request forgery) and redirect attacks disappear. The credentials are static and held by software, so they leak through configuration, images and logs rather than phishing. And the usual attacker is already inside: a service with a vulnerability, a malicious dependency or a stolen deployment credential.

> [!info] Related models
> Static API keys and Kubernetes service accounts as credentials are covered in [[13 - Threat Model - API Keys and Service Accounts]]; pipelines and deploy credentials in [[15 - Threat Model - CLI Tools and CI Pipelines]]; the operators who hold admin access in [[12 - Threat Model - Privileged and Admin Users]]. The architecture this model reviews is [[06 - Internal Microservices and Service-to-Service Auth]].

The model uses the eight-part format from [[11 - Trust Boundaries and Threat Modeling Basics]] ([[00 - How These Threat Models Work]] explains how to read it). STRIDE tags: S spoofing, T tampering, R repudiation, I information disclosure, D denial of service, E elevation of privilege.

The data flow diagram, with namespaces as trust zones and flows numbered F1 to F6:

```mermaid
flowchart LR
    subgraph CI["Delivery"]
        PIPE["CI and CD pipeline"]
    end
    subgraph NS1["Namespace: batch"]
        JOB["reports-job"]
        S1[("Secret: job credential")]
    end
    subgraph NS2["Namespace: orders"]
        ORD["orders API"]
        S2[("Secret: orders credential")]
    end
    subgraph NS3["Namespace: billing"]
        BIL["billing API"]
    end
    subgraph IDZ["Namespace: identity"]
        HP["Hydra public: token, JWKS"]
        HA["Hydra admin: clients, keys, introspect"]
        DB[("Hydra DB and secrets.system")]
    end
    PIPE -->|"F1 deploys images and Secrets"| S1
    PIPE --> S2
    S1 --> JOB
    S2 --> ORD
    JOB -->|"F2 client auth, scope, audience"| HP
    JOB -->|"F3 Bearer token aud=orders"| ORD
    ORD -->|"F4 own token, or the caller's"| BIL
    ORD -->|"F2"| HP
    ORD -.->|"F5 JWKS fetch"| HP
    BIL -.->|"F5"| HP
    HP --- DB
    HA --- DB
    ORD -.->|"F6 reaches admin port?"| HA
```

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Each service's client credential: a client secret, or a private key for `private_key_jwt` | It is the service's identity. Whoever holds it gets tokens with that service's scopes and audiences |
| A2 | Access tokens in flight and in service memory | Bearer credentials: valid for any holder until they expire. Hydra's default lifetime is one hour |
| A3 | Hydra's JWT signing keys (key set `hydra.jwt.access-token`) | With the private key, anyone can mint tokens for any service, audience and scope, offline |
| A4 | Hydra's admin API (port 4445) | Creates and edits clients, reads keys, introspects and revokes. No authentication of its own in v26.2.0 |
| A5 | Hydra's database and `secrets.system` | The keys and client hashes are stored there, encrypted or hashed under `secrets.system` ([[07 - Hydra JWKS and Key Rotation]]) |
| A6 | The data and actions behind each API | Orders, invoices, payouts |
| A7 | The token endpoint's availability | If it is down, every service that needs a new token stops |
| A8 | Attribution | Knowing which service did what, for incident response and audit |

## 2. Actors

| Actor | Position | Capability |
|---|---|---|
| A compromised service (say `orders`) | Inside the cluster, with its own credentials and network reach | Uses its own tokens, reads tokens that callers send it, reaches anything the network allows |
| A malicious or compromised dependency | Code running inside a service | Same as above, plus exfiltration from memory and environment variables |
| Mallory with a leaked secret | Anywhere the token endpoint is reachable from | Requests tokens as the leaked client |
| A curious engineer or log reader | Access to logs, dashboards, traces | Reads anything logged: tokens, secrets in error messages |
| Ravi | Operator with access to Hydra's admin API and the Secrets | Legitimate; can misconfigure scopes, audiences and network rules |
| Hydra | Authorization server | Trusted to authenticate clients and to sign only tokens it decided to issue |

## 3. Trust boundaries

The flows are numbered on the data flow diagram in "The system under review" above.

| Boundary | Between | What crosses it |
|---|---|---|
| B1 | Service and token endpoint | F2: the client credential and the token request |
| B2 | Caller and callee service | F3, F4: the access token. Each API is a separate trust domain, even inside one cluster |
| B3 | API and Hydra's keys | F5: the JWKS that every validation trusts |
| B4 | Workloads and Hydra's admin port | F6: should carry nothing; the diagram's dashed line is the question to answer |
| B5 | Secret store and workload | Credentials mounted as files or environment variables |
| B6 | Delivery and cluster | F1: whoever controls the pipeline controls the credentials |
| B7 | Hydra and its storage | Signing keys and client hashes at rest |
| B8 | The pod network | Every flow above, in plaintext unless TLS (Transport Layer Security) or a service mesh encrypts it |

## 4. Attack vectors

| ID | Boundary, STRIDE | Attack vector |
|---|---|---|
| T1 | B5, B6; S | **Client credential leak.** The job's secret leaks from an environment dump, a crash log, an image layer, a repository or the pipeline. Mallory requests tokens as `reports-job` |
| T2 | B2; S, E | **Token replay across services.** `orders` receives the job's token and presents it to `billing`, either because it was compromised or because forwarding the caller's token was the easy way to make the call work |
| T3 | B2; E | **Privilege laundering in call chains.** `orders` calls `billing` with its own broad token on behalf of any caller, so a caller that may not touch billing data reaches it through `orders` (a confused deputy) |
| T4 | B2, B3; S, E | **Weak token validation.** An API checks the signature but not `aud`, `iss` or `exp`; accepts any algorithm; or accepts any JWT signed by a key in Hydra's JWKS, which also contains the ID-token keys ([[13 - JWT Validation and Attacks]]) |
| T5 | B4; E | **Admin API abuse.** A compromised workload that can reach the admin port creates its own client with any scope and audience, or edits an existing one |
| T6 | B4, B7; S, E | **Signing key theft.** The admin API's `GET /admin/keys/{set}` returns the private signing key; so does a copy of Hydra's database together with `secrets.system`. With the key, Mallory forges tokens offline, with any lifetime |
| T7 | B2; R, E | **Revocation gap.** After a leak, rotating the secret or revoking the token at Hydra does not stop APIs that validate JWTs locally. The stolen token works until `exp` |
| T8 | B8; I | **Token sniffing on the pod network.** East-west traffic in plaintext exposes bearer tokens to anything that can observe it |
| T9 | B1; D | **Token endpoint overload.** Services that request a token per call, or a flood of client authentications, exhaust Hydra or its database; every service then fails to get tokens |
| T10 | B2; R | **Shared identities.** Several services share one client, so logs show the same `client_id` for all of them and an incident cannot be traced to a service |
| T11 | B1, B2; E | **Over-broad registration.** A client registered for wide scopes, wildcard patterns or many audiences turns any leak or bug into a wide one ([[04 - Scopes, Consent and Grants]]) |
| T12 | B2; S | **Client impersonating a resource owner.** A client whose ID equals a user's subject gets machine tokens with `sub` equal to that user, and a user-facing endpoint treats them as the user ([[06 - Client Credentials]], [RFC 9700 §4.15](https://www.rfc-editor.org/rfc/rfc9700#section-4.15)) |
| T13 | B1; S | **Stolen client assertion replay.** With `private_key_jwt`, a captured signed assertion is replayed at the token endpoint |

## 5. Impact

| ID | If the attack succeeds |
|---|---|
| T1 | Mallory acts as `reports-job` everywhere its registration allows, for as long as the secret works and its tokens live |
| T2 | `billing` serves a caller that was never authorized for it (verified below with a signature-only validator) |
| T3 | Data or actions behind `billing` exposed to every caller of `orders`; the audit trail shows only `orders` |
| T4 | Tokens for other services, ID tokens, or expired tokens are accepted: the API's authentication is effectively optional |
| T5 | Mallory registers her own client and gets tokens for any API (verified below) |
| T6 | Valid-looking tokens for any service, scope and lifetime; every locally validating API accepts them until the key is rotated out of the JWKS (verified below) |
| T7 | A leak response that looks complete but leaves Mallory working for up to the token lifetime (verified below) |
| T8 | Replay of whatever tokens were observed, against every API in their audience |
| T9 | Outage across all services that need fresh tokens |
| T10 | Slow, uncertain incident response; no least privilege per service |
| T11 | Every compromise reaches further than it should |
| T12 | A machine reads a user's data as that user |
| T13 | Tokens for the client whose assertion was captured |

## 6. Controls

| ID | Controls |
|---|---|
| T1 | Prefer credentials with no stored shared secret: `private_key_jwt` with the key in a secret manager ([RFC 9700 §2.5](https://www.rfc-editor.org/rfc/rfc9700#section-2.5) recommends asymmetric client authentication), or the JWT bearer grant with platform-issued workload tokens, which Hydra supports through trust relationships ([[02 - Kubernetes ServiceAccount Tokens]], [[03 - CI and CD Workload Identity Federation]]). Mount secrets as files rather than environment variables, scan images and repositories, generate secrets (never choose them), and keep token lifetimes short so a leak response has less to wait out |
| T2 | Every API checks that `aud` contains its own identifier and refuses otherwise ([RFC 9700 §2.3](https://www.rfc-editor.org/rfc/rfc9700#section-2.3): the resource server "MUST refuse to serve the respective request"); each client is registered for exactly the audiences it needs, and requests one audience per token |
| T3 | Each hop authorizes the original caller, not only the immediate one: pass the caller's identity and check it, or use token exchange to get a downscoped token that names both parties ([[08 - Token Exchange]]). Hydra v26.2.0 has no RFC 8693 token exchange, so this needs a separate security token service or an application-level design |
| T4 | Validate as RFC 9068 §4 requires: exact `iss`, `aud` containing the API, signature with a pinned algorithm, `exp`, then scope. RFC 9068 also says the resource server "MUST verify that the "typ" header value is "at+jwt""; Hydra v26.2.0 issues `typ: JWT`, so that check cannot be used, and the `aud` check is what keeps ID tokens (whose `aud` is a client ID) out. At an Oathkeeper gateway, set `trusted_issuers`, `target_audience` and `required_scope` explicitly, because Oathkeeper checks `iss` and `aud` only when configured, treats `exp` as optional and never checks `typ` ([[02 - Oathkeeper Rules]]) |
| T5 | Network: the admin port gets its own Service and is reachable only from named callers (the login and consent app, provisioning automation) through a NetworkPolicy; never from application namespaces. If something must reach it broadly, put an authenticating proxy in front |
| T6 | Same isolation as T5 for `/admin/keys`; restrict who can read Hydra's database and `secrets.system`; rotate signing keys on a schedule and immediately after any suspected exposure ([[07 - Hydra JWKS and Key Rotation]]). For high-value APIs, introspect instead of validating locally: Hydra's introspection looks the token up in its own storage, so it rejects tokens it never issued (verified below) |
| T7 | Short JWT lifetimes for machine clients (minutes; Hydra's per-client `client_credentials_grant_access_token_lifespan`), opaque tokens with introspection where immediate revocation matters ([[10 - Tokens vs Sessions]]), and a leak runbook that rotates the credential, revokes outstanding tokens and waits out the remaining lifetime |
| T8 | TLS on every service-to-service connection, ideally mutual TLS with workload identities ([[04 - mTLS and SPIFFE]]); sender-constrained tokens would make sniffed tokens useless, but Hydra v26.2.0 implements neither DPoP (Demonstrating Proof of Possession) nor mTLS-bound tokens ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]) |
| T9 | Clients cache tokens until shortly before expiry (Go's `clientcredentials` does); rate limits per client at the gateway in front of the token endpoint; Hydra replicas and database capacity sized for token traffic; APIs that validate locally keep working through a short Hydra outage, which is the honest argument for JWTs |
| T10 | One client per service, named with a machine prefix (`svc-…`) so it can never collide with a user subject (also addresses T12); APIs log `client_id` and `jti` |
| T11 | `strategies.scope: exact` instead of the default wildcard matching where patterns are not needed; review registrations like firewall rules |
| T12 | Generated or prefixed client IDs; user endpoints refuse tokens whose `sub` equals their `client_id` ([[06 - Client Credentials]]) |
| T13 | Hydra rejects a reused `jti` in client assertions and requires `aud` to be its token endpoint ([[15 - API Keys and Service Credentials]]); keep assertion lifetimes short |

## 7. Detection signals

| ID | What you would see |
|---|---|
| T1 | Token requests for a client from a source address or at a time that does not match its workload (the nightly job asking at noon); token requests continuing after the workload was scaled to zero |
| T2 | API `401` responses with an audience mismatch, logged with the presented `aud` and `client_id`: a service presenting tokens minted for another API |
| T3 | Hard to see from logs that show only the immediate caller, which is why the control matters. Look for callee access patterns that do not match the caller's own function |
| T4 | Tokens accepted whose `aud` or `iss` differ from the API's expectation; this needs logging of those claims on success, not only on failure |
| T5 | Client creation or modification at Hydra outside change windows; Hydra admin access logs from unexpected source addresses |
| T6 | Tokens with a valid signature that Hydra's introspection reports inactive; `jti` values that Hydra never issued; key reads on `/admin/keys` from anyone but the operator |
| T7 | Calls that continue after the credential was rotated and the token revoked, until `exp` |
| T8 | Hard to detect directly; plaintext service ports in a mesh or network-policy audit are the leading indicator |
| T9 | Token request rate per client, Hydra latency and database load, `429` responses at the gateway |
| T10, T11 | Registration audits: clients used by more than one workload, clients with wildcard scopes or many audiences |
| T12 | Machine tokens (`sub == client_id`) on user endpoints |
| T13 | `jti_known` errors in Hydra's log for client assertions |

## 8. Residual risks

- **Bearer tokens stay bearer tokens.** Without DPoP or mTLS binding in Hydra v26.2.0, a token that leaks inside its lifetime works for whoever holds it, within its audience. Short lifetimes and audience restriction are the mitigation.
- **Local validation trades revocation for availability.** JWT access tokens keep working after revocation until `exp`. Accept that window explicitly per API, or introspect.
- **The admin port and the signing keys are the crown jewels.** Network isolation reduces who can reach them; anyone who can (an operator, the provisioning automation, a compromised component on the allowed list) can mint arbitrary tokens. That trust is accepted, and audited.
- **Chains lose the original caller.** Without token exchange, multi-hop authorization depends on application design and discipline.
- **A compromised service keeps its own powers.** No token design stops a service from misusing what it is legitimately allowed to do; least privilege per service bounds the damage.
- **Accepted by:** the platform owner, with a review date.

## Verifying the model: replay, admin abuse, forgery and the revocation gap

The script runs Ory Hydra v26.2.0 with `strategies.access_token: jwt` and two resource servers built from one small Go program. Each API has two endpoints: `/v1/data` checks only the signature (against Hydra's JWKS) and `exp`, the kind of validation found in many codebases; `/v2/data` also checks `iss`, that `aud` contains its own URL, and its scope. Files are in `demos/08-threat-models/07-m2m/`: `main.go` (Go 1.27.4, standard library only), `forge.py` (Python 3.13, standard library only), `run.sh` and `hydra.yml`.

The strict check in `main.go`:

```go
if why == "" && strict {
	switch {
	case c.Iss != issuer:
		why = "wrong issuer " + c.Iss
	case !slices.Contains(c.Aud, audience):
		why = fmt.Sprintf("audience %v does not include %s", c.Aud, audience)
	case !slices.Contains(c.Scp, scope):
		why = fmt.Sprintf("scope %v lacks %s", c.Scp, scope)
	}
}
```

`forge.py` signs a token with a private RSA key read from Hydra's admin API, using nothing but modular exponentiation (RS256 is RSASSA-PKCS1-v1_5 with SHA-256):

```python
jwk = json.load(sys.stdin)["keys"][0]
iss, sub, aud, scp = sys.argv[1:5]
now = int(time.time())
header = {"alg": "RS256", "kid": jwk["kid"], "typ": "JWT"}
claims = {"iss": iss, "sub": sub, "client_id": sub, "aud": [aud], "scp": scp.split(),
          "iat": now, "nbf": now, "exp": now + 86400 * 365, "jti": "forged-1"}
signing_input = b64u(json.dumps(header).encode()) + "." + b64u(json.dumps(claims).encode())
n, d = num(jwk["n"]), num(jwk["d"])
k = (n.bit_length() + 7) // 8
digest_info = bytes.fromhex("3031300d060960864801650304020105000420") + hashlib.sha256(signing_input.encode()).digest()
em = b"\x00\x01" + b"\xff" * (k - len(digest_info) - 3) + b"\x00" + digest_info
print(signing_input + "." + b64u(pow(int.from_bytes(em, "big"), d, n).to_bytes(k, "big")))
```

The scenario in `run.sh` (abridged; `client` registers a client and prints its generated secret, `token` runs the client credentials grant):

```bash
JOB=$(client svc-reports-job orders.read https://orders.example.com)
ORD=$(client svc-orders billing.read https://billing.example.com)
T1=$(token svc-reports-job "$JOB" orders.read https://orders.example.com)
# 2. orders forwards T1 to billing /v1 and /v2, then uses its own token
# 3. GET /admin/clients; POST /admin/clients for svc-totally-legit; GET /admin/keys/hydra.jwt.access-token | forge.py
# 4. lifespan 15 s; Mallory's token; PATCH /client_secret; POST /oauth2/revoke; introspect; sleep 15
```

> [!warning] Toy code
> The APIs fetch the JWKS on every request and the forging script exists to show what a leaked key means. Use a maintained JWT library with key caching in a real service, and never point `forge.py` at a system you do not own.

Output (Ory Hydra v26.2.0, Go 1.27.4, Python 3.13, captured 2026-11-29; a second run produced identical output apart from `exp-iat` in step 1, 3600 instead of 3599, which depends on sub-second timing):

```text
Hydra v26.2.0, go1.27.4, strategies.access_token: jwt

== 1. Ravi registers two service clients; the reports job gets a token for the orders API
  header: {"alg": "RS256", "kid": "...", "typ": "JWT"}
  claims: {"iss": "http://127.0.0.1:22310", "sub": "svc-reports-job", "client_id": "svc-reports-job", "aud": ["https://orders.example.com"], "scp": ["orders.read"], "exp-iat": 3600}
  orders  /v2 (strict):        HTTP 200  {"service":"orders","caller":"svc-reports-job"}

== 2. The orders service forwards the job's token to billing instead of using its own
  billing /v1 (signature+exp): HTTP 200  {"service":"billing","caller":"svc-reports-job"}
  billing /v2 (strict):        HTTP 401  audience [https://orders.example.com] does not include https://billing.example.com
  with its own token, /v2:     HTTP 200  {"service":"billing","caller":"svc-orders"}

== 3. Any process that can reach Hydra's admin port (no credentials sent)
  GET /admin/clients: svc-orders scope=billing.read aud=https://billing.example.com; svc-reports-job scope=orders.read aud=https://orders.example.com
  POST /admin/clients created svc-totally-legit; its token at billing /v2: HTTP 200  {"service":"billing","caller":"svc-totally-legit"}
  GET /admin/keys/hydra.jwt.access-token returns private key fields: d,p,q
  a token forged offline with that key (exp in 1 year): {"sub": "svc-forged", "aud": ["https://billing.example.com"], "scp": ["billing.read", "billing.write"], "exp-iat": 31536000}
  forged token at billing /v2: HTTP 200  {"service":"billing","caller":"svc-forged"}
  forged token at Hydra introspection: active=False

== 4. The reports job's secret leaks; Mallory gets a token (per-client token lifespan 15 s)
  Mallory's token: exp-iat=15 s; orders /v2: HTTP 200  {"service":"orders","caller":"svc-reports-job"}
  Ravi rotates the secret. Old secret now: invalid_client; new secret: token issued
  Mallory's token after rotation, orders /v2:  HTTP 200  {"service":"orders","caller":"svc-reports-job"}
  Ravi revokes it. Introspection: active=False; orders /v2: HTTP 200  {"service":"orders","caller":"svc-reports-job"}
  15 s later, orders /v2:                      HTTP 401  expired

== orders log
[orders] /v2/data -> 200 client_id=svc-reports-job aud=[https://orders.example.com] scp=[orders.read]
[orders] /v2/data -> 200 client_id=svc-reports-job aud=[https://orders.example.com] scp=[orders.read]
[orders] /v2/data -> 200 client_id=svc-reports-job aud=[https://orders.example.com] scp=[orders.read]
[orders] /v2/data -> 200 client_id=svc-reports-job aud=[https://orders.example.com] scp=[orders.read]
[orders] /v2/data -> 401 (expired)

== billing log
[billing] /v1/data -> 200 client_id=svc-reports-job aud=[https://orders.example.com] scp=[orders.read]
[billing] /v2/data -> 401 (audience [https://orders.example.com] does not include https://billing.example.com)
[billing] /v2/data -> 200 client_id=svc-orders aud=[https://billing.example.com] scp=[billing.read]
[billing] /v2/data -> 200 client_id=svc-totally-legit aud=[https://billing.example.com] scp=[billing.read billing.write]
[billing] /v2/data -> 200 client_id=svc-forged aud=[https://billing.example.com] scp=[billing.read billing.write]
```

### Reading the output

- **Step 1.** Hydra's JWT access token has `typ: JWT` (not RFC 9068's `at+jwt`), `sub` and `client_id` both equal to the client, the requested audience, the `scp` claim and a one-hour lifetime. The client IDs use a `svc-` prefix so they can never equal a Kratos identity ID (T10, T12).
- **Step 2 (T2).** The signature-only endpoint on `billing` accepted a token minted for `orders`: the signature is genuine, it has not expired, and nothing else was checked. The strict endpoint refused it on audience. With its own token, `orders` succeeded, and `billing` logged `svc-orders` as the caller, which is honest but loses the fact that the job started the chain (T3).
- **Step 3 (T5, T6).** Without sending any credential, a process that could reach the admin port listed every client with its scopes and audiences, registered a new client and used it against `billing`. It then read the access-token signing key set: the response contains the private RSA fields `d`, `p` and `q`. A token forged offline with that key, for a client that does not exist and valid for a year, passed `billing`'s strict validation, because every claim is what the API expects and the signature is real. Only Hydra's introspection called it inactive: introspection looks the token up by signature in Hydra's storage (`CoreValidator.introspectAccessToken` in `fosite/handler/oauth2/introspector.go`), and a token Hydra never issued is not there. That lookup is the detection signal for T6, and the reason high-value APIs should introspect.
- **Step 4 (T1, T7).** Rotating the secret took effect at once for new tokens: the old secret got `invalid_client`. Hydra keeps one secret per client, so this is a hard cut; plan the redeploy accordingly ([[13 - Threat Model - API Keys and Service Accounts]] covers overlap). Mallory's existing token kept working after the rotation and after Ravi revoked it, although introspection already said inactive, because `orders` validates locally. It stopped only at `exp`, here after 15 seconds; with the default lifetime it would have been an hour.

Random values: tokens, secrets and key IDs (the `kid` is masked in the output). Everything else matched across two runs.

## How it looks in Ory

| Concern | Ory v26.2.0 | Note |
|---|---|---|
| Client authentication | `client_secret_basic`, `client_secret_post`, `private_key_jwt`; JWT bearer grant (RFC 7523) through trust relationships; no `client_secret_jwt`, no mTLS | [[06 - Client Credentials]], [[15 - API Keys and Service Credentials]] |
| Client secret storage | PBKDF2 hash (default), one secret per client, `client_secret_expires_at` always 0 | No built-in expiry or overlap; see [[13 - Threat Model - API Keys and Service Accounts]] |
| Machine token | `sub` = `client_id`; no refresh token; `scope` and `audience` granted only when requested and registered | Always request both |
| JWT access tokens | `typ: JWT`, `scp` claim, RS256 by default; key set `hydra.jwt.access-token` published in the public JWKS with the ID-token keys | Check `aud` and `iss`; `typ` cannot distinguish token kinds |
| Introspection | `POST /admin/oauth2/introspect` on the admin port; looks the token up in storage, so revoked and never-issued tokens are inactive | Strongest check, costs a call per request |
| Revocation | `POST /oauth2/revoke` by the owning client; immediate for introspection, invisible to local validators | Short lifetimes for JWTs |
| Admin API | No authentication; includes `/admin/clients` and `/admin/keys`, and `GET /admin/keys/{set}` returns private key material (verified above) | Isolate it with network policy |
| Per-client lifetimes | `PUT /admin/clients/{id}/lifespans`, e.g. `client_credentials_grant_access_token_lifespan` | Minutes for machine clients |
| Token exchange, DPoP, mTLS-bound tokens | Not implemented | Residual risks T3, T8 |

**Oathkeeper as the validating gateway.** If Oathkeeper validates machine tokens at the edge of each API (its `jwt` authenticator, or `oauth2_introspection` for opaque tokens), the T4 controls must be written into the rule: `trusted_issuers`, `target_audience` and `required_scope` are opt-in, `exp` is optional and `typ` is never checked ([[02 - Oathkeeper Rules]], [[08 - API Gateway Authorization]]). An Oathkeeper rule without them is the `/v1/data` endpoint from the run.

**Keto for per-service permissions.** When scopes become too coarse ("which tenants may `orders` bill?"), model service permissions as relationships in Keto and check them per request ([[07 - Fine-Grained Permissions with Keto]]). Keto's own write API then becomes another admin surface to isolate.

## In the homelab

If the capstone gives its machine clients (a backup job, CI deployments) Hydra client-credentials registrations, this model applies to them, and the homelab runs everything in one MicroK8s cluster. Three points from this model then apply directly, and each is a decision for you when the capstone is built: whether services authenticate with `private_key_jwt` or the JWT bearer grant with Kubernetes service account tokens ([[02 - Kubernetes ServiceAccount Tokens]] lays out the options); whether APIs use opaque tokens with introspection or short JWTs; and the NetworkPolicy that keeps Hydra's admin port away from application namespaces. The last one is not optional: step 3 shows what any pod could do otherwise.

## Security review checklist

- [ ] One client per service, with generated or prefixed IDs, exactly the scopes and audiences it needs, and `strategies.scope: exact` unless wildcards are deliberate.
- [ ] No hand-chosen secrets; `private_key_jwt` or workload identity for anything important.
- [ ] Secrets mounted as files, not environment variables; images and repositories scanned.
- [ ] Every API checks `iss`, `aud`, signature with a pinned algorithm, `exp` and scope; ID tokens are rejected.
- [ ] Machine access-token lifetimes are minutes, set per client.
- [ ] High-value APIs introspect.
- [ ] Hydra's admin port has its own Service and a NetworkPolicy admitting only named callers; key reads and client changes are logged and alerted.
- [ ] Service-to-service traffic uses TLS, preferably mutual TLS.
- [ ] Multi-hop calls authorize the original caller, or use a token exchange service.
- [ ] Clients cache tokens; token endpoint rate and latency are monitored.
- [ ] A leak runbook exists: rotate, revoke, wait out the lifetime, review logs by `client_id`.

## Key takeaways

- In machine-to-machine systems the attacker is usually a compromised service or a leaked static credential, not someone outside.
- Audience is the control that keeps a token at the API it was minted for. A signature-only validator accepts a token meant for any other service.
- Hydra's admin API is a token mint: it creates clients and returns the private signing keys, without authentication. Its network isolation is the most important control in this model.
- A forged token with a real key passes every local check; only introspection, which looks the token up in Hydra's storage, tells it apart.
- Rotating a client secret stops new tokens at once, and revocation reaches introspection at once, but locally validated JWTs keep working until `exp`. Keep machine-token lifetimes short.
- Call chains lose the original caller unless you pass and check it; Hydra has no token exchange.
- Hydra v26.2.0 has no sender-constrained tokens, so bearer-token risk is residual; TLS everywhere and short lifetimes bound it.

## Common misconceptions

- **"Internal traffic is trusted."** The cluster contains many trust domains. A compromised pod is inside it, and so is every dependency of every service.
- **"Checking the signature validates the token."** It proves who issued it, not who it is for or whether it is still wanted. `aud`, `iss` and `exp` are separate checks.
- **"Rotating the secret ends the incident."** It stops new tokens; existing JWTs keep working until they expire.
- **"Revoking the token at Hydra ends the incident."** Only for APIs that introspect.
- **"The admin API only manages clients."** It also returns private signing keys and introspects tokens; reaching it is equivalent to being the authorization server.
- **"Forwarding the caller's token is delegation."** It is replay. Delegation needs a new token that the authorization server issued for the next hop.

## Self-check questions

1. Why did `billing /v1` accept the job's token in step 2, and which single check made `/v2` refuse it?
2. What could a process do in step 3 without any credential, and which control prevents all of it?
3. Why did the forged token pass `/v2` but fail introspection?
4. After the secret rotation and the revocation in step 4, why did `orders` still return 200, and what would have stopped it sooner?
5. RFC 9068 tells resource servers to require `typ: at+jwt`. Why does that not work with Hydra v26.2.0, and what keeps ID tokens out instead?
6. `orders` calls `billing` with its own token for every request it serves. What is the risk, and what are two ways to address it?

> [!success]- Answers
> 1. `/v1` checks only the signature and `exp`, and both were valid: the token was genuinely issued by Hydra. `/v2` checked that `aud` contains `https://billing.example.com`; the token's audience was only `https://orders.example.com`.
> 2. List every client with its scopes and audiences, register a new client and get tokens for any API, and read the private signing key to forge tokens offline. Network isolation of the admin port (its own Service, a NetworkPolicy admitting only named callers) prevents all of it, because the API itself has no authentication.
> 3. It was signed with Hydra's real key and carried exactly the claims `/v2` expects. Introspection looks the token's signature up in Hydra's storage; Hydra never issued it, so there is no record and the result is inactive.
> 4. `orders` validates JWTs locally and never asks Hydra, so neither the rotation nor the revocation reached it. A shorter token lifetime would have stopped it sooner, and introspection would have stopped it immediately after the revocation.
> 5. Hydra v26.2.0 issues JWT access tokens with `typ: JWT`, so requiring `at+jwt` would reject every legitimate token. ID tokens are signed with keys from the same JWKS, but their `aud` is a client ID, so an exact `aud` check against the API's identifier rejects them.
> 6. Privilege laundering: any caller of `orders` reaches `billing` data through it, and `billing` cannot tell who started the request. Address it by passing the original caller's identity and authorizing it at each hop, or by token exchange through a security token service that issues a downscoped token naming both parties.

## Exercises

1. Add a third endpoint `/v3/data` to `main.go` that introspects at Hydra instead of validating locally, and rerun steps 3 and 4 against it. Which attacks does it stop, and what does it cost per request?
2. Create a second key in `hydra.jwt.access-token` with `POST /admin/keys/hydra.jwt.access-token`, delete the old one, and replay the forged token from step 3. What happens, and how long would a real API with a JWKS cache keep accepting it?
3. Register an Oathkeeper `jwt` authenticator rule in front of `billing` without `target_audience` and confirm it behaves like `/v1`; then add `target_audience` and `trusted_issuers`. Use [[Lab 11 - Protecting an API with Oathkeeper]] as the base.
4. Write the leak runbook for `svc-reports-job` as five numbered steps, with the exact Hydra admin calls, and test it against the demo.
5. Draw the call chain job → orders → billing with token exchange through the toy security token service from [[08 - Token Exchange]], and mark which party each token names.

## What changed in your mental model?

Before: service-to-service auth is solved once each service gets an OAuth token and checks signatures. After: the token design is only as good as three things around it: what each API checks (audience above all), who can reach the authorization server's admin surface (which can mint clients and hand out signing keys), and how long a leaked token stays useful when validation is local. The likeliest attacker is already inside, so the boundaries between services, and between services and Hydra's admin port, matter as much as the boundary to the internet.

## Can you explain this to a teammate?

A teammate says "our internal APIs verify the JWT signature, so we're fine". In two minutes, using steps 2 and 3, explain the two ways a token with a valid signature can still be wrong for that API, and what each API and the platform must add. A good explanation covers audience restriction, the admin port as a source of both new clients and private keys, introspection as the only check that knows which tokens Hydra really issued, and short lifetimes.

## Red-team this design

> All internal services share one Hydra client, `internal-services`, registered for scope `*` and audiences of every API, so that new services work without a ticket. Its secret is in a ConfigMap that every namespace mounts. Access tokens are JWTs with Hydra's default one-hour lifetime, validated with a shared library that checks the signature and `exp`. Hydra runs in the `identity` namespace with a single Service exposing ports 4444 and 4445; there are no NetworkPolicies. When a service needs to call another on behalf of its caller, it forwards the caller's token. The incident runbook for a leaked secret says "rotate the secret".

What can go wrong?

> [!success]- Discussion
> - **One shared client:** no attribution (T10), no least privilege, and a leak from any service is a leak for all (T1, T11).
> - **Scope `*` and every audience:** every token works everywhere; audience checks, even if added, would pass.
> - **Secret in a ConfigMap mounted everywhere:** ConfigMaps are not for secrets, and every pod in every namespace holds the credential.
> - **Signature and `exp` only:** replay across services and ID-token acceptance (T2, T4).
> - **One Service with 4445, no NetworkPolicies:** any pod can create clients and read the private signing keys (T5, T6). Forged tokens would be accepted everywhere and only introspection would notice.
> - **Forwarding the caller's token:** replay dressed up as delegation; with every audience on every token, nothing even refuses it (T2, T3).
> - **Runbook "rotate the secret":** stolen JWTs keep working for up to an hour (T7), and the rotation breaks every service at once because they all share it. Rotate, revoke, wait out lifetimes, and have one client per service so rotation is local.

## Common interview and system-design question

*"How should microservices authenticate to each other, and how would you threat-model it?"* A strong answer starts with identity per service (one client each, no shared secrets, ideally workload identity or `private_key_jwt`), short-lived audience-restricted tokens from a central authorization server, and strict validation at every API (`iss`, `aud`, signature with a pinned algorithm, `exp`, scope). It names the inside attacker, draws boundaries between services and around the authorization server's admin plane, and covers replay, confused deputies in call chains (token exchange or passing the original caller), key theft, the revocation gap of local JWT validation versus introspection, and transport security up to mutual TLS. It closes with detection (audience-mismatch logs, unexpected token requests, unknown `jti` values) and honest residual risks such as bearer tokens without sender constraint.

## What to build next

Do exercise 1, then exercise 2: introspection and key rotation are the two levers against forged and stolen tokens, and seeing their costs makes the trade-off concrete. Then continue with [[08 - Threat Model - Enterprise SAML Federation]].

**Next:** [[08 - Threat Model - Enterprise SAML Federation]]
