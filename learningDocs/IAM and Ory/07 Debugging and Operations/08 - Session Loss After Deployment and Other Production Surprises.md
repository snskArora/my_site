#iam-ory #ops #kratos

# Session loss after deployment and other production surprises

> [!abstract] What you will learn
> - Where each piece of Ory's session state lives (the browser cookie, the database row, the flow, the secret that encrypts the cookie), and which deploy mistakes break which piece.
> - Why users get logged out "at random" when replicas disagree on `secrets.cookie`, or keep their own database, and how to recognise the alternating 200/401 pattern.
> - The three-deploy rotation procedure for Kratos and Hydra secrets, and why a one-step rotation during a rolling update logs people out.
> - What else rides on `secrets.cookie`: Kratos recovery and verification tokens, Hydra's login and consent CSRF (cross-site request forgery) cookies.
> - How TLS (Transport Layer Security) termination at a proxy interacts with `Secure` cookies, `base_url`, Hydra's issuer and `X-Forwarded-Proto`.
> - A reproduction with two Kratos replicas and two Hydra replicas behind a small round-robin proxy, and how this applies to the homelab's Cloudflare tunnel and Envoy Gateway.

## The problem

The staging environment worked for weeks. Then the team deployed to production with three replicas, and support tickets arrived: "I keep getting logged out", "the login form says CSRF error every other time", "password reset link says invalid". Nobody changed the identity code. What changed was the deployment: more replicas, a proxy terminating TLS, a secrets manager, a rolling update.

Identity systems are unusually sensitive to deployment shape because a session is split across several places: an encrypted cookie in the browser, a row in a database, a secret on each server that can read the cookie, and a URL that the cookie is scoped to. Every replica must agree about all of them, at every moment of a rolling update. This chapter shows each way that agreement breaks, reproduces it, and gives the procedure that keeps it intact. [[07 - The Usual Suspects]] covered the failures you meet on the first day; these are the ones you meet on the first deploy. Running Ory on Kubernetes in general is the subject of [[09 - Running Ory on Kubernetes]].

## Where the state lives

```mermaid
flowchart LR
    subgraph Browser
      C1["ory_kratos_session cookie (encrypted and signed with secrets.cookie)"]
      C2["csrf_token_... cookie"]
    end
    subgraph Proxy["Proxy or load balancer (terminates TLS)"]
    end
    subgraph Replicas["Kratos replicas"]
      A["Replica A: secrets.cookie list, base_url"]
      B["Replica B: secrets.cookie list, base_url"]
    end
    DB[("Database: sessions, flows, identities, recovery tokens (HMAC with secrets.cookie)")]
    Browser -->|"HTTPS"| Proxy
    Proxy -->|"HTTP plus X-Forwarded-Proto"| A
    Proxy -->|"HTTP plus X-Forwarded-Proto"| B
    A --> DB
    B --> DB
```

| State | Where | Written by | Every replica must have |
|---|---|---|---|
| Session cookie `ory_kratos_session` | Browser | The replica that created or refreshed the session | A `secrets.cookie` list that contains the secret it was encoded with |
| Session record (token, expiry, identity, devices) | Database | Any replica | The same database |
| Self-service flows (login, registration, recovery and others) | Database | The replica that started the flow | The same database |
| Recovery and verification tokens, one-time codes | Database, stored as an HMAC (hash-based message authentication code) keyed with `secrets.cookie` | The replica that created them | The secret that was first in the list when they were created |
| OpenID Connect (OIDC) provider tokens of linked accounts | Database, encrypted with `secrets.cipher` when `ciphers.algorithm` is `aes` or `xchacha20-poly1305` (default `noop`, which only hex-encodes) | Any replica | The cipher secret they were encrypted with |
| Hydra login, consent and session cookies | Browser, encrypted with Hydra's `secrets.cookie` (defaults to `secrets.system`) | The Hydra replica that set them | The same cookie secret |
| Hydra tokens, flows, JWK private keys | Database, encrypted or signed with `secrets.system` | Any Hydra replica | The same system secret |

Sources: Kratos `CookieManager` in `driver/registry_default.go` builds the session cookie store from every secret in `SecretsSession`, using each secret as the signing key and its SHA-256 as the encryption key; `SecretsSession` in `driver/config/config.go` falls back to `secrets.default` and, if that is empty too, to a random UUID generated at startup; `hmacValue` in `persistence/sql/persister_hmac.go` keys token HMACs with the first secret, and `UseRecoveryToken` in `persistence/sql/persister_recovery.go` tries every secret in the list; `cipher/chacha20.go` tries every cipher secret when decrypting. Hydra's secret descriptions are in `spec/config.json`: `secrets.system` "is used to encrypt sensitive data using AES-GCM (256 bit) and validate HMAC signatures. The first item in the list is used for signing and encryption. The whole list is used for verifying signatures and decryption", and `secrets.cookie` "Defaults to secrets.system".

The rule that follows: **the first secret in each list encodes, every secret in the list decodes**. Kratos's schema says the same about `secrets.cookie`: "The first secret in the array is used for encrypting cookies while all other keys are used to decrypt older cookies that were signed with that old secret."

