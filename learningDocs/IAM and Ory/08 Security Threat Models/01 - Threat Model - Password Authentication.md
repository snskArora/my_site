#iam-ory #threat-models #kratos

# Threat model: password authentication

> [!abstract] What you will learn
> - The complete threat model for a password login run on Ory Kratos: ten attack vectors, from credential stuffing and enumeration to offline cracking, admin-API abuse and the recovery back door.
> - Why online attacks (guessing against the live form) and offline attacks (cracking a stolen hash database) need different controls, and which trust boundary each one crosses.
> - Which controls Kratos v26.2.0 provides, which ones it leaves to you, and which defaults work against you: no rate limiting, a breach check that fails open, an 8-byte minimum, a login timing leak, and sessions that survive a password change.
> - A verification script that measures each of those claims against a real Kratos and then reruns them with a hardened configuration.
> - What Kratos writes to its log when someone guesses passwords, and which detection signals you therefore have to build at the edge.
> - The residual risks that remain even after every control is in place, and who has to accept them.

## The system under review

This model covers everything that touches a password in a web application whose identity layer is Kratos on `auth.example.com`: setting a password at registration, logging in with it, changing it in the settings flow, storing it, and resetting it through account recovery (the path that replaces a password, so it belongs here). The login and registration pages are served by a small UI server on `auth.example.com`, and `app.example.com` trusts the Kratos session that a successful login produces.

It does not cover what happens to the session afterwards (that is [[02 - Threat Model - Session Cookies]]), federated sign-in through GitHub or a company identity provider (IdP) ([[09 - Threat Model - OIDC Federation]]), or the extra powers of administrators ([[12 - Threat Model - Privileged and Admin Users]]). The format is the one defined in [[00 - How These Threat Models Work]]: eight numbered parts, then the verification run.

Assumptions: TLS (Transport Layer Security, the encryption under HTTPS) is correctly configured end to end, the Kratos admin API is meant to be internal, and Kratos runs with its v26.2.0 defaults unless a control says otherwise. Mallory cannot break TLS or read server memory, as the book's conventions say, but she can buy breach lists, rent proxy networks, register lookalike domains and send email.

```mermaid
flowchart LR
    subgraph Z1["Internet: untrusted"]
        BR([Asha's browser])
        M([Mallory: bots, proxies, phishing site])
    end
    subgraph Z2["Edge: terminates TLS"]
        GW["Gateway or CDN"]
    end
    subgraph Z3["Identity zone"]
        UI["Login UI server"]
        KP["Kratos public API"]
        KA["Kratos admin API"]
        DB[("Kratos database: identities, password hashes")]
    end
    subgraph Z4["Third parties"]
        HIBP([Breached-password range API])
        MAIL([Email provider and Asha's mailbox])
    end
    subgraph Z5["Operators"]
        OP([Ravi, CI, other pods])
    end
    BR -->|"F1 login or registration form over TLS"| GW
    M -->|"F1 the same requests, scripted"| GW
    GW -->|"F2 decrypted form: identifier and password"| KP
    GW -->|"F3 page requests"| UI
    UI -->|"F4 fetch flow"| KP
    KP -->|"F5 read hash, write hash"| DB
    KP -->|"F6 first 5 hex of SHA-1"| HIBP
    KP -->|"F7 recovery code"| MAIL
    OP -->|"F8 identity management"| KA
    KA --> DB
```

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Asha's password, in her head, in her password manager and in transit | It usually works on other sites too; once known, it is a login here until changed |
| A2 | The password hashes in the Kratos database and in every backup and replica of it | A stolen copy can be attacked offline with no rate limit at all |
| A3 | The session issued after a successful login | The real prize: it is what the attacker uses afterwards |
| A4 | The fact that an account exists for a given email address | Turns a breach list into a target list, and is personal data in itself |
| A5 | The ability of legitimate users to log in and register | Login is on the critical path of every app behind Kratos |
| A6 | The Kratos admin API | It can read hashes, set passwords and issue recovery codes for any identity |
| A7 | Asha's mailbox | Recovery turns control of the mailbox into control of the account |

## 2. Actors

| ID | Actor | Position | Capability |
|---|---|---|---|
| P1 | Asha, an ordinary user | Browser on the internet | Chooses her own password, sometimes reuses it, makes typos |
| P2 | Ravi, the administrator | Operator workstation, `kubectl` | Can reach the admin API through a port-forward |
| M1 | Mallory, mass attacker | Internet, through rented proxy networks | Millions of leaked email and password pairs; a botnet; scripts that speak Kratos's API flows |
| M2 | Mallory, phisher | Her own lookalike site, email | Sends Asha a link to a pixel-perfect copy of the login page, or a real-time relay that forwards to the real one |
| M3 | Mallory, data thief | A leaked backup, an over-privileged replica, an injection bug elsewhere | Read access to the Kratos database, offline, with GPUs |
| M4 | A compromised pod or misrouted ingress | Inside the cluster, or on a route that reaches port 4434 | Can send any request to the Kratos admin API |
| M5 | A log or edge reader | Cloudflare, the gateway operator, anyone with log access | Sees decrypted request bodies and headers where TLS terminates or where bodies are logged |

