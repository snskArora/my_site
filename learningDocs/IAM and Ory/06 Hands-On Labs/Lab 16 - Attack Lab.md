#iam-ory #labs

# Lab 16 - Attack lab

> [!abstract] What you will learn
> - How to run eight concrete attacks against Ory servers you start yourself, and apply the fix for each one, so the lessons from across the book become muscle memory.
> - Against your own Kratos: an open redirect through `return_to`, a session cookie leaked into the logs on a CSRF failure, and a login timing oracle that reveals which accounts exist.
> - Against your own Hydra: JWT algorithm confusion (`alg: none` and RS256-to-HS256), an ID token accepted as an access token because the audience is not checked, and refresh-token reuse that trips Hydra's family revocation.
> - Against your own Oathkeeper: an `X-Forwarded-Uri` gateway bypass in decision mode, and a `remote_json` authorizer payload injection that rewrites who you are.
> - Why two findings are only linked, not reproduced here (the Hydra PKCE bypass and the Polis enterprise-SAML takeovers), because their disclosure is pending.
> - The single idea under all of it: trust the thing that is cryptographically bound to the request, never the thing the client can set.

## Objective

Stand up Kratos, Hydra and Oathkeeper on `127.0.0.1`, then run a scripted set of attacks against them, each immediately followed by its fix, all captured from a real run. This is not a penetration test against anyone else's system: every target is a server this lab starts on your own machine, and every attack is one whose root cause is documented and verified elsewhere in the book. The point is to see each failure happen, understand why, and watch the fix close it.

> [!danger] Only your own servers
> Run these attacks only against the local servers this lab starts. Pointing them at any system you do not own is likely a crime and is never acceptable. The scripts bind `127.0.0.1` and talk only to the processes `run.sh` launches.

> [!warning] Lab configuration
> All three Ory servers run with development settings (`--dev`, plain HTTP, in-memory or SQLite storage, unauthenticated admin APIs). Several attacks here depend on a specific weak configuration that the lab sets deliberately so you can see the failure; the fix in each case is the configuration or code you would actually ship. The toy resource server, authorizer and upstream are not production code and carry no security of their own.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Kratos and Hydra v26.2.0 binaries from `demos/build-ory.sh`, Docker or rootless Podman with the image `oryd/oathkeeper:v26.2.0`, Python 3 and curl. No Kubernetes.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` so the `docker` commands reach Podman. Oathkeeper runs with `--network host`.
- Reading, because each attack has a home chapter that explains it in full: [[08 - Open Redirects, Fixation, Hijacking and Replay]], [[06 - CSRF]], [[01 - Threat Model - Password Authentication]], [[Lab 03 - Naive JWT Validation and How It Fails]], [[13 - JWT Validation and Attacks]], [[05 - Refresh Tokens and Rotation]], [[02 - Oathkeeper Rules]] and [[08 - API Gateway Authorization]].
- Ports 24110 to 24120 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-16-attack/`.

## Architecture

The lab runs in three phases; only one server family is up at a time, so the ports do not clash and each attack is isolated.

```mermaid
flowchart TB
    Driver["attack drivers (Python)"]
    subgraph P1["Phase 1: Kratos (native)"]
        K["Kratos 24110 public / 24111 admin + kratos.log"]
    end
    subgraph P2["Phase 2: Hydra (native)"]
        H["Hydra 24112 public / 24113 admin"]
    end
    subgraph P3["Phase 3: Oathkeeper (container) + toys"]
        O["Oathkeeper 24114 proxy / 24115 decisions"]
        U["toy upstream 24117"]
        Z["toy authorizer 24118 (stands in for Keto)"]
    end
    Driver -->|"A1 return_to, A2 CSRF log, A8 timing"| K
    Driver -->|"A3 alg confusion, A4 aud, A5 refresh reuse"| H
    Driver -->|"A6 X-Forwarded-Uri, A7 remote_json"| O
    O --> U
    O --> Z
```

The attacks group by the lie they exploit:

| # | Attack | The lie the server was told | Home chapter |
|---|---|---|---|
| A1 | Open redirect via `return_to` | "A path-prefix match is a safe allowlist" | [[08 - Open Redirects, Fixation, Hijacking and Replay]] |
| A2 | Session cookie in CSRF-failure logs | "Logs are a safe place for request data" | [[06 - CSRF]] |
| A8 | Login timing oracle | "A wrong password looks the same for any user" | [[01 - Threat Model - Password Authentication]] |
| A3 | JWT algorithm confusion | "The token's `alg` header says how to verify it" | [[13 - JWT Validation and Attacks]] |
| A4 | ID token as access token | "A valid signature means a valid access token" | [[Lab 06 - Decoding and Validating Tokens]] |
| A5 | Refresh-token reuse | "A refresh token is a password you can reuse" | [[05 - Refresh Tokens and Rotation]] |
| A6 | `X-Forwarded-Uri` gateway bypass | "The forwarding headers tell me the real URL" | [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] |
| A7 | `remote_json` payload injection | "Templating request data into JSON is fine" | [[02 - Oathkeeper Rules]] |

Two further findings are **linked, not reproduced**, because their disclosure is pending: the Hydra PKCE bypass, where a failed token request deletes the PKCE record and enables a verifier-less second redemption ([[03 - Authorization Code Flow with PKCE]]), and the Ory Polis enterprise-SAML takeovers (assertion replay, audience-prefix acceptance, cross-tenant confusion, [[08 - Threat Model - Enterprise SAML Federation]]).

## Step 1: read the attacks and their fixes

The drivers are small and worth reading before you run them. The headline mechanisms:

**A1, `return_to` open redirect.** Kratos validates `return_to` against `allowed_return_urls` by checking the scheme and host and then a **path prefix** (`SecureRedirectTo` in `x/redir/secure_redirect.go`). An allowlist entry of `.../dashboard` therefore admits `.../dashboard-evil` and `.../dashboard/../admin`; a browser normalises the second to `/admin`.

**A2, cookie in logs.** Any `POST` to a route guarded by Kratos's CSRF middleware, carrying a session cookie but no valid token, triggers `CSRFFailureHandler` (`x/nosurfx/nosurf.go`), which logs `received_cookies` at `warn` with the cookie values in the clear.

**A8, login timing.** A wrong password for a real account costs a full bcrypt verify (cost 12, about 175 ms); for an unknown identifier Kratos does no hash and its `RandomDelay` is centred on zero, so the response floor is a few milliseconds. The floor is the oracle.

**A3, algorithm confusion.** A verifier that reads `alg` from the token header will accept `alg: none` (no signature) and RS256-to-HS256 confusion (an HMAC signed with the RSA public key as the secret). The fix pins the algorithm to RS256 and ignores the header.

**A4, ID token as access token.** Hydra's ID token (`aud` = the client) and its JWT access token (`aud` = the API) are both signed by Hydra. A resource server that checks only the signature and expiry accepts the ID token as a bearer token; one that also checks `iss` and that its own identifier is in `aud` rejects it.

**A5, refresh reuse.** Hydra rotates refresh tokens. Reusing an already-rotated token makes Hydra (fosite) revoke the whole family, so both the thief and the legitimate client are logged out.

**A6, `X-Forwarded-Uri` bypass.** Oathkeeper's decision API reconstructs the request URL from `X-Forwarded-Method/-Proto/-Host/-Uri` and believes them from anyone who can reach the API port (`api/decision.go`). A client that can set those headers makes Oathkeeper evaluate a permissive rule for a different URL than the one the gateway serves.

**A7, `remote_json` injection.** The `remote_json` authorizer renders its JSON payload with Go `text/template`, which does no escaping. A rule that interpolates a client-controlled value (here the `X-Resource` header) lets the client inject a second `"subject"` key; the authorizer's JSON parser keeps the last one, so the client chooses who they are.

The configuration files (`kratos.yml`, `hydra.yml`, `oathkeeper.yml`, `rules.yml`) and the drivers (`kratos_attacks.py`, `hydra_attacks.py`, `oathkeeper_attacks.py`) plus the toy `upstream.py` and `authorizer.py` are all in the demo folder. `run.sh` starts each server family in turn and runs its driver.

## Step 2: run it