## Secrets rotation without logging everyone out

Because encoding uses only the first entry and decoding accepts any entry, a safe rotation from secret `A` to secret `B` needs three deploys:

| Deploy | List on every replica | What it achieves |
|---|---|---|
| 1 | `[A, B]` | Every replica can now decode `B`. Nothing is encoded with `B` yet |
| 2 | `[B, A]` | New cookies and tokens use `B`. Old ones still decode with `A` |
| 3 (after the waiting period) | `[B]` | `A` is retired. Anything still encoded with `A` stops working |

The waiting period before deploy 3 is set by the longest-lived thing encoded with `A`: for Kratos session cookies, the session lifespan (`session.lifespan`, 24 hours by default), because a cookie is not re-encoded just because it was read (scenario R5 below); for recovery and verification links, their own lifespans.

Skipping deploy 1 is the classic mistake. During a rolling update from `[A]` to `[B, A]`, the new replicas immediately encode with `B`, and the old replicas, still on `[A]`, cannot read those cookies:

```mermaid
sequenceDiagram
    participant Br as Asha's browser
    participant LB as Load balancer
    participant New as Replica B (new: [B, A])
    participant Old as Replica A (old: [A])
    Br->>LB: POST login
    LB->>New: forwards
    New-->>Br: Set-Cookie ory_kratos_session (encoded with B)
    Br->>LB: GET /sessions/whoami
    LB->>Old: forwards
    Old-->>Br: 401, cannot decode a cookie made with B
    Br->>LB: GET /sessions/whoami
    LB->>New: forwards
    New-->>Br: 200
    Note over Br,Old: Every login during the rollout flaps until the last old replica is gone
```

> [!danger] Production-critical: never let replicas invent their own secrets
> If `secrets.cookie` and `secrets.default` are both empty, each Kratos process generates a random secret at startup (`SecretsDefault` in `driver/config/config.go`). With more than one replica, users are logged out whenever the load balancer switches replicas; with one replica, every restart logs everyone out. Hydra's schema says of `secrets.system`: "If none is provided, one will be generated." Always set every secret explicitly, from one source (a Kubernetes Secret or a secrets manager), identical on every replica.

## Proxies and TLS termination

Most deployments terminate TLS at a proxy (an ingress controller, Envoy Gateway, a cloud load balancer, a Cloudflare tunnel) and talk plain HTTP to Ory. Four things then have to line up.

**`Secure` cookies.** Outside dev mode Kratos marks its cookies `Secure` (`CookieSecure` and `SessionCookieSecure` default to "not dev mode" in `driver/config/config.go`), and Hydra marks its cookies `Secure` whenever it is not in dev mode. A browser refuses to store a `Secure` cookie received over plain HTTP and never sends one over plain HTTP, except on `localhost`, which browsers treat as a secure context ([[03 - Cookies in Depth]] shows this in Chrome). So any path where a user reaches Kratos over plain HTTP, including a proxy port that serves HTTP without redirecting, looks like a logout. Test staging on a hostname other than `localhost` or `127.0.0.1`, or the problem stays hidden until production.

**`base_url`.** Kratos builds every URL it hands out (flow `action` URLs, redirects, links in emails) from `serve.public.base_url`. If it is unset, it falls back to `http` or `https` (depending on dev mode and TLS) plus `serve.public.host` and port, and when the host is `0.0.0.0` or empty, to the machine's hostname (`Serve` in `oryx/configx/serve.go`). In Kubernetes that is the pod name. Kratos does not derive these URLs from `X-Forwarded-Host` or `X-Forwarded-Proto`. Always set `base_url` to the public URL users see.

**Hydra's issuer.** Outside dev mode Hydra refuses to start with an `http` issuer: "Scheme from configuration key `urls.self.issuer` must be `https` when `dev` is `false`" (captured in [[10 - Hydra Configuration, Database and Deployment]]). Set `urls.self.issuer` to the public HTTPS URL. If you later change it, every client and API that validates `iss` must change at the same moment ([[07 - The Usual Suspects]], scenario T3).

**TLS enforcement in Hydra.** Hydra has a setting that looks made for this: `serve.tls.allow_termination_from` (or per listener, `serve.public.tls.allow_termination_from`), a list of address ranges from which Hydra would accept plain HTTP carrying `X-Forwarded-Proto: https`. In v26.2.0 it has no practical effect. The check that reads it (`EnforceTLSRequests` in `oryx/tlsx/termination.go`) is installed only when Hydra's own TLS listener is enabled (`cmd/server/handler.go`), and that listener then speaks only TLS (`ServeTLS` in `serve`, same file). Every request that reaches the check is already TLS and passes, and a plain-HTTP request is refused by Go's HTTP server with `400 Bad Request` before Hydra sees it. The capture below shows both. With TLS disabled, Hydra serves HTTP and logs "HTTPS is disabled. Please ensure that your proxy is configured to provide HTTPS, and that it redirects HTTP to HTTPS." ([[06 - Reading Ory Logs and Errors]]). Behind a TLS-terminating proxy, leave Hydra's TLS off and make sure the proxy is the only way in.