## 3. Trust boundaries

| ID | Boundary | Flows crossing it | What the receiving side must not assume |
|---|---|---|---|
| B1 | Internet to edge | F1 | That requests come from humans, from one place, at human speed |
| B2 | Edge to identity zone | F2, F3 | That the client IP and location headers are genuine; that nobody at the edge saw the password |
| B3 | Kratos to its database | F5 | That only Kratos can read the database and its backups |
| B4 | Kratos to the breach API | F6 | That the breach API is reachable and answers quickly |
| B5 | Kratos to email | F7 | That only Asha reads her mailbox |
| B6 | Operators and cluster to the admin API | F8 | That anything reaching port 4434 is Ravi |

The UI server and the Kratos public API sit in one zone, but the UI never sees the password: the login form posts directly to Kratos ([[04 - Registration and Login]]). Hydra appears nowhere in this diagram because it never handles passwords; it delegates login to the login and consent app ([[03 - The Login and Consent Challenge Flow]]).

## 4. Attack vectors

STRIDE letters follow [[11 - Trust Boundaries and Threat Modeling Basics]]: Spoofing, Tampering, Repudiation, Information disclosure, Denial of service, Elevation of privilege.

| ID | Boundary, STRIDE | Attack vector | Assets |
|---|---|---|---|
| T1 | B1, B2; S | **Online guessing.** Mallory (M1) replays leaked pairs against the login API (credential stuffing), tries a few common passwords against many accounts (password spraying), or tries many passwords against one account (brute force). Each attempt is one API call; a login flow can be resubmitted after every failure. | A1, A3 |
| T2 | B1, B2; I | **Account enumeration.** Mallory registers each address on her list and reads error `4000007` ("An account with the same identifier ... exists already"), or times failed logins: unknown identifiers often return in milliseconds, real ones take a full hash comparison. | A4 |
| T3 | B1, B4; S | **Weak and breached passwords accepted.** Asha picks `Welcome123`. The minimum is 8 bytes, and when the breach API cannot be reached, the check is skipped. A later spraying run (T1) finds it in a handful of guesses. | A1, A3 |
| T4 | B1; S | **Phishing and real-time relay.** Mallory (M2) sends Asha to a lookalike login page. A static copy collects her password; a relay also forwards it, and any one-time code, to the real Kratos and keeps the resulting session. | A1, A3 |
| T5 | B3; I, then S | **Offline cracking.** Mallory (M3) obtains a database dump or backup and runs a GPU cracker against the bcrypt hashes, cheapest first: passwords from breach lists, then mutations. | A2, A1 |
| T6 | B6; E, I, R | **Admin API abuse.** Anything that can reach the admin API (M4) reads every hash with `?include_credential=password`, sets a new password for any identity, or creates a recovery code. No credentials are needed, so nothing in Kratos records who made the call. | A6, A2, A3 |
| T7 | B1; S, E | **Access that survives a password change.** Mallory got in once (T1, T4). Asha notices and changes her password, but Mallory's existing session keeps working. | A3 |
| T8 | B5; S | **Recovery as a back door.** Mallory starts recovery for Asha and guesses the six-digit code, five tries per flow but unlimited flows, or reads the code from Asha's compromised mailbox (A7). Recovery issues a session and lets her set a new password. | A7, A3 |
| T9 | B2; I | **Plaintext capture where TLS ends.** The password is plaintext at the TLS terminator (M5): a CDN (content delivery network) or tunnel, a gateway with request-body logging, an APM (application performance monitoring) agent capturing form bodies, or a debug proxy. | A1 |
| T10 | B1, B4; D | **Denial of login.** Every login attempt costs a deliberately slow hash on the server, so a flood of guesses consumes CPU. A slow or unreachable breach API stalls registration and password changes. Hard lockout, if you add it, lets Mallory lock out any user on purpose. | A5 |

## 5. Impact

Likelihood and impact use the three-level scale from [[00 - How These Threat Models Work]]. Likelihood is rated for Kratos v26.2.0 with default settings and nothing in front of it, because that is what a first deployment looks like.

| ID | If it succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Account takeover of every user whose password appears in a breach list or is common; each takeover yields a session (A3) | High: no rate limit or lockout in open-source Kratos (verified below) | High |
| T2 | Mallory's credential stuffing becomes targeted and quieter; the list of users itself leaks | High: registration always answers `4000007`; login timing leaks with default settings | Medium |
| T3 | Weak passwords make T1 and T5 succeed more often | Medium: needs the breach API to be unreachable or the password to be unlisted | Medium |
| T4 | Account takeover, including accounts with TOTP (time-based one-time password) codes when a relay is used | Medium to high, depending on how attractive the users are | High |
| T5 | Every weak password in the database recovered; those passwords then work against other sites | Low to medium: needs a database or backup leak | High |
| T6 | Takeover of every identity at once, and a full hash dump for T5 | Low if the admin API is isolated, high if one route or Service is wrong | Critical |
| T7 | Mallory keeps access for the rest of the session lifetime (24 hours by default) after the victim responds | High once T1 or T4 has happened | High |
| T8 | Account takeover without knowing the password | Low for code guessing, medium when the mailbox is weak | High |
| T9 | Plaintext passwords for every user who logs in during the exposure, silently | Low to medium: one logging change is enough | High |
| T10 | Nobody can log in to any app behind Kratos | Medium | Medium to high |