```bash
cd demos/06-labs/lab-16-attack
./run.sh
```

Output (Kratos and Hydra v26.2.0 built from source, Oathkeeper v26.2.0 container, Podman 5.4.2, captured 2026-12-03; timing figures depend on the machine):

```text
######## Lab 16 attack lab. Kratos/Hydra v26.2.0 (native), Oathkeeper v26.2.0 (container). All on 127.0.0.1.
######## Every attack is against servers started below; each is followed by its fix.

################ PHASE 1: Kratos (native)
== A1. Open redirect via return_to (Kratos prefix + path-traversal matching)
   allowed_return_urls holds exactly http://app.example.com:24110/dashboard.
   Kratos checks scheme and host, then a PATH PREFIX (x/redir/secure_redirect.go, SecureRedirectTo).
   http://app.example.com:24110/dashboard         -> ACCEPTED  (flow return_to=http://app.example.com:24110/dashboard)
   http://app.example.com:24110/dashboard-evil    -> ACCEPTED  (flow return_to=http://app.example.com:24110/dashboard-evil)
   http://app.example.com:24110/dashboard/../admin -> ACCEPTED  (flow return_to=http://app.example.com:24110/dashboard/../admin)
   http://evil.example/                           -> rejected (self_service_flow_return_to_forbidden)
   Attack: an attacker gives a victim a login link with return_to=.../dashboard/../admin;
           after login the browser normalises the path and lands on /admin, not the page you pinned.
   Fix: Kratos has no exact-match mode, so end each entry with a slash (.../dashboard/ stops
        -evil) and refuse return_to values with dot segments in your login UI; never a bare origin;
        for a host wildcard always write the leading dot (http://*.example.com, never
        http://*example.com, which the suffix match in SecureRedirectToIsAllowedHost would extend to
        evilexample.com). RFC 9700 section 4.1.3 requires exact redirect-URI comparison in OAuth,
        which Hydra does.

== A2. The session cookie is written to the logs on a CSRF failure
   A plain POST with the cookie but no csrf_token produced 1 WARN line(s).
   The session cookie value appears verbatim in received_cookies: True
   Attack: anyone who can read Kratos's logs (a shared log pipeline, a leaked log bucket, an
           SSRF to the log API) harvests live session cookies and replays them.
   Fix: never ship these logs where an attacker can read them; scrub cookie values in the log
        pipeline; and raise log.level above warning so this handler stays silent (shown next).

== A8. Login timing oracle: unknown identifiers answer far faster than known ones
   An attacker takes many samples and reads the FLOOR (the minimum), which is the least noisy
   signal: a real account has a hard bcrypt floor (~175 ms, cost 12); an unknown one has none.
   known   (asha@example.com)     min= 179.6 ms  p10= 180.6 ms  median= 182.1 ms
   unknown (nobody@example.com)   min=   2.5 ms  p10=   3.1 ms  median=   4.3 ms
   Attack: Mallory enumerates valid accounts by timing: a wrong password for a real user always
           costs a full bcrypt verify, so its floor is ~175 ms; an unknown identifier can return in
           a few ms because Kratos's RandomDelay is centred on 0 and does no hash (see
           [[01 - Threat Model - Password Authentication]]).
   Fix: Kratos v26.2.0 has no setting that closes this; compare against a fixed dummy bcrypt hash
        for unknown identifiers (constant work), and put strict rate limiting in front of login.

################ PHASE 2: Hydra (native)
== A3. JWT algorithm confusion: a verifier that trusts the token's alg header
   Hydra's genuine JWT access token: alg=RS256 kid=bc33413c... typ=JWT
   genuine RS256          vulnerable_verify -> True  (sub=svc     )  strict_verify -> True
   forged alg=none        vulnerable_verify -> True  (sub=mallory )  strict_verify -> False
   forged RS256->HS256    vulnerable_verify -> True  (sub=mallory )  strict_verify -> False
   Attack: with a verifier that honours the alg header, Mallory mints an admin token out of thin air
           (alg=none) or signs one with the public key as an HMAC secret (RS256->HS256 confusion).
   Fix: pin the accepted algorithm to RS256 and verify against the issuer's JWKS; never read alg
        from the token (see [[Lab 03 - Naive JWT Validation and How It Fails]], [[13 - JWT Validation and Attacks]]).

== A4. An ID token accepted as an access token because the audience is not checked
   genuine access token aud=['https://api.example.com']  (for https://api.example.com)
   ID token aud=['app']  (for the client 'app', NOT the API)
   access token  lax server (sig+exp) -> ACCEPTED      strict server (sig+exp+iss+aud) -> ACCEPTED
   ID token      lax server (sig+exp) -> ACCEPTED      strict server (sig+exp+iss+aud) -> wrong audience
   Attack: a leaked ID token (they end up in browser history, logs, front-channel URLs) is replayed
           as a bearer access token; a resource server that skips the aud check lets it in.
   Fix: a resource server MUST check iss and that its own identifier is in aud (and reject ID tokens
        outright). Hydra marks its access tokens typ=JWT, not at+jwt, so a strict RFC 9068 typ check
        would reject even genuine tokens -- rely on aud (see [[13 - JWT Validation and Attacks]]).

== A5. Refresh-token reuse: Hydra revokes the whole family
   legitimate refresh of RT1 -> HTTP 200, got a rotated RT2 (yes)
   Mallory replays the OLD RT1 -> HTTP 400 invalid_grant
   the legitimate RT2 afterwards -> HTTP 400 invalid_grant
   Attack: a stolen refresh token is reused. Hydra (fosite) detects the reuse of an already-rotated
           token and revokes the entire token family, so BOTH the thief and the victim are logged out.
   Fix: this is the correct behaviour -- keep rotation on and treat invalid_grant on refresh as a
        theft signal to investigate (see [[05 - Refresh Tokens and Rotation]]).

################ PHASE 3: Oathkeeper (container) + toy upstream and authorizer
== A6. X-Forwarded-Uri gateway bypass (Oathkeeper decision mode)
   Oathkeeper's /decisions API reconstructs the URL from X-Forwarded-Method/-Proto/-Host/-Uri
   and believes them from anyone who can reach the API port (api/decision.go). /admin needs a
   bearer token; /public is open.
   honest: gateway asks /decisions about /admin/secret      -> HTTP 401 (denied, no token)
   forged: client adds X-Forwarded-Uri: /public/hello        -> HTTP 200 (ALLOWED)
   Attack: a gateway that forwards the client's X-Forwarded-* (or an exposed API port) lets the
           client make Oathkeeper evaluate /public while the gateway still routes to /admin/secret:
           Oathkeeper says allow, the gateway serves the admin resource. The gateway is bypassed.
   Fix: keep the Oathkeeper API port on an internal network, and have the gateway STRIP every
        client-supplied X-Forwarded-* header before calling /decisions and set them itself
        (see the pattern [[08 - API Gateway Authorization]]).

== A7. remote_json payload injection (a client value templated into the authorizer JSON)
   The vulnerable rule builds the authorizer payload by interpolating the X-Resource header
   unescaped: {"subject":"{{ .Subject }}","relation":"view","object":"<X-Resource>"}.
   honest guest asks for doc-secret                          -> HTTP 403 (denied)
   attacker sets X-Resource to inject a second subject key    -> HTTP 200 UPSTREAM OK path=/vuln/doc X-User-Id=guest
     (the rendered JSON is {"subject":"guest",...,"object":"doc-public","subject":"admin-service"};
      the authorizer's JSON parser keeps the LAST subject, admin-service, and allows the request)
   The fixed rule interpolates only the authenticated subject and the server-matched path object:
   same attacker against the fixed rule                      -> HTTP 403 (the header is ignored)
   Attack: any request value templated into the authorizer payload lets a client rewrite the
           authorization question -- here, becoming admin-service -- because text/template does no
           JSON escaping and duplicate keys are valid JSON.
   Fix: build the payload only from the authenticated .Subject and server-controlled values; never
        from a raw client header; and have the authorizer validate its input strictly
        (see [[02 - Oathkeeper Rules]]).

################ Not reproduced here (disclosure pending): see the linked chapters
  - Hydra PKCE bypass (a failed token request deletes the PKCE record, enabling a verifier-less
    second redemption): [[03 - Authorization Code Flow with PKCE]]
  - Ory Polis enterprise-SAML takeovers (assertion replay, audience prefix, cross-tenant):
    [[08 - Threat Model - Enterprise SAML Federation]]
```