`hydra-tls.sh` in `demos/07-ops/08-session-loss/` starts Hydra without `--dev`, with `serve.public.tls.enabled: true` (Hydra generates a self-signed certificate) and `allow_termination_from: [127.0.0.0/8]`, and sends three requests from `127.0.0.1`. Output (Hydra v26.2.0, curl 8.14.1, captured 2026-12-04; two consecutive runs were identical):

```text
Hydra v26.2.0 without --dev, serve.public.tls.enabled: true, allow_termination_from: [127.0.0.0/8]

== plain HTTP from 127.0.0.1 (inside the allowed range) with X-Forwarded-Proto: https
   HTTP/1.0 400 Bad Request
   Client sent an HTTP request to an HTTPS server.
== HTTPS with X-Forwarded-Proto: http
   HTTP 200
== HTTPS without X-Forwarded-Proto
   HTTP 200

== Hydra's log
   lines from EnforceTLSRequests ("Could not serve http connection"): 0
   http: TLS handshake error from 127.0.0.1:<port>: client sent an HTTP request to an HTTPS server
```

Reading the output: the plain-HTTP request came from inside the allowed range with the right header and was still refused, by Go's TLS listener rather than by Hydra, with a 400. The two HTTPS requests passed whatever `X-Forwarded-Proto` said, and the middleware never logged a rejection. The 502 "can not serve request over insecure http" that `EnforceTLSRequests` can write is unreachable on a TCP listener in this version.

> [!warning] Trap: client IP headers
> Behind a proxy, Kratos records session device IPs from client-supplied headers such as `True-Client-IP` and `X-Forwarded-For` without a trusted-proxy check ([[05 - Sessions, Cookies and Tokens in Kratos]]). Make the proxy overwrite those headers on every request, or the device list shows whatever the client claims.

## Seeing it: replicas, secrets, rotation and TLS

The demo runs two Kratos replicas, A and B, sharing one SQLite database, behind a tiny Go reverse proxy that alternates between them, adds `X-Forwarded-*` headers, reports which replica answered in an `X-Backend` response header, and also listens on TLS with an in-memory self-signed certificate. A test-only `X-Pin-Backend` header lets the script choose which replica handles a request, so that it can decide who issues a cookie. curl plays the browser, with a cookie jar and `--resolve` to map `auth.example.com` to `127.0.0.1`. For the `Secure` cookie scenarios this matters: curl, like browsers, refuses to store a `Secure` cookie received over plain HTTP from a non-loopback host name.

The proxy, `lb/main.go` (Go 1.27.4, standard library only, abridged; full file in `demos/07-ops/08-session-loss/`):

```go
pool = append(pool, backend{name, &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
	r.SetURL(u)
	r.SetXForwarded()
	r.Out.Host = r.In.Host
}}})
// ...
h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
	b := pool[(n.Add(1)-1)%uint64(len(pool))]
	if pin := r.Header.Get("X-Pin-Backend"); pin != "" {
		for _, p := range pool {
			if p.name == pin {
				b = p
			}
		}
	}
	w.Header().Set("X-Backend", b.name)
	b.proxy.ServeHTTP(w, r)
})
```

> [!warning] Toy code
> The proxy trusts any `X-Pin-Backend` header and generates a throwaway certificate on every start. It exists only to make replica behaviour visible.

The Kratos base configuration uses a shared SQLite file (`dsn: sqlite://./tmp.kratos.db?_fk=true&mode=rwc`), `base_url: http://auth.example.com:22630/`, password registration with a `session` hook, and recovery by link. The secrets come from overlay files:

```yaml
# secrets-A.yml (secrets-B.yml is the same with B)
secrets:
  cookie: ["cookie-secret-A-0123456789abcdef"]
  cipher: ["u21-demo-cipher-secret-32-chars!"]
# secrets-A-B.yml: cookie: [A, B]    secrets-B-A.yml: cookie: [B, A]
# secrets-none.yml: only the cipher secret, no cookie secret
# dsn-memory.yml
dsn: memory
```

`run.sh` migrates the database once, then for each scenario starts both replicas with their overlays (`kratos serve --dev`, or without `--dev` for R6 and R7), registers a user through a browser flow, and calls `GET /sessions/whoami` through the proxy several times, printing `replica:status` for each call and `(Set-Cookie)` if Kratos re-issued the session cookie. For R5 it also creates two recovery links through the admin API (`POST /admin/recovery/link`) before the rotation and opens them afterwards: success redirects to the settings UI, failure to the recovery UI.

Output (Kratos built from the v26.2.0 tag with `-tags sqlite`, curl 8.14.1, Go 1.27.4, captured 2026-11-29). Two consecutive runs differed only in the cookie's `Expires` timestamp:

```text
Kratos master (built from the v26.2.0 tag), two replicas A and B behind a round-robin proxy, shared SQLite database

== R1. Same secrets.cookie on both replicas
   registration of r1@example.com via B: HTTP 200
   whoami : A:200 B:200 A:200 B:200 A:200 B:200

== R2. No secrets.cookie (and no secrets.default) on either replica
   registration of r2@example.com via A: HTTP 200
   whoami : A:200 B:401 A:200 B:401 A:200 B:401

== R3. Each replica with its own database (dsn: memory), same secrets
   registration of r3@example.com via B: HTTP 404 Unable to locate the resource
   registration of r3@example.com via A: HTTP 200
   whoami : A:200 B:401 A:200 B:401 A:200 B:401

== R4. Rotation done in one step during a rolling deploy: A still has [A], B already has [B, A]
   registration of r4a@example.com via A: HTTP 200
   whoami (session issued by A): A:200 B:200 A:200 B:200
   registration of r4b@example.com via B: HTTP 200
   whoami (session issued by B): A:401 B:200 A:401 B:200

== R5. Rotation in three deploys: [A, B] everywhere, then [B, A], then [B]
   registration of r5old@example.com via A: HTTP 200
   before rotation: session r5old and two recovery links created with secrets.cookie [A]
   -- deploy 1: [A, B]
   whoami (old session): A:200 B:200
   -- deploy 2: [B, A]
   whoami (old session): A:200 B:200
   registration of r5new@example.com via A: HTTP 200
   whoami (new session): A:200 B:200
   recovery link 1: redirected to http://app.example.com:22639/settings
   -- deploy 3: [B]
   whoami (old session): A:401 B:401
   whoami (new session): A:200 B:200
   recovery link 2: redirected to http://app.example.com:22639/recovery

== R6. Production mode (Secure cookies) behind the proxy's TLS listener, base_url https://auth.example.com:22631/
   registration of r6@example.com via B: HTTP 200
   session cookie attributes:  Path=/; Expires=Mon, 30 Nov 2026 10:26:38 GMT; Max-Age=86399; HttpOnly; Secure; SameSite=Lax
   whoami over https: A:200 B:200
   whoami same cookie jar, plain http port of the same proxy: A:401 B:401
   -- replica A reached directly over plain http as auth.example.com:22632 (no TLS anywhere)
   registration of r6b@example.com via no proxy: HTTP 403 security_csrf_violation the request was rejected to protect you from Cross-Site-Request-Forgery Please retry the flow and optionally clear your cookies. The request was rejected to prote
   cookie jar after registration: 0 ory_kratos_session entries
   whoami direct http: direct:401

== R7. Production mode, base_url left unset, reached through the proxy's TLS listener as auth.example.com
   flow ui.action: https://127.0.0.1:22632/self-service/registration
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

**R1, the healthy baseline.** The registration flow was fetched from one replica and submitted to the other, and every `whoami` succeeded on both. Shared database plus identical secrets means any replica can serve any request. This is the shape to aim for.

**R2, no cookie secret.** Registration on A succeeded, and then the pattern every on-call engineer should recognise: `A:200 B:401 A:200 B:401`. Each replica generated its own random secret at startup, so B cannot decode A's cookie. Users experience it as being logged out on some clicks and logged in on others. With sticky sessions at the load balancer the pattern disappears until a pod restarts, which makes it worse, not better.

**R3, a database per replica.** The first registration failed outright: the flow was created on A and the form was submitted to B, which had never heard of it, so B answered 404 "Unable to locate the resource". After pinning both steps to A, the session existed only in A's memory, and B returned 401 every time. The same pattern as R2, with a different cause; R3 shows up in flows (404, `self_service_flow_expired`, CSRF errors), R2 only in sessions. `dsn: memory` is for tests only; [[10 - Databases, Migrations and Backups]] covers the real database.

**R4, one-step rotation during a rolling update.** A session created by A (encoded with `A`) worked everywhere, because B's list `[B, A]` still contains `A`. A session created by B (encoded with `B`) failed on A, which only knows `[A]`. During a real rollout this hits every user who logs in while old and new pods coexist, and it stops by itself when the rollout finishes, which is why it is so often misdiagnosed as a transient network problem.

**R5, the three-deploy rotation.**
- Deploys 1 (`[A, B]`) and 2 (`[B, A]`) kept the old session working on both replicas, and a session created after deploy 2 worked too.
- No `whoami` response carried `Set-Cookie`. Kratos did not re-encode the old cookie with the new secret when it read it. Old cookies stay encoded with `A` until they expire or the session is refreshed.
- After deploy 3 (`[B]`), the old session was dead on both replicas and the new one fine. That is the expected end state, and the reason for the waiting period.
- The first recovery link, created under `[A]` and opened after deploy 2, worked. The second, opened after deploy 3, was rejected and sent to the recovery UI: Kratos stores recovery tokens as an HMAC keyed with `secrets.cookie`, so retiring a cookie secret also invalidates every outstanding recovery and verification link and code made with it. Wait at least as long as the longest of those lifespans before deploy 3.

**R6, TLS termination and `Secure` cookies.**
- Without `--dev`, the session cookie came back with `Secure`. Through the proxy's TLS listener, both replicas accepted it.
- The same cookie jar sent nothing to the proxy's plain-HTTP port, so both replicas answered 401: a user who follows an `http://` link, or types the host without `https`, appears logged out. The fix is at the proxy: redirect HTTP to HTTPS, and send HSTS (HTTP Strict Transport Security, RFC 6797) so the browser never tries plain HTTP again.
- Reaching a production-mode replica directly over plain HTTP was worse: the anti-CSRF cookie is `Secure` too, so it was never stored, and the registration form failed with 403 `security_csrf_violation`. A staging environment without TLS and without `--dev` fails exactly like this.

