#iam-ory #capstone

# Capstone test plan

> [!abstract] What you will learn
> - How to turn requirements, known gaps and a threat model into a test plan where every line has a check: chapter 01's requirements R1 to R12, constraints N1 to N8 and gaps G1 to G12, and the attack vectors T1 to T38 of [[11 - Capstone Security Review and Threat Model]].
> - Four layers of checks and what each can prove: configuration checks against chapter 06's manifests, automated checks against a local Kratos, Hydra and Keto v26.2.0, read-only live checks of the public hostnames, and manual checks that need the deployed homelab.
> - A runnable harness (one Python file, standard library only) that boots Ory with chapter 06's configuration for any auth-host and schema variant, plays the browser, the login UI and Envoy's route table, and prints PASS, FAIL, KNOWN, RISK, SKIP or MANUAL for every check.
> - A captured run with the configuration matrix of all five chapter 06 variants, 32 automated checks, four live checks that fail today, and the 30 manual post-deploy checks.
> - How the KNOWN status keeps Ory's documented behaviour visible without letting it pass silently, and where each such line's real control lives.

## The problem

[[01 - Capstone Requirements and Inventory]] ended with requirement N6: "The platform passes its own threat model and test plan; one key rotation and one restore drill have been done". [[11 - Capstone Security Review and Threat Model]] wrote the threat model. This chapter writes the test plan, and the test plan has to do three things the earlier chapters' demos did not.

It has to test the configuration you will deploy, not a demo's configuration. Every chapter so far ran Ory with a config file written for that chapter; if chapter 06's manifests drift from what was tested, nothing notices. It has to cover every variant still open, because you have not chosen between host-only and parent-domain cookies, or between schemas. And it has to be honest about what a laptop cannot test: a NetworkPolicy, the tunnel path, a real passkey, a restore. A test plan that shows only green lines for the parts that are easy to test is worse than none, because it looks finished.

## How the plan is built

| Layer | What runs | What it can prove | Where |
|---|---|---|---|
| Configuration | The harness reads chapter 06's base manifests and components and checks the hardening settings and the schema | The deployed configuration is the tested one | Laptop or CI |
| Local automated | Kratos, Hydra and (with `--keto`) Keto v26.2.0 on `127.0.0.1:24950` to `24957`, configured from chapter 06, never with `--dev`; the harness plays the browser, the login UI, the tools and Envoy's route table | Ory's behaviour under that configuration: cookies, redirects, flows, tokens, revocation, the admin surface | Laptop or CI |
| Live read-only | `GET` and `HEAD` requests to the public hostnames (`--live`) | The edge gaps of chapter 01 are closed (or still open) | Anywhere with internet access |
| Manual post-deploy | A numbered list, M01 to M30, printed by the harness | What needs the cluster, the tunnel, a browser with a passkey, a second device, or a restore | After deployment, by you |

Every check prints one status:

| Status | Meaning | What you do |
|---|---|---|
| PASS | The control works | Nothing |
| FAIL | A control is missing | Fix before go-live; the harness exits with status 1 |
| KNOWN | Ory v26.2.0 behaves this way by design or by an unfixed bug; the control lives outside Ory, and the line names it | Make sure the named control exists (usually a MANUAL check) |
| RISK | Works as configured, but the variant you chose carries a residual risk | Accept it in writing ([[11 - Capstone Security Review and Threat Model]] D1) or change the variant |
| SKIP | Not applicable to this variant (for example password checks under schema S2) | Run the variant that applies, or the MANUAL equivalent |
| MANUAL | Needs the deployed homelab | Do it after deployment and write down the date |

KNOWN is the status that makes this plan different from a demo. Twenty wrong passwords without a `429` is not a bug in your configuration, but it is not a pass either: it is a vector (T2) whose control is an edge rate limit. Printing it as KNOWN with the control's name keeps it on the list until M07 proves the control.

## The map: requirements, constraints and gaps

From the captured run below. Automated checks are H (local) and L (live); M are manual.