A second run produced the same verdicts, HTTP codes and messages. Only the random values differ: key IDs, access tokens, and the exact timing numbers (the floors stay far apart; the unknown-identifier median is noisier, which is why the attacker reads the minimum).

## Reading the output

- **A1.** Three URLs that all start with the one allowed prefix are accepted, including the traversal `/dashboard/../admin`; a genuinely different host is rejected. The allowlist did not do what its author intended. Kratos has no exact-match mode (the entry already was the full URL), so configuration alone cannot close it, as the driver's "Fix" line says: a trailing slash (`.../dashboard/`) stops `-evil`, but only normalising `return_to` in your login UI, or allowing only hosts you trust entirely, stops the dot segments ([[08 - Open Redirects, Fixation, Hijacking and Replay]]). Exact comparison is what RFC 9700 requires for OAuth redirect URIs, and Hydra does it. This run did not probe `return_to=https:evil.example`; Kratos accepts that form only when an allow-list entry with the same scheme and a root path covers the default return URL's host, which is not the case here (the condition is in the same chapter).
- **A2.** One `POST` with a session cookie and no token wrote that cookie's value into the logs at `warn`. The cookie is a bearer credential, so logs become a credential store for anyone who can read them. The driver's "Fix" line says "(shown next)", but the run does not demonstrate the `log.level` change; extension exercise 2 does.
- **A8.** The floor for a real account sits at the bcrypt cost; the floor for an unknown identifier is near zero. An attacker does not need a clean median, only the minimum over many tries, and the two minimums are two orders of magnitude apart.
- **A3.** The verifier that reads `alg` accepts a signatureless token and a confused-algorithm token, both claiming `sub=mallory`; the verifier that pins RS256 rejects both and accepts only the genuine token.
- **A4.** The lax resource server accepts the ID token as an access token; the strict one rejects it on `aud`. Note the captured caveat: Hydra stamps access tokens `typ=JWT`, not `at+jwt`, so leaning on `typ` alone (RFC 9068) would reject genuine tokens too; the reliable check is `aud`.
- **A5.** The legitimate refresh succeeds and rotates the token; replaying the old token fails, and crucially the *new* token then fails too, because Hydra revoked the family. The lesson is to treat `invalid_grant` on refresh as a theft signal.
- **A6.** The honest decision for `/admin/secret` is `401`; the same call with `X-Forwarded-Uri: /public/hello` is `200`. Oathkeeper evaluated the URL the client claimed, not the one the gateway will serve.
- **A7.** The honest guest is denied `doc-secret`; the injected `X-Resource` turns the guest into `admin-service` in the authorizer's eyes and is allowed. The fixed rule, which never templates the header, denies it.