**R7, `base_url` left unset.** The request came in through the proxy as `https://auth.example.com:22631`, yet Kratos told the browser to post the form to `https://127.0.0.1:22632/self-service/registration`, built from its own listen address. Kratos ignored the `X-Forwarded-Host` and `X-Forwarded-Proto` headers the proxy sent. In a cluster with `host: 0.0.0.0` the host part would be the pod's hostname. Browsers would post to an address they cannot reach, or to a different origin, where the cookies are missing.

### Hydra: the cookie secret during a login flow

Hydra keeps less in cookies, but its login and consent flows bind the browser with CSRF cookies encrypted with `secrets.cookie`. `hydra.sh` runs two Hydra replicas on one SQLite database with the same `secrets.system`, starts an authorization request on replica A, accepts the login through the admin API, and sends the browser's return trip (with the `login_verifier`) to replica B:

Output (Hydra v26.2.0, captured 2026-11-29; two consecutive runs were identical):

```text
Hydra v26.2.0, two replicas, shared SQLite database, same secrets.system

== HY1. Both replicas with secrets.cookie [A]
   1. /oauth2/auth at A -> http://app.example.com:22639/login; cookies set: ory_hydra_login_csrf_dev_<suffix> 
   2. login accepted through the admin API
   3. browser returns with the login_verifier, served by B: HTTP 302 -> http://app.example.com:22639/consent

== HY2. Replica B restarted with its own secrets.cookie [B]
   1. /oauth2/auth at A -> http://app.example.com:22639/login; cookies set: ory_hydra_login_csrf_dev_<suffix> 
   2. login accepted through the admin API
   3. browser returns with the login_verifier, served by B: HTTP 303 -> https://app.example.com/callback
      error = request_forbidden
      error_description = The request is not allowed. CSRF session cookie could not be decoded.
   B's log: error An error occurred | request_forbidden | CSRF session cookie could not be decoded. |
```

With matching cookie secrets, B continued the flow to the consent UI. With different ones, B could not decode the CSRF cookie that A had set, and the user landed back at the application with `error=request_forbidden` and "CSRF session cookie could not be decoded." From the application's side, this looks like a broken login that works on retry about half the time. (The cookie name ends in `_dev` because the demo runs Hydra with `--dev`.)

A mismatch in `secrets.system` is more severe, because it also covers the database. [[10 - Hydra Configuration, Database and Deployment]] captured it against PostgreSQL: a token issued by an instance with a different system secret was `active=False` when introspected by the others and vice versa, and that instance's JWKS (JSON Web Key Set) endpoint returned HTTP 500, because it could not decrypt the signing keys stored by the others. Listing the new secret first and keeping the old one (`SECRETS_SYSTEM="<new>,<old>"`) restored all three. Rotate `secrets.system` with the same three-deploy procedure. Signing keys stored in the database are a separate rotation ([[07 - Hydra JWKS and Key Rotation]]).

## How it looks in Ory

| Setting (v26.2.0) | Kratos | Hydra | Production rule |
|---|---|---|---|
| Cookie secret | `secrets.cookie` (falls back to `secrets.default`, then to a random value per process) | `secrets.cookie` (falls back to `secrets.system`) | Set explicitly, identical on all replicas, rotate in three deploys |
| Data secret | `secrets.cipher` (exactly 32 characters; only used if `ciphers.algorithm` is `aes` or `xchacha20-poly1305`) | `secrets.system` (at least 16 characters) | Same; for Hydra a mismatch breaks tokens and JWKS |
| Database | `dsn`, shared by all replicas | `dsn`, shared by all replicas | Never `memory` outside tests |
| Public URL | `serve.public.base_url` | `urls.self.issuer` (and `urls.self.public`) | The public HTTPS URL; never rely on the fallback |
| Dev mode | `--dev`: cookies not `Secure`, warnings | `--dev`: `http` issuer allowed, cookie names end in `_dev`, cookies not `Secure` | Never in production; staging should run without it, behind real TLS |
| TLS behind a proxy | No forwarded-header handling for URLs | Hydra's own TLS off; `allow_termination_from` has no practical effect in v26.2.0 | Terminate at the proxy, redirect HTTP to HTTPS, send HSTS |
| Session cookie lifetime | `session.lifespan` (24h default), cookie `Max-Age` equal to it when persistent | `remember_for` per login | Minimum waiting period before removing an old cookie secret |

> [!info] Standard versus implementation
> `Secure` cookie handling (refusing to store them from plain HTTP, never sending them over it) and HSTS are browser behaviour from the cookie specification and RFC 6797. Everything else in the table, including list order semantics, fallbacks and which tokens depend on which secret, is Ory's implementation in v26.2.0.