| ID | Requirement or gap (chapter 01) | Checks | Note |
|---|---|---|---|
| R1 | Every tool requires an Ory-backed login on every hostname | H18, M03, M11, M26 | H18 proves the OIDC path; only M03 proves "every hostname" |
| R2 | Sign-in with GitHub | M09 | Needs a real GitHub OAuth App ([[07 - Federating GitHub]]) |
| R3 | Password, verification and recovery, or ruled out | H08, H09, M28 | Mail delivery needs the relay (G10) |
| R4 | MFA with TOTP and passkeys | H27 (with `--mfa`), M10 | Passkeys need a real authenticator |
| R5 | Who may sign in is decided in one place | H07 | Registration off; the GitHub gate is chapter 07 D1, checked after deployment by M09 |
| R6 | RBAC and ReBAC with Keto | H29 (with `--keto`) | Chapter 03's model |
| R7 | Session management and logout | H04, H23, H24, M11 | Tool sessions only after deploy; logout options are chapter 09 D4 (Grafana, Airflow) and chapter 08 D6 (the wall) |
| R8 | API access with OAuth 2.0 and OIDC | H17 to H20, H22, H26 | Includes chapter 10's middleware tests |
| R9 | Tools without a login are protected at the gateway, with no way around | M03 | Gateway variant of chapter 08 D1 (which closes chapter 02 D1) |
| R10 | Offboarding within a known time | H23, M12 | H23 covers Ory; M12 times the whole runbook |
| R11 | Identity events recorded and searchable | M16, M29 | Depends on chapter 13 D6 |
| R12 | Break-glass access | M17 | Chapter 13 D9 |
| N1 | Open-source Ory v26.2.0 only | H01 | |
| N2 | Deployed with the existing stack | H02, H03 | Configuration read from chapter 06 |
| N3 | HTTPS only, redirects and HSTS | H04, L01, L02, M05 | L01 and L02 FAIL today |
| N4 | Admin APIs only from named callers | H02, H14, H15, M01, M02, M24 | H14 is KNOWN: the API answers anyone who reaches it |
| N5 | Backups and one rehearsed restore | M13 | |
| N6 | Threat model, test plan, one rotation and one restore drill | M13, M14 | This chapter and chapter 11 cover the first half |
| N7 | Credential-bearing logs filtered or protected | H13, H30, M06 | H13 is KNOWN: Kratos does log the cookie |
| N8 | Load, failure and recovery written down | M18 | |
| G1 | No HSTS | L01, M05 | FAIL on 2026-12-03 |
| G2 | Plain HTTP answers `200` | L02, M05 | FAIL on 2026-12-03 |
| G3 | Airflow cookie without `Secure` | L03, M05 | FAIL on 2026-12-03 |
| G4 | Public Grafana with only its own login | M26 | Chapter 09 D3 (break-glass form) and D5 (public hostnames) |
| G5 | Public Airflow shared `admin` login | M26 | Chapter 09 D3 and D5 |
| G6 | vmui and VictoriaLogs without login | M06 | Also `metrics.sunny`, M22 (chapter 08 D3, which closes chapter 02 D7) |
| G7 | No NetworkPolicy | M01, M04 | |
| G8 | No Postgres backups | M13 | |
| G9 | Version disclosure | L04, M27 | RISK: a decision, not a defect |
| G10 | No mail relay | M28 | |
| G11 | No alerting | M29 | |
| G12 | Public DNS reveals the internal gateway address | M27 | Information only |

## The map: attack vectors

Each vector of [[11 - Capstone Security Review and Threat Model]] with its checks. "Automate after deploy as" says how a MANUAL check can become a scheduled one later (decision D2 below).

| Vector | Checks | Automate after deploy as |
|---|---|---|
| T1 Plain HTTP, no HSTS | H06, L01, L02, M05 | `--live` on a schedule |
| T2 Credential stuffing | H09, H10, M07 | A synthetic login burst against a test identity, expecting `429` |
| T3 Timing enumeration | H11 | Same harness check against the deployed Kratos |
| T4 Device-code phishing | H31 | |
| T5 Cookie reach and tossing | H04, H05 | `--auth-host` matrix in CI |
| T6 Header forgery | M03, M04 | A probe pod in another namespace sending forged headers |
| T7 Tunnel bypass | M03 | A scheduled request through the public hostname expecting the login page |
| T8 Admin API abuse | H14, H15, H16, M01, M02 | A probe pod expecting connection refused |
| T9 Direct database access | M24 | A LAN probe expecting `pg_hba` rejection |
| T10 Credentials in logs | H13, H30, M06 | The chapter 13 log-scan query |
| T11 Spoofed client address, suppressed events | H12, M08 | |
| T12 GitHub stranger, removed person | H07, M09 | |
| T13 Unverified GitHub email | M09 | A mapper unit test with an unverified email |
| T14 GitHub compromise or outage | M09 | |
| T15 Token misuse at an API | H20, H25, H26 | |
| T16 Revocation delay | H26 | |
| T17 Logout and offboarding gaps | H23, M11, M12 | |
| T18 Code interception | H19, H21 | |
| T19 CLI refresh theft | H22 | |
| T20 CI credential abuse | H17, H25, M20 | `audit.py` on every client change |
| T21 ServiceAccount assertion reuse | M20 | |
| T22 Login and consent UI flaws | H25, M15 | A header check on the UI pages |
| T23 `return_to` prefix matching | H06 | |
| T24 Secrets and keys | H02, H16, M14 | |
| T25 Backups | M13 | |
| T26 Supply chain and drift | H02, M19 | Digest comparison in CI |
| T27 Denial of service | M17, M18 | |
| T28 Keto abuse | H32, M01 | |
| T29 Envoy OIDC third session | M21 | |
| T30 Oathkeeper traps | M21 | A rule linter over the Oathkeeper rules |
| T31 Cloudflare Access trust | M21 | |
| T32 Repudiation | M16 | |
| T33 TOTP replay and guessing | H28, M07 | |
| T34 Outbound leaks | M25 | |
| T35 Passkey RP ID too broad | H05, M10 | |
| T36 Self-service privilege escalation | M30 | |
| T37 `metrics.sunny` | M22 | A scheduled request expecting refusal |
| T38 Polis takeover | M23 | Chapter 08's SAML tests against the deployed Polis |

The harness checks this map itself: its summary line lists any ID from chapters 01 and 11 without a check, and the captured run below says "none".

## The harness

`demos/10-capstone/12-test-plan/harness.py` (910 lines, Python 3 standard library) with a short `run.sh` wrapper. It:

1. Reads chapter 06's manifests: the auth-host component (`--auth-host a|b|c`), the schema component (`--schema s1|s2|s3`), and the twelve hardening settings in the base (H02). It refuses to trust its own configuration if any is missing.
2. Writes Kratos and Hydra configuration from them (Hydra with PKCE enforced, exact scopes, private IP ranges refused, medium user codes; Kratos with registration off, the component's base URL, cookie domain, allowed return URLs and password policy), adds TOTP with `--mfa` and Keto with chapter 03's model with `--keto`, and starts the binaries without `--dev`, bound to `127.0.0.1`.
3. Plays three roles: the browser (a cookie jar that follows redirects), the login and consent UI (it turns Hydra's challenges into Kratos flows and accepts consent through Hydra's admin API), and Envoy Gateway (chapter 06's route table maps `https://auth.lab.sanskararora.in/...` to the right local port).
4. Registers chapter 03's candidate clients (Grafana, Airflow, the gateway, `homelab-cli`, `ci-deployer` with a fresh P-256 key) and runs the checks.
5. Prints the manual list and, with `--by-threat`, the checks behind every vector; with `--matrix`, it first boots all five auth-host and schema combinations and prints their cookie and redirect behaviour.

The routing is the part that makes the local run mean something for the deployment: requests go where chapter 06's `HTTPRoute` would send them, and nothing else is reachable.

```python
ROUTES = [("/self-service/", "k"), ("/sessions/", "k"), ("/schemas", "k"), ("/.well-known/ory/", "k"),
          ("/oauth2/", "h"), ("/userinfo", "h"), ("/.well-known/openid-configuration", "h"), ("/.well-known/jwks.json", "h")]
AUTH_HOSTS = {"auth.lab.sanskararora.in", "auth.sanskararora.in"}


def local(u):
    """Map a URL on the auth host to the local port Envoy's HTTPRoute would send it to (None: UI or elsewhere)."""
    p = urllib.parse.urlsplit(u)
    if p.hostname in AUTH_HOSTS:
        for prefix, svc in ROUTES:
            if p.path.startswith(prefix):
                return ("127.0.0.1", KP if svc == "k" else HP)
        return None
```

A check is a few requests and one `result()` call naming the IDs it covers. H23, the offboarding check, as an example (dedented, with the message shortened):

```python
d1 = req("DELETE", f"http://127.0.0.1:{KA}/admin/identities/{rid}/sessions").status
d2 = req("DELETE", f"http://127.0.0.1:{HA}/admin/oauth2/auth/sessions/login?subject={rid}").status
d3 = req("DELETE", f"http://127.0.0.1:{HA}/admin/oauth2/auth/sessions/consent?subject={rid}&all=true").status
w = req("GET", f"http://127.0.0.1:{KP}/sessions/whoami", headers={"X-Session-Token": tj}).status
at, rt = introspect(t.get("access_token", "")).get("active"), introspect(t.get("refresh_token", "")).get("active")
ok = (d1, d2, d3) == (204, 204, 204) and w == 401 and at is False and rt is False
result("H23", "PASS" if ok else "FAIL", "R7 R10 T17", f"offboarding calls {d1}/{d2}/{d3}: ...")
```

Options:

| Option | Effect |
|---|---|
| `--auth-host a\|b\|c` | Chapter 06 auth-host component (default `b`) |
| `--schema s1\|s2\|s3` | Chapter 06 schema component (default `s1`) |
| `--mfa` | Adds TOTP with `required_aal: highest_available` (H27, H28) |
| `--keto` | Starts Keto with chapter 03's model in strict mode (H29, H32) |
| `--live` | Read-only `GET` and `HEAD` to `sanskararora.in`, `grafana.sanskararora.in`, `airflow.sanskararora.in` (L01 to L04) |
| `--matrix` | Boots all five chapter 06 variants first and prints their cookie, `return_to` and identifier behaviour |
| `--by-threat` | Prints the checks behind every vector T1 to T38 |

## Seeing it: the full plan against v26.2.0

```bash
cd demos/10-capstone/12-test-plan
./run.sh --matrix --mfa --keto --live
```

Output (Linux 6.12, Python 3.13.5, Go 1.27.4 for H26, OpenSSL for the CI client key, Kratos, Hydra and Keto v26.2.0 built from the release tags, captured 2026-12-03; repeated runs, including two on 2026-12-04, differed only in H11's count of fast unknown-identifier logins, between 4 and 8 of 12, which is random by design; the exit status was 1 every time because of L01 to L03):

```text
capstone test harness, run on 2026-12-03: hydra v26.2.0, kratos master, keto v26.2.0, Python 3.13.5
configuration under test: chapter 06 components auth-host-b-lab-cookie + schema-s1-email (auth host auth.lab.sanskararora.in, cookie domain lab.sanskararora.in, 5 allowed return URLs); MFA on (TOTP, required_aal highest_available); Keto on; no --dev

== Configuration matrix: every auth-host and schema component of chapter 06 (cookie, return_to, login identifier)
  auth host / schema     cookie Domain          static sites get cookie  https:evil.example  login identifiers that work
  A / s1                 (host-only)            no                       refused             ravi@example.com, RAVI@EXAMPLE.COM
  B / s1                 lab.sanskararora.in    no                       refused             ravi@example.com, RAVI@EXAMPLE.COM
  C / s1                 sanskararora.in        yes                      refused             ravi@example.com, RAVI@EXAMPLE.COM
  B / s2                 -                      -                        refused             none (no password method)
  B / s3                 lab.sanskararora.in    no                       refused             ravi

== Automated local checks (Kratos and Hydra v26.2.0 with the configuration above)
  H01  PASS   N1            open-source binaries: hydra v26.2.0, kratos master (built from the v26.2.0 tag), keto v26.2.0
  H02  PASS   N2 N4 T24 T26 chapter 06 base sets 12 of 12 hardening settings the harness relies on
  H03  PASS   N2            schema s1-email in chapter 06 equals chapter 03's validated candidate: True
  H04  PASS   N3 R7 T5      Set-Cookie ory_kratos_session: Secure=True HttpOnly=True SameSite=Lax Domain=lab.sanskararora.in Max-Age=86399 (persistent; lifetime is chapter 03 D5)
  H05  PASS   T5 T35        hosts that receive the session cookie: auth.lab.sanskararora.in metrics.lab.sanskararora.in grafana.lab.sanskararora.in
  H06  KNOWN  T1 T23        return_to accepted for: allowed tool URL, dot segments under an allowed prefix; refused: 6 of 8 probes (KNOWN: the UI must normalise return_to before use, C2; plain HTTP must never reach Kratos, C1)
  H07  PASS   R5 T12        self-service registration: HTTP 400 Registration is not allowed because it was disabled.
  H08  PASS   R3            password login by identifier: ravi@example.com=200, RAVI@EXAMPLE.COM=200
  H09  PASS   R3 T2         settings: 12-character password -> 400 "The password must be at least 15 characters long, but got 12"; random 32-character password -> 200 (breach check at api.pwnedpasswords.com reached)
  H10  KNOWN  T2            20 wrong passwords for one identifier: 20 x 400, 0 x 429 (no rate limit in open-source Kratos; control C6 at the edge, M07)
  H11  KNOWN  T3            logins answered in under 50 ms: unknown identifier 5 of 12, known identifier with a wrong password 0 of 12 (random delay centred on 0; control C7)
  H12  KNOWN  T11           login sent with X-Forwarded-For 203.0.113.7: session device ip_address = 203.0.113.7 (control C8: the edge overwrites these headers, M08)
  H13  KNOWN  T10 N7        POSTs without a CSRF token carrying a session cookie -> HTTP 403, 303; cookie value in Kratos's log at info: True (control C5: Fluent Bit filter or log-store login, M06)
  H14  KNOWN  T8 N4         Kratos admin API without credentials: HTTP 200, password hash returned: $2a$... (control C3: NetworkPolicy, M01)
  H15  PASS   N4 T8         public ports do not serve admin APIs: Kratos public /admin/identities -> 307, Hydra public /admin/clients -> 404 (route /admin nowhere, M02)
  H16  KNOWN  T8 T24        Hydra admin API without credentials returns the ID-token signing key set; private parts (d, p, q) present: True (control C3; anyone there can forge ID tokens offline)
  H17  PASS   R8 T20        discovery issuer https://auth.lab.sanskararora.in/; dynamic client registration POST /oauth2/register -> 404
  H18  PASS   R1 R8         Grafana-style login through Hydra and Kratos: 7 hops, one password form, ID token sub = Kratos identity ID: True, amr=['password']
  H19  PASS   T18 R8        homelab-cli without PKCE: invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a 
  H20  PASS   R8 T15        homelab-cli asks for homelab.*: invalid_scope: The requested scope is invalid, unknown, or malformed. The OAuth 
  H21  PASS   T18           loopback redirect: 127.0.0.1 with any port -> login form shown; localhost -> invalid_request: The request is missing a required parameter...
  H22  PASS   R8 T19        CLI refresh rotates (True); reusing the old refresh token -> 400, and the whole family is revoked (new refresh token active=False)
  H23  PASS   R7 R10 T17    offboarding calls 204/204/204: Kratos session -> whoami 401; CLI access token active=False, refresh token active=False (tool sessions: M11, M12)
  H24  PASS   R7            second client in the same browser gets a code without a form: True; after Kratos logout the next login shows the form: True; a Kratos session without Hydra's remembered login still gets the form (Kratos sets refresh=true): True
  H25  PASS   T20 T22 T15   audit.py on 5 registered clients: 0 HIGH, 2 MEDIUM, 6 INFO; client IDs equal to an API audience or a subject: none
  H26  PASS   R8 T15 T16    chapter 10 authn middleware unit tests: ok   (audience, token_use, unknown client, fail closed, cache delay, PATs, JWT checks)
  H27  PASS   R4            TOTP enrolment 200; password-only session whoami -> 403 session_aal2_required; TOTP step -> 200, aal=aal2
  H28  KNOWN  T33           the same TOTP code used again in a second login -> 200 (codes are not single-use; control C6 rate limit and short windows, residual RR9)
  H29  PASS   R6            Keto OPL model: ravi administer grafana=True, kabir use grafana=False (writes [201, 201])
  H30  PASS   N7 T10        Kratos and Hydra logs at info contain no passwords or configured secrets: True
  H31  KNOWN  T4            device user code 8 letters; typed in lower case -> 400 (the device page must upper-case input, C16); confirmation in a browser with a remembered login needed no password: True (chapter 05 D4 decides; residual RR6)
  H32  KNOWN  T28           Keto write API: tuple with a relation the model does not declare -> 201; unknown namespace -> 404; no credentials asked (controls C3 and C15: NetworkPolicy and a reviewed tuple writer)

== Live read-only checks of the public hostnames (GET and HEAD only)
  L01  FAIL   G1 N3 T1      Strict-Transport-Security missing on: sanskararora.in, grafana.sanskararora.in, airflow.sanskararora.in
  L02  FAIL   G2 N3 T1      plain HTTP not permanently redirected to HTTPS on: sanskararora.in (200), grafana.sanskararora.in (200), airflow.sanskararora.in (200)
  L03  FAIL   G3            Airflow session cookie Secure: False (cookie set: True)
  L04  RISK   G9            version reported without login by: grafana.sanskararora.in, airflow.sanskararora.in

== Manual post-deploy checks (30, not run here; each needs the deployed homelab or a real browser)
  M01  N4 G7 T8 T28  From a throwaway pod in another namespace (explicit --kubeconfig): connections to kratos-admin:4434, hydra-admin:4445 and keto write 4467 fail; from identity-ui and labelled API namespaces they succeed
  M02  N4 T8         Through Envoy and through the tunnel: GET https://<auth host>/admin/identities and /admin/clients are not routed (404 from the gateway, never 200 or 307)
  M03  R1 R9 T6 T7   For every tool hostname on every path (LAN via Envoy, public via the tunnel): an unauthenticated request ends at the login page, never at the tool
  M04  T6 G7         For every header-trusting tool: a request with a forged X-Auth-User sent around the gateway (from another pod, through the tunnel) is refused
  M05  N3 G1 G2 G3 T1 Live: every login hostname answers HTTP with a permanent redirect to HTTPS and sends Strict-Transport-Security (harness --live, L01 and L02)
  M06  N7 G6 T10     VictoriaLogs: a query for received_cookies, ory_st_, ory_at_, ory_rt_ and message_subject over the last 14 days returns nothing; unauthenticated GET of logs.lab returns the login page
  M07  T2 T33        Edge rate limits: the 21st wrong password (or TOTP code) for one identifier from one address within a minute returns 429 at Envoy and at Cloudflare
  M08  T11           Client-IP and trace headers: a login sent with X-Forwarded-For, True-Client-IP, Cf-Connecting-IP and traceparent ...-00 records the real address in the session's devices and still emits the event
  M09  R2 T12 T13 T14 GitHub: sign-in with an allowed account works, a stranger's is refused, a removed person is deactivated (chapter 07 runbook)
  M10  R4 T35        Passkeys in a real browser: enrolment on the auth host, sign-in, and a ceremony started from another *.lab host is refused for the chosen RP ID
  M11  R1 R7 T17     Grafana and Airflow: OIDC login with PKCE and ID-token validation on; logout behaviour matches chapter 05's table for the chosen design; back-channel tokens accepted or the gap written down
  M12  R10 T17       Offboarding drill: the chapter 13 runbook ends Kratos sessions, Hydra grants, tool sessions and PATs within the written-down time
  M13  N5 N6 T25 G8  Restore drill into a scratch database: identities, keys and clients come back; the post-restore policy (chapter 13 D5) is applied
  M14  N6 T24        Key rotation drill: Hydra signing key rotated with forced re-login; JWKS and new tokens agree
  M15  T22           Login, consent and settings pages send frame-ancestors 'none' (or X-Frame-Options DENY), a nonce-based CSP and Cache-Control no-store
  M16  R11 T32       Identity events: a login, a failed login, an admin identity change and a session revocation each appear in the chosen event store (chapter 13 D6)
  M17  R12 T27       Break-glass: with Kratos and Hydra scaled to zero, the repair path chosen in chapter 13 D9 still works
  M18  N8 T27        Failure drill: one node drained; logins keep working (two replicas) or the outage matches the written expectation
  M19  T26           Images: deployed digests equal the pinned ones; govulncheck or the chosen scan runs on each new image
  M20  T20 T21       Trust records and machine clients match the inventory (chapter 10 D3); no allow_any_subject; CI workflows on pull requests cannot read deploy credentials
  M21  T29 T30 T31   Only for the chosen gateway variant: Envoy OIDC logoutPath ends the gateway session; Oathkeeper rules set trusted_issuers, target_audience, required exp and headersToExtAuth has no x-forwarded-*; origins validate Cf-Access-Jwt-Assertion
  M22  T37           metrics.sunny: removed, or refused without the chosen gate (chapter 02 D7)
  M23  T38           Only if B2B runs on the homelab: Polis replay and audience-prefix tests from chapter 08's SAML threat model fail closed
  M24  T9 N4         From a LAN device: psql as kratos, hydra and keto roles to pg-lan is refused (pg_hba or no LAN Service)
  M25  T34           Web hook targets and back-channel URIs are the listed in-cluster Services only; SMTP relay authenticated; courier logs at info carry no codes during an SMTP outage
  M26  G4 G5 R1      Grafana and Airflow public logins replaced: their local password forms are disabled or behind the chosen gate
  M27  G9 G12        Version endpoints and the private DNS answer: decided and, if hidden, checked with --live L04
  M28  G10 R3        Mail: recovery and verification codes arrive from a sender with SPF and DKIM, or the flows are disabled as decided
  M29  G11 R11       Alerting: a burst of failed logins and an admin-API call from an unexpected namespace each raise an alert
  M30  T36           Self-service settings cannot change metadata or credentials of another kind; admin JSON patches to /credentials are refused by your tooling

== Summary: 22 PASS, 10 KNOWN, 1 RISK, 3 FAIL, 0 SKIP; 30 manual; IDs from chapters 01 and 11 without any check: none
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **The matrix shows the cookie decision in one table.** Option A gives a host-only cookie and B a cookie for every `*.lab` host; only C sends it to the static sites. In all five variants `https:evil.example` is refused, because every allowed entry on the auth host sits under `/ui/`. Schema S3 accepts only the username as the login identifier, S1 accepts the email in any case, and S2 has no password at all.
- **H01 to H03 are the drift checks.** The harness found all twelve hardening settings in chapter 06's base and the schema identical to chapter 03's. If either fails, nothing after it is trustworthy.
- **H04 to H13: the browser side.** The cookie is `Secure`, `HttpOnly`, `SameSite=Lax`, persistent for 24 hours (chapter 03 D5 is still open, so this is the default `session.lifespan`). H06 is KNOWN because Kratos accepts a `return_to` that climbs out of `/ui/` with dot segments. H10 to H13 are the four KNOWN behaviours whose controls live at the edge or in the log pipeline: no rate limit, the timing difference (5 of 12 unknown-identifier logins under 50 ms, none for a known one), a client-chosen `X-Forwarded-For` recorded as the session's address, and a session cookie value written to Kratos's log.
- **H14 to H17: the admin surface.** Kratos's admin API returns a password hash without credentials, and Hydra's returns the signing key with its private parts; both are KNOWN because their only control is the network (M01). The public ports do not serve the admin APIs; Kratos's public port answers `/admin/` with a `307` that reveals the admin URL, so the route table must never send `/admin` anywhere. There is no dynamic client registration.
- **H18 to H24: the OAuth and session side.** One login form serves Grafana; PKCE, exact scopes and the loopback rules hold for `homelab-cli`; refresh-token reuse revokes the whole family; the three offboarding calls end the Kratos session and the CLI's tokens; single sign-on works through Hydra's remembered login and ends at Kratos logout.
- **H25 to H32:** the client registrations pass `audit.py` (two MEDIUM lines for `skip_consent` on Grafana and Airflow, one option of chapter 05 D3); chapter 10's middleware tests pass; TOTP lifts a session to `aal2` but the same code works again (H28); Keto answers correctly but accepts a tuple with an undeclared relation from anyone (H32); device codes must be upper-cased by your page and are confirmed without a password in a browser with a remembered login (H31).
- **L01 to L04 fail or warn, and should.** On 2026-12-03 the public hostnames have no HSTS, answer plain HTTP with `200`, set Airflow's session cookie without `Secure`, and report Grafana's and Airflow's versions. These are chapter 01's G1, G2, G3 and G9, and the reason the exit status is 1.
- **M01 to M30** are the manual checks; each names the IDs it covers, so the map tables above are generated from the same data.
- **The summary** counts 22 PASS, 10 KNOWN, 1 RISK and 3 FAIL, and confirms that no ID from chapters 01 and 11 is without a check.

## Running it for your variant

The default run tests auth-host B with schema S1. Before you deploy, run the combination you chose, with the options that match your decisions:

```bash
./run.sh --auth-host a --schema s3 --mfa --keto          # host-only cookie, username schema, TOTP, Keto
./run.sh --auth-host c --by-threat                       # public auth host: H05 turns RISK
./run.sh --schema s2                                     # GitHub and passkeys: password checks SKIP, PKCE and device checks still run
```

Under schema S2 the password-based checks are skipped and the OAuth checks accept the login through Hydra's admin API instead of a password form, so H19 to H21 still run; R2 and R4 then rest on M09 and M10. Change chapter 06's manifests and the harness follows: it reads them on every run.

## Manual post-deploy checks

The list is printed by every run (M01 to M30 above) and kept in `harness.py` so that the IDs never drift from the map. Do them after the first deployment and after every change to a decision they name, write the date next to each in the place chapter 11's D1 chose, and treat any that fails as a FAIL. Four of them need special care:

- **M01 and M04** run from a throwaway pod in another namespace. Use a kubeconfig you pass explicitly (`--kubeconfig`), never the default context, and delete the pod afterwards.
- **M06** is a query in VictoriaLogs for credential patterns; if it finds anything, treat the matching sessions as stolen and revoke them before fixing the filter.
- **M13** restores into a scratch database, never over the live one, and then applies the post-restore policy of chapter 13 D5 to that copy.
- **M21** depends on your chapter 08 D1 choice (which closes chapter 02 D1: A Envoy OIDC, B Oathkeeper, C your own authorizer, D Envoy `basicAuth`); only the line for your gateway variant applies, and D has none.

## How it looks in Ory

- **Kratos** is tested through its public flows exactly as a browser and a UI would drive them; the admin API is used only where an operator would use it (creating the test identity, offboarding) and to prove it is unauthenticated (H14).
- **Hydra** is tested with chapter 03's real client registrations, through the authorization, token, device and introspection endpoints; `audit.py` from [[03 - Threat Model - OAuth Clients]] reviews the registrations (H25).
- **Keto** is tested with chapter 03's model in strict mode, for both a correct answer (H29) and its unauthenticated write API (H32).
- **Oathkeeper and Polis** have no local checks here: they are variants, and their checks (M21, M23) need the deployed gateway or the B2B extension. Their own demos in Module 04 and [[08 - Threat Model - Enterprise SAML Federation]] are the place to test them before choosing them.

## In the homelab

- The harness never talks to a Kubernetes cluster. The live checks only send `GET` and `HEAD` requests to three public hostnames.
- It needs `demos/bin` with Kratos, Hydra and Keto v26.2.0 (`demos/build-ory.sh`, or `ORY_BIN`), Python 3.13, OpenSSL, and Go 1.27 for H26. It writes only to `tmp.run/` next to itself and deletes it on exit; the ports are `24950` to `24957`.
- H09 needs outbound access to `api.pwnedpasswords.com`, because chapter 06's password policy sets `ignore_network_errors: false`. Without it, H09 fails with the breach-check error, which is also what your users would see.
- After deployment, the natural next step is to run the same checks against the deployed hostnames from inside the LAN; the harness is structured so that `local()` is the only function that would change.

## Failure modes

| Symptom | Likely cause |
|---|---|
| H02 FAIL names a setting | Chapter 06's base changed; the harness no longer tests what you deploy. Restore the setting or update the harness deliberately |
| H03 FAIL | The schema in the Flux component differs from chapter 03's validated file |
| Every check after H07 fails with connection errors | A binary exited at start; read `tmp.run/kratos.log` (kept only while the run is alive) or run with a breakpoint before `stop_all()` |
| H09 FAIL with a breach-check message | No egress to `api.pwnedpasswords.com` |
| H26 SKIP | Go not on `PATH` |
| H27 to H29 and H32 SKIP | Run with `--mfa` and `--keto` |
| L01 to L03 FAIL | Expected until chapter 01 G1 to G3 are fixed |
| "address already in use" | Another run, or another demo, is using 24950 to 24957 |

## Debugging

- Run one variant at a time and read the line's text: each check prints what it saw (status codes, cookie attributes, hosts), not only the verdict.
- To see a flow's hops, call `ui_flow()` in a Python shell after `boot()`; it returns the final URL, every hop and a note.
- When a KNOWN line changes to PASS after an Ory upgrade, the upstream behaviour changed: re-read the corresponding row of chapter 11 before removing the control.

## Decisions for you

This chapter adds three decisions. It does not choose the variant to test; that follows from chapter 02 D3, chapter 03 D1 and D6, and chapter 01 D4.

### D1. Where the harness runs

| Option | Pros | Cons |
|---|---|---|
| A. On your laptop before every change to the identity manifests | No new infrastructure | Easy to skip; no record |
| B. In CI on the lab repository for every change under `apps/homelab/identity` | Every change is tested against the configuration it ships; a record per commit | CI needs the Ory binaries (build or cache them) and egress for H09; `--live` should not run on every commit |
| C. B plus a scheduled run with `--live` | The edge gaps are watched continuously | One more scheduled job; failures until G1 to G3 are fixed |

Related: chapter 13 D1 (update tracking), [[15 - Threat Model - CLI Tools and CI Pipelines]] for the CI job's own credentials (it needs none for the local checks).

### D2. Which manual checks become automated after deployment

| Option | Pros | Cons |
|---|---|---|
| A. Keep all 30 manual, done after deployment and after each change | Simplest; no probes in the cluster | Drift goes unnoticed between reviews |
| B. Automate the network probes (M01, M02, M04, M24) as a CronJob in a dedicated namespace | NetworkPolicy regressions are caught within a day | A pod whose job is to attempt forbidden connections; it must hold no credentials |
| C. B plus external synthetic checks for the public paths (M03, M05, M07, M22) | Edge and tunnel regressions caught too | Synthetic traffic in your logs and rate limits; a test identity to maintain |

Related: chapter 13 D8 (alerting), chapter 11 D2 (the go-live gate).

### D3. Which statuses block a deployment

| Option | Pros | Cons |
|---|---|---|
| A. Only FAIL blocks | Clear; KNOWN and RISK stay informational | A KNOWN line whose control is missing passes silently |
| B. FAIL blocks; every KNOWN must name a MANUAL check with a date | Ory's gaps are tied to proof that their controls exist | Needs the manual list kept current |
| C. B, and every RISK must have a written acceptance (chapter 11 D1) | Residual risks cannot be deployed by accident | The most paperwork |

## Key takeaways

- A test plan is a map first: every requirement, gap and vector gets at least one check, and the harness itself reports any ID without one.
- Test the configuration you deploy. Reading chapter 06's manifests turns every run into a drift check as well as a behaviour check.
- Statuses need more than pass and fail. KNOWN keeps Ory's by-design behaviour visible and names the control that must exist elsewhere.
- Variants are first-class: the same checks run against every auth-host and schema option, so choosing one is a decision with evidence.
- What a laptop cannot test is written down as numbered manual checks, not left out.
- Four checks fail today against the live hostnames; they are chapter 01's gaps and the first two are go-live blockers.

## Common misconceptions

- **"All green means secure."** The local checks cannot see NetworkPolicies, the tunnel, the log store or a restore; those are MANUAL, and a run is only as complete as its manual list.
- **"KNOWN means accepted."** It means Ory will not do it; the line names the control you must build, and D3 decides whether a KNOWN without proof blocks.
- **"Testing with `--dev` is close enough."** Kratos's own help describes `--dev` as "Disables critical security features to make development easier", and Hydra's as disabling "critical security checks"; the harness runs without it so that what it reports, such as the cookie attributes in H04, is what production does.
- **"The demo configs of earlier chapters were tested, so the deployment is."** Only a test that reads the deployed manifests says anything about the deployment (H02, H03).
- **"Manual checks are a one-off."** Each names the decisions it depends on; changing one of those decisions makes the check due again.

## Self-check questions

1. What does H02 protect against that no behaviour check would catch?
2. Why does the harness run without `--dev`, and which check would report something different with it?
3. Which three checks would change if you chose auth-host option C, and how?
4. Why is H14 KNOWN and not FAIL, and which manual check makes it acceptable?
5. Under schema S2, which requirement checks become SKIP, and what covers them instead?
6. What does the summary line's "IDs ... without any check: none" guarantee, and what does it not?

> [!success]- Answers
> 1. A hardening setting silently removed from chapter 06's base (for example `pkce.enforced`) would make the harness test a configuration that is no longer deployed; H02 stops that by reading the manifests and failing if any of the twelve settings is missing.
> 2. `--dev` disables security features and checks in both binaries (their `--help` says so), so a pass under `--dev` says little about production. H04, which reports the session cookie's attributes, is the clearest case: it is meaningful only if the cookie is the one production would send.
> 3. H04 (the cookie domain becomes `sanskararora.in`), H05 (RISK: the static sites receive the cookie) and the matrix row C; H17 also prints the other issuer, `https://auth.sanskararora.in/`.
> 4. Kratos's admin API has no authentication in open source, so no configuration can make it refuse a caller; the control is network isolation, proven by M01 (and M02 for the gateway and tunnel).
> 5. H04, H05 and H08 to H13 are skipped (no password method), and H18, H22 to H24 need a password login; R2 and R4 are then covered by M09 (GitHub) and M10 (passkeys), and the OAuth checks H19 to H21 still run.
> 6. That every R, N, G and T ID is named by at least one automated or manual check. It does not guarantee the checks are sufficient, or that the manual ones were done.

## Exercises

1. Run `./run.sh --auth-host a --mfa` and compare H04, H05 and the matrix with the captured run. Which gateway options of chapter 02 D1 does option A rule out, and why does no harness check say so?
2. Add a check H33 that verifies the consent handler's scope mapping: request `openid` only from Grafana and assert the ID token has no `email` claim. Which vector does it cover, and does it pass with the harness's own consent handling?
3. Turn M24 into an automated check that runs from your laptop on the LAN after deployment. What must it never do with the credentials it would need?
4. Remove `strategies.scope: exact` from a scratch copy of chapter 06's base, point `CH06` in the harness at it, and confirm the run stops at H02.
5. Write the GitHub Actions job for D1 B: which binaries it builds, which checks it runs, and why it must not use `--live`.

## What changed in your mental model?

Testing an identity platform is not running the happy path and a few attacks. It is a coverage problem: a list of things that must be true, each tied to evidence, with the honest admission of what cannot be tested where you are. The statuses matter as much as the checks: a plan that says KNOWN and names the missing control is more useful than one that is green because it never looked.

## Can you explain this to a teammate?

"We have one script that boots Kratos, Hydra and Keto with exactly the configuration in our Flux manifests and runs thirty-two checks against them: cookies, redirects, PKCE, refresh rotation, offboarding, the admin APIs. Anything Ory doesn't do by itself, like rate limiting, it prints as KNOWN with the name of the control we have to build. It also checks the live public sites, which currently fail on HSTS and HTTPS redirects. Everything it can't test locally, like NetworkPolicies or restores, it prints as a numbered manual checklist. Every requirement and every threat in our model maps to at least one of those lines, and the script tells us if one doesn't."

## Red-team this design

The harness says 22 PASS and no local FAIL. As an attacker who has read this chapter, where would you look for what it misses?

> [!success]- Discussion
> - **The parts it plays itself.** The harness is the login UI, the consent handler and Envoy. Your real UI may not normalise `return_to` (H06 shows Kratos accepts dot segments), may skip the security headers (M15) or may grant scopes that were not requested; your real Envoy may route `/admin` (M02). The harness proves Ory's behaviour, not your UI's.
> - **Variants nobody ran.** The default is auth-host B, schema S1. If you deploy C without running `--auth-host c`, H05's RISK never appears.
> - **Manual checks marked done once.** A NetworkPolicy edited months later for metrics scraping (chapter 06 D4) reopens T8, and M01 is not re-run unless D2 automates it.
> - **Time.** Revocation delays, session lifetimes and the absolute cap (chapter 10 D2) are tested only for seconds, not for the days a stolen refresh token would be used.
> - **Upstream bugs it does not encode.** The Hydra PKCE bypass when PKCE is not enforced is prevented by configuration (H19), but the harness does not test the bypass itself; a future change to the PKCE setting would show in H02 first.

## Common interview and system-design question

*"How would you test an identity platform before putting real users on it?"* A strong answer starts from a traceability map: requirements, known gaps and threat-model vectors, each mapped to a check. It separates configuration tests (the deployed manifests contain the hardening), behaviour tests against the real IdP binaries with that configuration (cookies, redirects, PKCE, token rotation and revocation, admin-plane exposure), live checks of the edge, and manual or scheduled checks for what needs the deployed environment (network policy from another namespace, the public path, restores, key rotation). Strong candidates distinguish "fails" from "the product does not do this, the control lives elsewhere", run the tests for every open configuration variant, keep the test plan's IDs and the threat model's IDs in one place, and say what stays untested.

## What to build next

Choose the variant, run the harness for it, and work through the go-live blockers in [[11 - Capstone Security Review and Threat Model]]. Then deploy with chapter 06, do the manual checks, and keep the platform healthy with [[13 - Operating Identity in the Homelab]].

**Next:** [[13 - Operating Identity in the Homelab]]