## Expected browser behaviour

These attacks are run with scripts, not a browser. Two can be seen in a browser or REST client with some extra work:

- **A1.** This lab ships no login UI (its `ui_url` points at a page nothing serves), so a browser cannot complete the login here. Add the reference UI as in [[Lab 07 - Kratos End to End]], map `app.example.com` to `127.0.0.1` with `--host-resolver-rules`, and begin a login with `?return_to=http://app.example.com:24110/dashboard/../admin`. After the login, Kratos's `303` carries that URL unchanged in `Location`; the browser removes the dot segments when it parses the URL (WHATWG URL Standard, path parsing), so it requests `/admin`, a path the allowlist did not intend. This browser step was not captured; the driver above captured only that Kratos accepted the value.
- **A4.** The lax and strict "resource servers" are functions in `hydra_attacks.py` (`lax_resource_server`, `strict_resource_server`), not HTTP servers, so there is nothing to point a browser at. To see it over HTTP, put them behind a small HTTP handler, paste a captured ID token into the `Authorization: Bearer` header with a REST client, and watch it be accepted; add the `aud` check and watch it be refused. Extension exercise 4 does the same against Oathkeeper.

## How to verify success

- [ ] `./run.sh` completes all three phases and matches the captured verdicts (the exact timings and tokens differ).
- [ ] A1 shows the traversal URL `ACCEPTED` and a foreign host rejected.
- [ ] A2 reports `received_cookies: True` with the session value present.
- [ ] A8 shows the known-account floor near 175 ms and the unknown floor near a few ms.
- [ ] A3 shows `vulnerable_verify -> True` for both forgeries and `strict_verify -> False`.
- [ ] A4 shows the ID token accepted by the lax server and rejected by the strict one.
- [ ] A5 shows `invalid_grant` for both the replayed and the subsequent legitimate refresh.
- [ ] A6 shows `401` for the honest `/admin/secret` and `200` for the forged `X-Forwarded-Uri`.
- [ ] A7 shows `403` for the honest request and `200` for the injected one, and `403` again on the fixed rule.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Phase 1 times out | Kratos config error | `cat kratos.log`; the `secrets.cipher` value must be exactly 32 characters |
| A2 reports `0 WARN line(s)` | `log.level` is above `warning`, or the POST hit a route the CSRF middleware does not guard | Keep `log.level: warning`; the lab posts to a guarded path with a session cookie |
| A8 floors overlap | The machine is heavily loaded, adding jitter to every sample | Read the minimum, not the median; re-run on an idle machine; raise the sample count |
| A3 forgeries rejected by `vulnerable_verify` | The toy verifier was changed to pin the algorithm | That is the fix; revert to see the attack |
| Phase 3 never becomes ready | Oathkeeper image still pulling, config invalid, or a port taken | `docker logs u36-lab16-oathkeeper`; the global `remote_json` authorizer needs a default `payload` and `remote` |
| A6 honest `/admin/secret` call answers `200` | The admin rule's authenticator accepts anonymous | Keep the `jwt` authenticator with an empty key set on `/admin` |
| A6 forged call answers `404` | No rule matched: the `X-Forwarded-Host` and `-Proto` the driver sends must equal the rule URLs (`http`, `127.0.0.1:24114`), and `rules.yml` must have loaded | `docker logs u36-lab16-oathkeeper`; compare the headers with the `match.url` of the `public` rule |
| A7 injection denied | `text/template` could not render, or the authorizer rejected the duplicate key | Check `authorizer.log`; the payload must stay valid JSON after interpolation |
| `docker: name is already in use` | A previous run was killed before cleanup | `docker rm -f u36-lab16-oathkeeper` |