## In the homelab

Two paths lead into the homelab, and the capstone's Kratos and Hydra will sit behind both:

- **Public hostnames go through the Cloudflare tunnel straight to in-cluster services over plain HTTP.** `infrastructure/iac/cloudflare/Pulumi.lab.yaml` maps, for example, `airflow.sanskararora.in` to `http://airflow-api-server.airflow.svc.cluster.local:8080` and `grafana.sanskararora.in` to `http://grafana.monitoring.svc.cluster.local:80`. TLS ends at Cloudflare's edge, and the pod receives HTTP from `cloudflared`, bypassing Envoy Gateway.
- **LAN hostnames under `*.lab.sanskararora.in` go through Envoy Gateway**, which terminates TLS on its `https` listener and redirects port 80 to HTTPS (`lab-https-redirect` in `infrastructure/configs/envoy-gateway-setup.yaml`).

What this means for Ory there:

1. Run Kratos and Hydra without `--dev` and set `serve.public.base_url` and `urls.self.issuer` to the public HTTPS URL explicitly. Through the tunnel the pod only ever sees HTTP, and R7 shows what Kratos does with no `base_url`.
2. Plain HTTP must never reach the login pages. A read-only check on 2026-11-29 found that `http://airflow.sanskararora.in/` answers `200 OK` without redirecting, and neither `https://sanskararora.in` nor `https://airflow.sanskararora.in` sends a `Strict-Transport-Security` header, although the comment in `envoy-gateway-setup.yaml` says "Browsers already force HTTPS here (HSTS includeSubDomains on sanskararora.in)". If the auth hostname behaves like that, R6 happens to every user who types the address without `https://`. Enabling Cloudflare's HTTP-to-HTTPS redirect and HSTS for the zone is an action for you; this book does not change the homelab.
3. One Kratos has one `base_url`. If the same Kratos must serve both a LAN name and a public name, cookies, CSRF and redirects will break for whichever name is not the `base_url` ([[07 - The Usual Suspects]], B7). Choosing one public auth hostname for both paths, or separate deployments, is a capstone decision for you ([[02 - Capstone Architecture Options and Trust Boundaries]]).
4. Keep the secrets in one Kubernetes Secret that every replica mounts, so a rolling update can never mix lists by accident, and follow the three-deploy rotation.

> [!question] Verify against current documentation
> Which `X-Forwarded-*` and `Cf-*` headers `cloudflared` adds to requests it forwards to an origin, and whether a zone-wide redirect and HSTS setting covers tunnel hostnames, should be checked in Cloudflare's current documentation before you rely on them. This book did not test the tunnel.

## Failure modes

| Symptom | Cause | Confirm with |
|---|---|---|
| Users alternate between logged in and logged out, request by request | Replicas with different `secrets.cookie`, or none set | Pin requests to each replica (or call each pod directly) with the same cookie: one 200, one 401 |
| Logged out after every restart, single replica | No `secrets.cookie` or `secrets.default` | Kratos configuration; the problem disappears when a secret is set |
| Self-service flows fail with 404 or CSRF errors under load, fine with one replica | Replicas without a shared database | `dsn` on each pod |
| Logins during a rollout flap, then everything settles | Secret rotation done in one step | Deployment history: did the first secret change without a prior deploy that added it at the end? |
| Everyone logged out at once after a deploy | Old cookie secret removed too early, or the secret value changed by accident | Compare the secret's history with `session.lifespan` |
| Password reset and verification links "invalid" right after a deploy | Old `secrets.cookie` removed while links were outstanding | Link creation time versus the deploy |
| Hydra login returns `request_forbidden` "CSRF session cookie could not be decoded." on some attempts | Hydra replicas with different `secrets.cookie` (or `secrets.system` when no cookie secret is set) | Hydra's error log on the replica that answered |
| Hydra introspection says `active=false` for fresh tokens on some replicas, JWKS 500 | Different `secrets.system` across Hydra replicas | [[10 - Hydra Configuration, Database and Deployment]] |
| Logged out only when using `http://` links | `Secure` cookies plus no HTTP-to-HTTPS redirect or HSTS | `curl -I http://<host>/` shows 200 instead of a redirect |
| Staging forms all fail with `security_csrf_violation` | Production mode over plain HTTP | Staging URL scheme; the CSRF cookie is missing in DevTools |
| Forms post to `127.0.0.1`, a pod name or `http://` | `base_url` unset or wrong | The flow's `ui.action` |
| Hydra will not start: issuer must be `https` | `urls.self.issuer` uses `http` outside dev mode | Hydra's startup error |

## Debugging