## 6. Controls

Each control says where it is enforced, on which side of which boundary, and how to test it. "Edge" means the gateway or CDN in front of Kratos.

| ID | Control | Against | Enforced at | How to test |
|---|---|---|---|---|
| C1 | Rate-limit `POST /self-service/login`, `/registration`, `/recovery` and `/settings` per client IP, per submitted identifier and globally, with progressive delays rather than hard lockout. NIST (the US National Institute of Standards and Technology) SP 800-63B-4 requires that verifiers "SHALL implement a rate-limiting mechanism" ([§3.1.1.2](https://pages.nist.gov/800-63-4/sp800-63b.html#passwordver)) and caps consecutive failures per account at 100 ([§3.2.2](https://pages.nist.gov/800-63-4/sp800-63b.html#throttle)). Per-identifier limits need a proxy that reads the body or a check in the UI server | T1, T2, T8, T10 | Edge, before B2 | 30 wrong passwords for one identifier from one IP get `429`; the 31st from a new IP is still throttled per identifier |
| C2 | Second factor, preferably a passkey. OWASP (the Open Worldwide Application Security Project) calls MFA (multi-factor authentication) "by far the best defense against the majority of password-related attacks" ([Credential Stuffing Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Credential_Stuffing_Prevention_Cheat_Sheet.html)); only passkeys also resist relays ([[07 - Passkeys and WebAuthn]]). Kratos enforces the second factor only for identities that have one (`required_aal: highest_available`), so requiring enrolment is your application's job | T1, T3, T4, T5, T8 | Kratos, after B2 | A password-only login for an identity with a passkey gets `403 session_aal2_required` at `whoami` |
| C3 | Password policy to NIST: `min_password_length: 15` (or 8 only when a second factor is mandatory), breach check on with `ignore_network_errors: false`, or a self-hosted range API through `haveibeenpwned_host` | T3, T5 | Kratos, at B4 | `Passw0rd` and an 8-character password are rejected; with the breach API down, registration fails instead of succeeding |
| C4 | Uniform responses. Login already returns `4000006` for both cases. Set `hashers.argon2.expected_duration` to the measured hash time with a small `expected_deviation` so unknown identifiers take as long as real ones. For registration, either accept the `4000007` leak as a product decision behind C1, or close or invite-gate registration | T2 | Kratos | Failed logins for unknown and real identifiers have overlapping response-time distributions |
| C5 | Slow, salted hashing (Kratos default bcrypt cost 12, or Argon2id calibrated with `kratos hashers argon2 calibrate`); encrypted backups; database read access only for Kratos; no analytics replicas | T5 | Database side of B3 | Stored hashes start with `$2a$12$` or `$argon2id$`; a restore test proves backups are encrypted |
| C6 | The admin API is never routed: a separate ClusterIP Service, a NetworkPolicy that admits only the callers that need it, operator access by `kubectl port-forward` under Kubernetes RBAC (role-based access control) | T6 | Cluster network, at B6 | From a pod in another namespace, port 4434 does not answer |
| C7 | `revoke_active_sessions` after password changes (`selfservice.flows.settings.after.password.hooks`) and after recovery (`selfservice.flows.recovery.after.hooks`) | T7, T8 | Kratos | After a password change, every other session of the identity returns `401` at `whoami` |
| C8 | Recovery with the code method (bound to the browser that started it), rate limits from C1 on recovery, and a notification to Asha on every password change or recovery through a `web_hook`, because Kratos sends none itself ([[06 - Recovery and Verification]]) | T8, T7 | Kratos and the edge | Recovery for Asha triggers an email to her saying her password was changed |
| C9 | No request-body capture anywhere a password passes: gateway access logs record method, path, status and timing only; APM agents exclude `/self-service/*` bodies; debug proxies never in production. Accept and document what the CDN or tunnel provider can see | T9 | Edge and observability stack | Grep every log store for a canary password submitted once in a test |
| C10 | Capacity for the hash cost (CPU requests sized for peak logins, not just peak traffic), C1 in front, and a deliberate choice about breach-API failure: fail closed (C3) or self-host the range data | T10 | Edge and Kratos deployment | A load test at expected peak login rate keeps p99 latency acceptable |

## 7. Detection signals

| ID | Signal | Vectors | Where it comes from | Starting threshold |
|---|---|---|---|---|
| D1 | Rate of `Encountered self-service login error.` lines, per source address and globally | T1, T2 | Kratos log at the default `info` level (verified below); the line has no identifier, so per-account counts must come from the edge or UI | Global rate more than three times the weekly baseline; any single source above a few per minute |
| D2 | Failed logins per identifier | T1 | Edge or UI server, which can read the submitted identifier | More than 10 failures for one identifier in an hour |
| D3 | Ratio of distinct identifiers to attempts from one source | T1, T2 | Edge | One source trying more than 20 distinct identifiers |
| D4 | Spike of registration responses with `4000007` | T2 | UI server or edge (response bodies) | Several from one source in minutes |
| D5 | A successful login right after a run of failures for the same identifier, or from a new network | T1, T4 | Kratos success line (`identity_id`, `session_id`) joined with D2 at the edge | Any; notify the user |
| D6 | Admin API requests from anything except known operators and services | T6 | Kratos admin access log, NetworkPolicy logs if your network plugin records them | Any |
| D7 | Recovery flows started per identifier, and recovery codes failing | T8 | Kratos log, edge | More than 3 recovery flows for one identifier per day |
| D8 | Breach-check upstream errors (`upstream_error`, "Unable to check if password has been leaked") | T3, T10 | Kratos log and HTTP 502 responses | Any; it means C3 is either failing open or blocking signups |
| D9 | Kratos CPU saturation and login latency | T10, T1 | Metrics | p99 login latency above twice its baseline |
| D10 | A canary password or `password=` appearing in any log store | T9 | Scheduled log search | Any |
| D11 | Reads of the Kratos database or its backups by anything except Kratos and the backup job | T5 | Database audit log, object-store access log for backups | Any |
| D12 | Another session of the identity is used after a password change or recovery | T7, T8 | Kratos success line for the change joined with later `whoami` or gateway traffic for older session IDs | Any; with C7 in place it should never happen |

> [!warning] Trap: the address in Kratos's log is whatever the client said
> The verification below sent `X-Forwarded-For: 198.51.100.23` from `127.0.0.1`, and Kratos logged the header as sent. Kratos also takes session device IPs from such headers without a trusted-proxy check ([[05 - Sessions, Cookies and Tokens in Kratos]]). Per-source signals (D1, D3, D5) are only as good as your edge: it must overwrite `X-Forwarded-For`, `True-Client-IP` and the `Cf-*` headers, and per-IP counting is best done at the edge itself.

## 8. Residual risks

| ID | What remains after the controls | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | Slow, distributed credential stuffing against users without a second factor | Proxy networks spread attempts below any per-IP limit; OWASP notes such toolkits "may defeat both IP block-lists and rate limiting" | Product owner, by deciding whether a second factor is mandatory |
| R2 | Phishing of password and TOTP through a real-time relay | Only passkeys bind the login to the real origin | Security owner, until passkeys are required |
| R3 | Timing still distinguishes unknown accounts with many samples | With C4 the medians differ by a few milliseconds (174.0 versus 180.3 ms in the run below); the one-request oracle is gone, a statistical one is not | Security owner; C1 limits the samples |
| R4 | Registration reveals existing accounts | `4000007` is Kratos's behaviour; hiding it needs a custom flow that always "succeeds" and emails the user | Product owner |
| R5 | Weak passwords already stored before C3 | The policy applies when a password is set, not to existing hashes | Security owner; force resets only with evidence of compromise, as NIST requires |
| R6 | The CDN or tunnel provider sees plaintext passwords | Transfer: it terminates TLS by design | Whoever chose the provider, in writing |
| R7 | A compromised Kratos process or database admin can read everything | Controls protect the boundaries, not the inside of the identity zone | Platform owner |
| R8 | The login timing workaround depends on Kratos internals | The delay formula in `x/time.go` looks unintended and may change in a later release | Platform owner; re-measure after every upgrade |

## Verifying the model against Kratos v26.2.0

Five of the ten vectors are claims about Kratos's behaviour, and claims should be measured. `demos/08-threat-models/01-password-authentication/` runs Kratos v26.2.0 (built from the tag with SQLite support) twice: once with its default password settings, and once with `hardened.yml` layered on top. A small local HTTPS server stands in for the breached-password range API so that the run is offline and repeatable; it lists two demo passwords with made-up counts, and the script stops it to simulate an outage.

`kratos.yml` keeps every password default except the breach-API host:

```yaml
dsn: memory
serve:
  public: { base_url: "http://127.0.0.1:22100/", host: 127.0.0.1, port: 22100 }
  admin: { host: 127.0.0.1, port: 22101 }
identity:
  default_schema_id: person
  schemas: [{ id: person, url: "file://./identity.schema.json" }]
selfservice:
  default_browser_return_url: http://127.0.0.1:22102/
  flows:
    registration:
      ui_url: http://127.0.0.1:22102/registration
      after: { password: { hooks: [{ hook: session }] } }
    login: { ui_url: "http://127.0.0.1:22102/login" }
    settings: { ui_url: "http://127.0.0.1:22102/settings" }
    error: { ui_url: "http://127.0.0.1:22102/error" }
  methods:
    password:
      enabled: true
      config: { haveibeenpwned_host: "127.0.0.1:22109" }
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log: { format: json }
```

`hardened.yml` is controls C3, C4 and C7 as configuration:

```yaml
selfservice:
  flows:
    settings:
      after: { password: { hooks: [{ hook: revoke_active_sessions }] } }
  methods:
    password:
      config:
        min_password_length: 15
        ignore_network_errors: false
hashers:
  argon2: { expected_duration: 180ms, expected_deviation: 10ms }
```

`probe.py` (Python standard library only) drives Kratos's API flows. The heart of the online-guessing test is one loop that keeps resubmitting the same login flow:

```python
flow, times, codes = None, [], {}
for i in range(120):
    st, d, ms, flow = login("asha@example.com", "guess-%03d-wrong" % i, flow, {"X-Forwarded-For": "198.51.100.23"})
    times.append(ms)
    key = (st,) + tuple(x[0] for x in msgs(d))
    codes[key] = codes.get(key, 0) + 1
```

`run.sh` creates a throwaway certificate for the stand-in, which Kratos trusts through `SSL_CERT_FILE`, and deletes it on exit. Run it with `./run.sh`.

Output (captured 2026-11-29, Kratos v26.2.0 built from the tag, Python 3.13, AMD Ryzen 7 7445HS with 12 CPUs):

```text
run on 2026-11-29 with kratos
== A. Kratos v26.2.0, default password settings (kratos.yml)
-- A1. Password policy at registration (T3)
  'short7!' (7 bytes)                        HTTP 400 in   0.0s: rejected [(4000032, 'The password must be at least 8 characters long, but got 7.')]
  'Passw0rd' (8 bytes, on the breach list)   HTTP 400 in   0.0s: rejected [(4000034, 'The password has been found in data breaches and must no longer be used.')]
  'äöüß' (4 characters, 8 bytes)             HTTP 200 in   0.2s: registered, session issued
  'Welcome123' (listed), breach API down     HTTP 200 in  15.0s: registered, session issued
-- A2. Online guessing against one account (T1, T10)
  120 wrong passwords, one login flow: responses {(400, 4000006): 120}
  per attempt: first 10 median 180ms, last 10 median 182ms, total 21.9s
  attempt 121, correct password, same flow: HTTP 200, session issued: True
-- A3. Account enumeration (T2)
  login asha@example.com     HTTP 400 [(4000006, 'The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.')]
  login nobody@example.com   HTTP 400 [(4000006, 'The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.')]
  register asha@example.com again: HTTP 400 [(4000007, 'An account with the same identifier (email, phone, username, ...) exists already.')]
  asha@example.com     n=20 min= 177.5ms median= 182.1ms max=  222.3ms under 20ms:  0
  nobody@example.com   n=20 min=   1.3ms median=  53.8ms max=  741.4ms under 20ms: 10
-- A4. Password change while Mallory holds a session (T7)
  Asha changes her password in settings: HTTP 200, state=success
  whoami: Asha's laptop 200, Mallory's session from A2 200
-- A5. The admin API (T6, T5)
  GET /admin/identities/<asha> (no credentials sent): HTTP 200, password config=None
  ...?include_credential=password: HTTP 200, hashed_password=$2a$12$... (60 chars)
-- A6. What Kratos logged at its default level, info (detection)
  'Encountered self-service login error.' lines: 162, by x-forwarded-for header: {'198.51.100.23': 120, '(none)': 42}
  fields in such a line: ['audience', 'error', 'http_request', 'level', 'login_flow', 'msg', 'service_name', 'service_version', 'time']
  successful logins logged: 2, with identity_id and session_id: True
  log mentions of 'asha@example.com': 0, of any submitted password: 0
== B. Same Kratos with hardened.yml layered on top
-- B1. Password policy at registration
  'Passw0rd' (8 bytes)                       HTTP 400 in   0.0s: rejected [(4000032, 'The password must be at least 15 characters long, but got 8.')]
  'sixteen-chars-ok' (16), breach API down   HTTP 502 in  15.0s: rejected [('upstream_error', 'Unable to check if password has been leaked because an unexpected network error occurred')]
-- B2. Account enumeration by timing
  asha@example.com     n=20 min= 177.6ms median= 180.3ms max=  195.5ms under 20ms:  0
  nobody@example.com   n=20 min= 172.9ms median= 174.0ms max=  193.2ms under 20ms:  0
-- B3. Password change while Mallory holds a session
  Asha changes her password in settings: HTTP 200, state=success
  whoami: Asha's laptop 200, Mallory's session 401
```

### Reading the output

- **A1, T3.** The length rule counts bytes: `äöüß` is four characters and eight bytes, and it passed an 8-character minimum (`len(password)` in `selfservice/strategy/password/validator.go`), whereas NIST counts each Unicode code point as one character. The breach check rejected `Passw0rd` while the stand-in answered. With the stand-in stopped, `Welcome123`, which the stand-in lists, was accepted after exactly 15 seconds. That is the resilient HTTP client's four retries with backoff from 1 second (`newResilientOptions` in `oryx/httpx/resilient_client.go`), followed by `ignore_network_errors: true` (the default) skipping the check. So a breach-API outage both admits listed passwords and makes every registration take 15 seconds (T10).
- **A2, T1 and T10.** 120 consecutive wrong passwords for one account, all in one login flow, all got the same `400` and `4000006`. Response time did not grow (about 180 ms each, the bcrypt cost), nothing locked, and the 121st attempt with the right password logged in. That is 20 attempts beyond NIST's ceiling of 100, with no control of any kind. Each attempt also cost the server one bcrypt comparison, about 180 ms of hashing work, which is T10's lever.
- **A3, T2.** Login messages were identical for a real and an unknown account, as OWASP's Authentication Cheat Sheet asks. Registration was not (`4000007`). Timing leaked too: 10 of 20 unknown-identifier failures returned in under 20 ms, while every real-account failure took at least 177 ms. One fast response proves the account does not exist. A second run gave 13 of 20; the split is random, the leak is not. [[04 - Registration and Login]] explains the cause, the zero-centred `RandomDelay` in `x/time.go`.
- **A4, T7.** After Asha changed her password, the session Mallory got in A2 still answered `200` at `whoami`. Kratos's settings flow did not ask for the old password either: the session was minutes old, inside `privileged_session_max_age` (1 hour by default).
- **A5, T6 and T5.** The admin API answered with no credentials at all. By default it hides the hash; one query parameter returns it. The `$2a$12$` prefix is bcrypt at cost 12, the default, which is what Mallory would be cracking in T5.
- **A6, detection.** At the default `info` level, Kratos logged every failed login as `Encountered self-service login error.` with the request headers, including the `X-Forwarded-For` value the client chose. The line has no identifier, so Kratos's log alone cannot count failures per account (D2 must come from elsewhere). Successful logins carry `identity_id` and `session_id`. Neither the email address nor any submitted password appeared anywhere in the log, which is good for T9 on Kratos's side; the gateway in front is a separate question.
- **B1, B2, B3: the controls work.** The 15-byte minimum rejected `Passw0rd`; the breach check failed closed (`502 upstream_error`) when the API was down; with the delay tuned, unknown identifiers took 173 to 193 ms, inside the range of real checks; and `revoke_active_sessions` logged Mallory out when Asha changed her password. Rate limiting (C1) has no row in part B because open-source Kratos has no setting for it: it can only be added in front.

Two runs agreed on every status, message and count except the random timing figures and the number of fast unknown-identifier responses.

## How it looks in Ory

The Kratos settings this model depends on, with their v26.2.0 defaults (from `embedx/config.schema.json` and the source paths named):

| Setting | Default | Threat | Recommended |
|---|---|---|---|
| Rate limiting | None in open source; the `x-ory-ratelimit-bucket` annotations in handlers are used by Ory Network's edge | T1, T2, T8, T10 | Edge rate limits (C1) |
| `selfservice.methods.password.config.min_password_length` | `8`, counted in bytes | T3 | `15` unless a second factor is mandatory |
| `...haveibeenpwned_enabled` / `haveibeenpwned_host` | `true` / `api.pwnedpasswords.com`, sending only the first five hex characters of the SHA-1 | T3 | Keep on; self-host the range data if outbound calls are unwelcome |
| `...ignore_network_errors` | `true`: fails open | T3, T10 | `false`, with D8 alerting |
| `...identifier_similarity_check_enabled` | `true` | T3 | Keep |
| `hashers.algorithm`, `hashers.bcrypt.cost` | `bcrypt`, `12` | T5 | Keep, or `argon2` calibrated ([[05 - Passwords Done Right]]) |
| `hashers.argon2.expected_duration`, `expected_deviation` | `500ms`, `500ms`, used for the unknown-identifier delay even with bcrypt | T2 | Measured hash time and a small deviation |
| `selfservice.flows.settings.after.password.hooks` | none | T7 | `revoke_active_sessions` |
| `selfservice.flows.recovery.after.hooks` | none | T8 | `revoke_active_sessions`, plus a notification `web_hook` |
| `selfservice.flows.settings.privileged_session_max_age` | `1h` | T7 | Shorter for sensitive apps |
| `session.whoami.required_aal`, `selfservice.flows.settings.required_aal` | `highest_available` | T1, T4 | Keep; add mandatory enrolment in the app |
| Admin API | Port 4434, no authentication | T6 | Never routed (C6) |
| `log.level` | `info`, which logs failed logins without identifiers | Detection | Keep `info`; ship logs off the pod |

Two Ory facts shape the model. **Hydra never sees passwords**: the Resource Owner Password Credentials grant, which would make Hydra take passwords directly, is not in open-source Hydra at all (it is an Ory Enterprise License feature), so the password threat surface is Kratos alone ([[11 - Legacy Grants - Implicit and Password]]). And **Ory Network adds what open source lacks** here, most visibly rate limiting; on a self-hosted deployment, those controls are yours.

> [!question] Verify against current documentation
> The timing behaviour, the fail-open default and the absence of rate limiting were measured on v26.2.0. Re-run the verification script after every Kratos upgrade, because each of these may change in a later release.

## In the homelab

The capstone requirements make GitHub sign-in the main way in ([[01 - Capstone Requirements and Inventory]]), and whether self-service registration stays open is one of its decisions ([[04 - Registration and Login]]), so passwords may end up as a fallback or not exist at all. Whether to enable the password method is a decision for [[03 - Capstone Identity Schema and Data Model]]. If it is enabled, three facts from this model apply directly. `airflow.sanskararora.in` is public through the Cloudflare tunnel today, so a login page behind the same tunnel faces M1 from day one, and C1 must be at Cloudflare or Envoy Gateway. Cloudflare terminates TLS, so it sees every password (R6), which is a transfer to accept in writing. And the LAN path skips Cloudflare, so rate limits and header overwriting must be at Envoy Gateway as well, or LAN clients bypass them. The full homelab model is [[11 - Capstone Security Review and Threat Model]].

## Security review checklist

- [ ] A rate limiter sits in front of `POST /self-service/login`, `/registration`, `/recovery` and `/settings`, keyed by client IP, by submitted identifier and globally, with progressive delays instead of hard lockout; a test proves it returns `429`.
- [ ] A second factor is available to everyone and required for administrators; passkeys are offered where phishing matters.
- [ ] `min_password_length` is 15, or 8 only where a second factor is mandatory.
- [ ] The breach check is on, and `ignore_network_errors` is `false` or the range data is self-hosted through `haveibeenpwned_host`; breach-check errors raise an alert.
- [ ] `hashers.argon2.expected_duration` matches the measured password-check time with a small deviation, and the timing test is rerun after every upgrade or hardware change.
- [ ] Registration is closed, invite-only, or its `4000007` leak is an accepted, documented product decision behind rate limits.
- [ ] `revoke_active_sessions` runs after password changes and after recovery; users are notified of both through a `web_hook`.
- [ ] The Kratos admin API has no route, its own ClusterIP Service and a NetworkPolicy; nothing outside the identity zone can reach port 4434.
- [ ] Database backups are encrypted, and only Kratos can read the database.
- [ ] No gateway, APM agent or proxy captures request bodies on `/self-service/*`; a canary-password log search runs regularly.
- [ ] The edge overwrites client IP headers before Kratos, and failure counts per source come from the edge.
- [ ] CPU requests for Kratos are sized for peak logins at the configured hash cost.

## Key takeaways

- Password threats split into online guessing (T1, T2, T3), which rate limits, breach checks and second factors stop, and offline cracking (T5), which only slow, salted hashing and protected backups stop. Neither set of controls helps against the other.
- Open-source Kratos v26.2.0 has no rate limiting: 120 wrong guesses in one flow, then the right one, succeeded. Rate limits belong at the edge, keyed by IP and by identifier.
- Kratos's defaults need review: an 8-byte minimum, a breach check that fails open after 15 seconds, a login timing leak, and sessions that survive a password change. Each has a configuration fix that the run verified.
- The admin API is part of the password threat model: it exports every hash with one query parameter and needs no credentials.
- Recovery is a second login path, and a password change is only a response to compromise if it also revokes sessions.
- Detection needs the edge: Kratos logs failed logins without identifiers and records whatever client IP header it receives.

## Common misconceptions

- **"A slow hash protects against credential stuffing."** Stuffing submits the correct password from another breach, so the hash cost is irrelevant to whether it succeeds. Only rate limits, breach checks and second factors stop it.
- **"Generic error messages stop enumeration."** Kratos's login messages are identical, yet registration answers `4000007` and timing leaks with defaults. Enumeration has several channels.
- **"Changing your password logs the attacker out."** Not in Kratos by default. Only the `revoke_active_sessions` hook does that.
- **"Lock the account after five failures."** That gives Mallory a button to lock out any user. Throttle progressively; NIST's limit is 100 consecutive failures, not five.
- **"The breach check is on, so breached passwords are blocked."** Only while the API answers. The default fails open.
- **"Our identity product handles brute force."** Hosted products often do; open-source Kratos does not.

## Self-check questions

1. Which vectors in this model are online and which are offline, and why does that split matter for choosing controls?
2. In the A2 output, what three things show that Kratos applied no throttling at all?
3. Why can Kratos's own log not produce detection signal D2, and where does D2 come from instead?
4. What exactly happened to `Welcome123` in A1, and which two settings decide that behaviour?
5. Name the control that closes T7, and the configuration key where it goes.
6. Why is the Kratos admin API in a password threat model at all?
7. R3 says the timing leak is reduced, not removed. What is the difference between the A3 and B2 results, and what still leaks?

> [!success]- Answers
> 1. Online: T1, T2, T3, T4, T7, T8 and T10 all happen against the live system, so the server can limit, challenge or notice them. Offline: T5 happens on Mallory's hardware after a data theft, where only the hash cost and the secrecy of the database matter. Rate limits do nothing offline; hash cost does nothing online.
> 2. All 120 responses were the same `400 4000006` (no lockout or challenge response); the per-attempt time stayed around 180 ms instead of growing (no progressive delay); and attempt 121 with the correct password succeeded in the same flow (no lock).
> 3. The `Encountered self-service login error.` line contains the request headers and the flow, but not the submitted identifier. Per-identifier failure counts must come from a component that reads the request body: the UI server, or an edge proxy that can inspect the form.
> 4. With the breach API down, Kratos's HTTP client retried four times over 15 seconds, then `ignore_network_errors: true` skipped the check and the listed password was accepted. `haveibeenpwned_enabled` and `ignore_network_errors` decide it (with `haveibeenpwned_host` choosing where it asks).
> 5. C7: the `revoke_active_sessions` hook in `selfservice.flows.settings.after.password.hooks` (and in `selfservice.flows.recovery.after.hooks` for recovery).
> 6. Because it can read every password hash (`?include_credential=password`), set any password and issue recovery codes, with no authentication of its own. Anything that reaches it bypasses every control on the login form.
> 7. In A3, 10 of 20 unknown-identifier failures returned in under 20 ms, so a single request proved non-existence. In B2, unknown identifiers took 173 to 193 ms, inside the range of real checks. The medians still differ (174.0 versus 180.3 ms), so an attacker with many samples can still separate the two distributions statistically. Rate limits keep the sample count low.

## Exercises

1. Put a rate limiter in front of the demo's Kratos (a few lines of Go with `golang.org/x/time/rate` keyed by client IP, or any proxy you know) and extend `probe.py` to show `429` after 30 attempts. Then rotate the `X-Forwarded-For` value per request and see whether your limiter still holds.
2. Add per-identifier limiting to the same proxy by parsing the JSON body. What does Mallory's spraying run (one password, many identifiers) look like against it, and which detection signal catches it instead?
3. Change `hardened.yml` to `hashers.algorithm: argon2` with the defaults and rerun B2. Explain the result from the `RandomDelay` formula.
4. Write the `web_hook` for control C8 as a 30-line Go handler that logs "password changed for identity X" and wire it to `selfservice.flows.settings.after.password.hooks`. Confirm in the run that it fires.
5. Extend this model with one vector for password managers and autofill, which NIST says verifiers "SHALL allow", and decide which boundary it crosses.

## What changed in your mental model?

Before: password security is about hashing, plus "don't say which part was wrong". After: a password login has at least ten distinct attack paths across six boundaries, and the identity product's defaults cover only some of them. The online half needs edge rate limits, a second factor and a breach check that fails closed. The offline half needs slow hashes and a database nobody else can read. The admin API and recovery flow are part of the same model. Every claim about the product can be measured, and several of Kratos's turned out to be weaker than assumed.

## Can you explain this to a teammate?

Your teammate says "Kratos handles login security, we just need to deploy it". In two minutes, using the A2, A3 and A4 output, explain the three things Kratos v26.2.0 does not do by default, what each one lets Mallory do, and where each fix goes: the edge for rate limits, the Kratos configuration for timing and session revocation. Finish with why the admin API is part of the same conversation.

## Red-team this design

> A team deploys Kratos v26.2.0 for a consumer app. The password policy is the default, with the breach check enabled. To stop brute force, the UI server locks an account for 24 hours after five failed logins. The gateway logs full request bodies at debug level "only during incidents". Admins reset forgotten passwords by calling `PATCH /admin/identities/{id}` from a support tool that runs in the same namespace as Kratos and reaches the admin port through the shared Service. The team's monitoring alerts on Kratos error-level logs.

What can go wrong?

> [!success]- Discussion
> - **Hard lockout after five failures:** Mallory can lock out any user, or every user on a list, with five requests each (T10). It also does nothing against spraying, which tries one password per account. Use progressive delays and per-IP plus per-identifier limits at the edge.
> - **Default policy:** an 8-byte minimum counted in bytes, and a breach check that fails open after 15 seconds whenever the API is unreachable. Set the minimum to 15 or require a second factor, and set `ignore_network_errors: false`.
> - **Debug body logging "during incidents":** an incident is exactly when someone turns it on and forgets; every password submitted meanwhile lands in the log store (T9). Remove the capability.
> - **Support tool on the shared Service:** the tool, and anything else that can reach that Service, has the full admin API: hash export, any password, recovery codes (T6). Isolate the admin port and give support a narrow API that starts a recovery flow instead of setting passwords.
> - **Resetting passwords directly:** it does not revoke sessions, so an attacker who caused the reset request keeps access (T7). Use recovery with `revoke_active_sessions`.
> - **Alerting on error-level logs:** failed logins are logged at `info`, so a credential-stuffing run produces no alert at all. Build D1 to D3 from info-level logs and edge metrics.

## Common interview and system-design question

*"How would you protect a password login against credential stuffing?"* A strong answer separates the attack from offline cracking and says a slow hash does not help here. It then layers defences: a second factor as the strongest control (passkeys if phishing matters), breached-password checks at registration and change, rate limiting per IP, per identifier and globally at the edge with progressive delays instead of hard lockout, uniform responses including timing, and bot friction only when risk signals fire. It covers detection: failure rates per source and per account, distinct identifiers per source, success after failures, with notifications to the user. It admits the residual risk of distributed, low-rate attacks against accounts without a second factor, and names where the product it uses stops: for open-source Kratos, rate limiting, fail-closed breach checks and session revocation on password change are the team's job.

## What to build next

Do exercise 1, then keep the rate-limiting proxy: the capstone needs the same control in front of Kratos. Then continue to [[02 - Threat Model - Session Cookies]], which picks up exactly where a successful login ends, with the session that every vector in this model was trying to obtain.

**Next:** [[02 - Threat Model - Session Cookies]]