## Cleanup

`run.sh` kills every process it starts, removes the Oathkeeper container, and deletes the SQLite database on exit. If a run was interrupted:

```bash
docker rm -f u36-lab16-oathkeeper
pkill -f 'kratos serve'; pkill -f 'hydra serve'
rm -f kratos.sqlite kratos.sqlite*
```

The log files (`*.log`) are ignored by git. Hydra and Oathkeeper hold no persistent state; Kratos's SQLite database is removed.

## Extension exercises

1. **Close A1 as far as Kratos can.** Change the allow-list entry to end with `/` (`http://app.example.com:24110/dashboard/`) and rerun; show `-evil` is now rejected while the traversal URL is still accepted, then write the check your login UI needs to refuse it. Then add a deliberately wrong wildcard `http://*example.com` and show it admits `evilexample.com` (the suffix match), then fix it with the leading dot.
2. **Prove the A2 fix.** Set `log.level: error` and rerun A2; show the cookie no longer appears. Then argue why that is the wrong fix on its own (you lost a useful signal) and what a log pipeline should do instead.
3. **Measure A8 with rate limiting.** Put a simple rate limiter in front of Kratos login and show how many samples an attacker still needs to separate the two floors; decide the limit you would ship.
4. **A4 against Oathkeeper.** Replace the toy resource server with Oathkeeper's `jwt` authenticator, first keys-only and then with `trusted_issuers` and `target_audience`, and reproduce the ID-token acceptance and its fix against the real component ([[Lab 11 - Protecting an API with Oathkeeper]]).
5. **A6 end to end.** Put Envoy (or Nginx `auth_request`) in front of Oathkeeper and show the bypass only when the gateway forwards the client's `X-Forwarded-*`, and that stripping them closes it ([[08 - API Gateway Authorization]]).
6. **A7 with Keto.** Swap the toy authorizer for real Keto and reproduce the injection against a relation-tuple check, then rewrite the payload to use only the authenticated subject and a server-derived object.