1. **Look for the alternation.** If failures are intermittent, call `whoami` repeatedly with the same cookie and record which pod answered (add a response header at the proxy, or port-forward to each pod). A strict pattern by pod means configuration differs between pods.
2. **Diff the effective configuration of two pods.** Compare environment variables and mounted files, including the order of secret lists. A secrets manager that returns lists in a different order on different pods is enough to cause R4.
3. **Check the cookie, then the session.** If the cookie arrives (DevTools, or the proxy log) but `whoami` says 401 on one pod only, it is decoding (secrets). If 401 on all pods, check whether the session row still exists (`GET /admin/sessions/<id>` or `GET /admin/identities/<id>/sessions`).
4. **Check the scheme end to end.** `curl -I http://<public host>/` should redirect; the session cookie should have `Secure`; the flow's `ui.action` should start with the public `https://` URL.
5. **Read the logs at the right level.** Undecodable cookies show up as plain 401s at `info`; Hydra's "CSRF session cookie could not be decoded." is logged at `error` ([[06 - Reading Ory Logs and Errors]]).
6. **After an incident, decide whether to rotate.** If a secret leaked (for example through logs), rotation is the fix, and logging users out is the intended consequence ([[12 - Incident Response for Identity]]).

## When to use which deployment practice

| Situation | Practice |
|---|---|
| Any deployment with more than one replica | Shared database, identical explicit secrets from one Kubernetes Secret, `base_url` and issuer set |
| Planned secret rotation | Three deploys: `[old, new]`, `[new, old]`, wait for session and link lifespans, `[new]` |
| Emergency rotation after a leak | Go straight to `[new]` on all replicas at once and accept that every session and outstanding link dies; announce it |
| TLS terminated at a proxy | Production mode, public HTTPS `base_url` and issuer, HTTP-to-HTTPS redirect and HSTS at the edge, client IP headers overwritten |
| Staging | Same shape as production: real TLS, a real hostname, at least two replicas, no `--dev` |
| Local development | `--dev` on `localhost` or a single hostname, never mixed |

## Key takeaways

- An Ory session lives in four places: an encrypted cookie, a database row, the secret that decodes the cookie, and the URL the cookie is scoped to. Every replica must agree about all four.
- The first secret in a list encodes; all secrets decode. Rotate in three deploys and wait at least the session lifespan (and the recovery link lifespan) before removing the old secret.
- Without explicit secrets, each Kratos process invents its own: alternating 200/401 with several replicas, a mass logout on every restart with one.
- Kratos's `secrets.cookie` also keys recovery and verification tokens; Hydra's keys its login and consent CSRF cookies. Retiring it has consequences beyond sessions.
- Replicas must share a database, or flows break before sessions do.
- Behind a TLS-terminating proxy, run production mode, set `base_url` and the issuer explicitly, redirect HTTP to HTTPS and send HSTS. Kratos does not build its URLs from forwarded headers.
- Staging that is not shaped like production (one replica, plain HTTP, `--dev`, `localhost`) hides every surprise in this chapter.

## Common misconceptions

- **"Sessions are in the database, so secrets do not matter."** The cookie that points to the session must be decoded first, with `secrets.cookie`.
- **"Rotating a secret means replacing it."** Replacing logs everyone out; rotation means adding, switching order, waiting, then removing.
- **"Reading a session re-encodes the cookie with the new secret."** In R5 no `whoami` response carried `Set-Cookie`.
- **"Sticky sessions fix intermittent logouts."** They hide a secrets mismatch until a pod restarts or the rollout moves the user.
- **"If it works on `localhost`, `Secure` cookies are fine."** Browsers treat `localhost` as secure; your production hostname over HTTP is not.
- **"The proxy sends `X-Forwarded-Proto`, so Kratos knows it is behind HTTPS."** Kratos's URLs come from `base_url`, not from forwarded headers.

## Self-check questions

1. Your Kratos deployment has three replicas, and users report being logged out "every few clicks". What pattern would you look for, and what are the two most likely causes?
2. Write down the three secret lists for rotating Kratos's `secrets.cookie` from `A` to `B`, and say how long to wait before the third deploy.
3. In R4, why did the session created by A keep working everywhere while the session created by B failed on A?
4. A password-reset link sent yesterday fails after this morning's deploy, although the user is not logged in. Which configuration change explains it?
5. Why did registration directly against a production-mode replica over plain HTTP fail with a CSRF error rather than with a session problem?
6. Hydra logins fail about half the time with "CSRF session cookie could not be decoded." Which Hydra settings do you compare across replicas?

> [!success]- Answers
> 1. A strict alternation of 200 and 401 by replica for the same cookie. The two causes are replicas with different (or unset, therefore random) `secrets.cookie`, and replicas without a shared database. Flows failing with 404 or CSRF errors as well points to the database.
> 2. `[A, B]` on all replicas, then `[B, A]` on all replicas, then `[B]`. Wait at least the session lifespan (24 hours by default, longer if sessions are extended) and the lifespan of recovery and verification links and codes before the third deploy.
> 3. Cookies are encoded with the first secret in the issuing replica's list. A's cookie was encoded with `A`, which both lists contain. B's cookie was encoded with `B`, which A's list `[A]` does not contain, so A could not decode it.
> 4. The old `secrets.cookie` was removed (or replaced) this morning. Kratos stores recovery tokens as an HMAC keyed with `secrets.cookie` and checks them against every secret in the current list, so a token made with a removed secret no longer matches.
> 5. Outside dev mode the anti-CSRF cookie is `Secure` as well, so it was never stored over plain HTTP. The form submission arrived without it, and Kratos rejected it before any session was created.
> 6. `secrets.cookie` and, because it is the fallback, `secrets.system`, including the order of each list. They must be identical on all replicas.