## Key takeaways

- Every attack here reduces to trusting something the client controls: a `return_to` string, a token's `alg` header, a token's signature without its `aud`, a forwarded URL header, or request data templated into an authorization query.
- A path-prefix allowlist is not an allowlist: Kratos compares paths by prefix and never normalises them, so end entries with `/`, normalise `return_to` in the login UI, and write host wildcards with the leading dot.
- Logs are not a safe place for cookies or tokens; a credential in a log is a credential for whoever can read the log.
- Timing is a side channel: if the "not found" path is cheaper than the "wrong password" path, you have an account oracle. Equalise the work.
- Verify JWTs by pinning the algorithm and the key, and always check `iss` and `aud`; a signature alone proves nothing about who a token is for.
- Refresh-token rotation turns theft into a detectable, self-revoking event; treat `invalid_grant` on refresh as an incident.
- A gateway authorizer must evaluate the URL the gateway will actually serve, from headers only the gateway sets; and it must never build its decision from raw client input.

## Common misconceptions

- **"`allowed_return_urls` is an allowlist, so redirects are safe."** It is a prefix match; `/dashboard` admits `/dashboard/../admin` (A1).
- **"Only secrets leak; cookies in logs are fine."** A session cookie is a bearer credential; in the logs it is a login (A2).
- **"A failed login looks the same for everyone."** Not if the server skips the hash for unknown users (A8).
- **"If the signature verifies, the token is good."** The signature says who signed it, not who it is for, nor which algorithm you must use (A3, A4).
- **"A refresh token is just a long-lived password."** Reusing a rotated one burns the whole family in Hydra (A5).
- **"Oathkeeper sees the real request."** In decision mode it sees what the forwarding headers claim, from anyone who can reach the port (A6).
- **"Templating a header into the authorizer payload is harmless."** `text/template` does no escaping, so the client can inject JSON (A7).

## Self-check questions

1. Why does Kratos accept `return_to=.../dashboard/../admin` when the allowlist contains only `.../dashboard`, and what does the browser do with it?
2. What exactly leaks in A2, from which request, and why is a `warn` log line enough to matter?
3. In A8, why is the minimum a better oracle than the median, and what sets the floor for a real account?
4. How does the RS256-to-HS256 confusion work, and what single rule in the verifier defeats both it and `alg: none`?
5. Both the access token and the ID token in A4 are signed by Hydra. Which check separates them, and why can't you rely on `typ`?
6. In A6, what URL does Oathkeeper evaluate, and what must the gateway do to the client's forwarding headers?
7. In A7, the injected payload has two `"subject"` keys. Why does that change the decision?

> [!success]- Answers
> 1. The allowlist is a path-prefix check after scheme and host match, so `/dashboard/../admin` passes; the browser then normalises `/dashboard/../admin` to `/admin` and goes there.
> 2. The session cookie value, from a `POST` to a CSRF-guarded route that carries the cookie but no valid token; the `CSRFFailureHandler` logs `received_cookies` at `warn`. A cookie in a log is a replayable credential for anyone who reads logs.
> 3. The minimum removes scheduling noise and exposes the hard floor; for a real account the floor is the bcrypt verify time (cost 12, about 175 ms), while an unknown identifier has no hash and no floor.
> 4. The attacker builds a token with `alg: HS256` and signs it with an HMAC whose key is the server's RSA public key (which the verifier would hand to an HMAC routine). Pinning the accepted algorithm to RS256 and ignoring the header's `alg` defeats that and `alg: none`.
> 5. The audience: the access token's `aud` is the API, the ID token's `aud` is the client. You cannot rely on `typ` because Hydra stamps access tokens `typ=JWT`, not `at+jwt`, so a strict RFC 9068 `typ` check would also reject genuine tokens.
> 6. The URL built from `X-Forwarded-Proto/-Host/-Uri` (and `-Method`), which anyone reaching the API port can set. The gateway must strip every client-supplied `X-Forwarded-*` and set them itself, and keep the API port internal.
> 7. `text/template` does no escaping, so the client's header value closes the `object` string and adds a second `"subject"` key; the authorizer's JSON parser keeps the last value, so the attacker chooses the subject.