## Exercises

1. Extend `run.sh` with a scenario where the replicas have identical secret lists but in different orders (`[A, B]` and `[B, A]`). Predict which sessions fail on which replica before running it.
2. Add `session.lifespan: 1m` and repeat R5 with a 70-second pause before deploy 3. Does the old session still exist? Does the answer change if you call the session refresh flow before the pause?
3. Put the proxy's plain-HTTP listener behind a redirect to HTTPS (a `301` to the same path on the TLS port) and rerun R6. Then add a `Strict-Transport-Security` header and explain what it changes for a real browser that curl does not model.
4. Run two Hydra replicas with different `secrets.system` against one SQLite database and reproduce the introspection and JWKS failures from [[10 - Hydra Configuration, Database and Deployment]] without containers.
5. Write a Kubernetes `Deployment` for two Kratos replicas that read `secrets.cookie`, `secrets.cipher` and the DSN (the database connection string) from one `Secret` through environment variables, and validate it with `kubectl apply --dry-run=client`. Then write down the exact sequence of `Secret` edits and rollouts for a rotation.

## What changed in your mental model?

Before: a session is "in Kratos", and a deploy either works or it does not. After: a session is a contract between the browser, the database, every replica's secret list and the public URL, and a deploy can break any clause of it, often only for some requests or some minutes. Secrets are lists with an encoding head and a decoding tail, and rotating them is a three-step procedure with a waiting period, not a value change. TLS at the proxy is invisible to Ory, so Ory must be told the public URL explicitly, and the edge must make sure plain HTTP never reaches a login page.

## Can you explain this to a teammate?

A teammate says "the logouts during yesterday's rollout were a network blip, they stopped on their own". Using R4 from the demo, explain in two minutes why they stopped on their own, why they will happen again on the next rotation, and what the rotation should have looked like.

## Red-team this design

> The platform team runs Kratos with four replicas. Each pod's entrypoint script generates `secrets.cookie` with `openssl rand -hex 32` "so secrets never sit in Git". The ingress terminates TLS and also serves plain HTTP for "legacy clients", without redirects. `serve.public.base_url` is left unset because "the ingress sets X-Forwarded-Host". Sticky sessions are enabled at the ingress to "fix the random logouts". To rotate the cookie secret, they edit the Kubernetes Secret and roll the deployment. Staging is one replica on `http://localhost:4433` with `--dev`.

What can go wrong?

> [!success]- Discussion
> - **Per-pod random secrets:** every pod has its own secret, which is R2. Sticky sessions hide it until a pod restarts, is rescheduled or is replaced in a rollout, at which point every user pinned to it is logged out. Store one secret in a Kubernetes Secret or secrets manager and mount it everywhere; "not in Git" does not require "different on every pod".
> - **Rotation by editing the Secret and rolling:** a one-step change during a rolling update, which is R4 (or worse, a full replacement that logs everyone out and invalidates every outstanding recovery link). Use the three-deploy procedure.
> - **Plain HTTP without redirect:** `Secure` cookies are not sent over it, so users following `http://` links appear logged out (R6), and production-mode forms over HTTP fail with CSRF errors. A network attacker can also inject content on the HTTP side. Redirect to HTTPS and send HSTS.
> - **`base_url` unset:** Kratos ignores `X-Forwarded-Host`; flow actions and links point at the pod's own host name and port (R7). Set `base_url`.
> - **Staging on `localhost` with `--dev`:** it hides all of the above, because `localhost` is treated as secure, `--dev` turns `Secure` off and one replica cannot disagree with itself. Make staging production-shaped.
> - **Client IP headers through the ingress:** unless the ingress overwrites `X-Forwarded-For` and `True-Client-IP`, Kratos's device records show whatever clients send.

## Common interview and system-design question

*"After moving your login service to Kubernetes with several replicas, users report random logouts. How do you investigate and fix it, and how do you rotate the session secret safely afterwards?"* A strong answer looks for a per-replica pattern first (same cookie against each pod), then checks the two configuration causes (secrets that differ or are generated per pod, and replicas without a shared session store), and fixes them with one shared secret source and one database. For rotation it explains the encode-with-first, decode-with-any list and the three-deploy procedure with a waiting period tied to session and link lifetimes, and contrasts it with an emergency rotation that deliberately logs everyone out. Strong candidates also cover TLS termination: production mode, explicit public URLs instead of forwarded headers, HTTP-to-HTTPS redirects and HSTS, and a staging environment shaped like production.

## What to build next

Turn `run.sh` and `hydra.sh` into a pre-deploy check that runs against two pods of your real deployment: same cookie, each pod, expect identical answers. Then continue with [[09 - Running Ory on Kubernetes]], which turns these rules into Helm values, Secrets, migration jobs and rollout settings.

**Next:** [[09 - Running Ory on Kubernetes]]