## Exercises

1. For each of A1 through A7, write one sentence naming the client-controlled value that was wrongly trusted, and one naming the server-controlled value the fix relies on instead.
2. Turn A5 into a detection rule: given Hydra's logs, write the condition that flags a refresh-token reuse and the alert you would send.
3. Extend A3's strict verifier to also check `iss`, `aud` and `exp`, and show it still accepts the genuine token and rejects a genuine token meant for another audience.
4. Write the one-paragraph incident note you would file if A2's leak were found in production: what is exposed, what you rotate, and what you change.

## What changed in your mental model?

Before: security bugs feel like exotic, rare events. After: they are the predictable result of trusting the wrong thing, and the same mistake wears many costumes. A redirect allowlist, a JWT header, a forwarded URL and an authorizer template are all places where a developer reached for the convenient value the client could set, instead of the authenticated, server-controlled one. Running each failure yourself, then watching one precise change close it, turns a list of warnings into a reflex: when a decision depends on input, ask who controls that input, and bind the decision to something the attacker cannot forge.

## Can you explain this to a teammate?

A teammate says: "We validate the `return_to`, we verify the JWT signature, and our gateway forwards the headers to the authorizer, so we're covered." In two minutes, using A1, A3/A4 and A6, show them that a prefix match is not validation, a signature is not an audience check, and forwarded headers are client input, and name the one-line fix for each.

## Red-team this design

> A team ships a product with Kratos, Hydra and an Oathkeeper gateway. Redirects are allow-listed by path prefix. Access tokens are JWTs that services verify by signature and expiry. The gateway forwards the incoming `X-Forwarded-*` headers to Oathkeeper's decision API, which is reachable on the cluster network. Authorization payloads to Keto are built by templating the request path and a tenant header into JSON. Logs ship to a shared bucket the whole company can read.

What can go wrong?

> [!success]- Discussion
> - **Prefix redirect allowlist (A1):** a crafted `return_to` reaches any path on the host; end entries with `/` and normalise `return_to` in the login UI, because Kratos has no exact-match mode.
> - **Signature-and-expiry-only verification (A3, A4):** algorithm confusion and ID-token-as-access-token both get in; pin the algorithm and check `iss`/`aud`.
> - **Forwarded headers to a reachable decision API (A6):** any client (or any pod) can make Oathkeeper evaluate a permissive URL; keep the API port internal and have the gateway set the headers itself.
> - **Templating request data into Keto payloads (A7):** a client injects JSON and rewrites the authorization question; build payloads only from authenticated, server-controlled values.
> - **Company-readable log bucket (A2):** CSRF-failure logs and anything else carry cookies and tokens; scrub secrets and restrict the bucket. Taken together, the product trusts client input at four layers; each fix replaces it with a server-bound value.

## Common interview and system-design question

*"Walk me through how you would attack an OAuth- and gateway-based system, and how you would defend each step."* A strong answer moves through the layers this lab exercises: redirect handling (exact-match allowlists, not prefixes), token verification (pin the algorithm, check `iss`/`aud`/`exp`, reject ID tokens at resource servers), refresh-token hygiene (rotation with reuse detection), and the gateway (evaluate the served URL from gateway-set headers, keep the decision API internal, never template client input into authorization payloads). It treats logs as a credential surface, and timing as a side channel to equalise. Strong candidates connect each attack to the single principle that a decision must be bound to something the client cannot forge, and they know which of these are real, verified Ory behaviours versus misconfigurations ([[12 - OAuth Attacks and the Security BCP]], [[13 - JWT Validation and Attacks]]).

## What to build next

Do [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]], which returns to building rather than breaking: a native CLI that logs in safely as a public client. To go deeper on the defences, revisit [[Lab 11 - Protecting an API with Oathkeeper]] and the threat models in Module 08, starting with [[01 - Threat Model - Password Authentication]].

**Next:** [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]
