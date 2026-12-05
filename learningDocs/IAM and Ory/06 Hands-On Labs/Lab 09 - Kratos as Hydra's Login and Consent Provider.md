#iam-ory #labs #hydra

# Lab 09 - Kratos as Hydra's login and consent provider

> [!abstract] What you will learn
> - How to join the two halves of the Ory stack on one machine: Hydra v26.2.0 issuing OpenID Connect tokens, Kratos v26.2.0 authenticating people, and Ory's reference UI rendering the login, consent and logout pages, all over HTTPS.
> - The full redirect chain from an application through Hydra, the UI and Kratos and back, captured from a real browser, and which component makes each decision.
> - How single sign-on works across two OAuth clients, and how a first-party client skips the consent screen.
> - Where `amr` in the ID token comes from, why it changes when Asha adds an authenticator app, why it can list a factor she did not use for the current login, and why there is no `acr` at all.
> - What `prompt=login` does when Kratos is the login provider, and what "sign out everywhere" (RP-initiated logout through Hydra) does and does not end.
> - How to read both sides through the admin APIs: Hydra's consent sessions and Kratos's sessions for the same person.

## Objective

[[Lab 07 - Kratos End to End]] ran Kratos with the reference UI; [[Lab 08 - Hydra Authorization Code with PKCE]] ran Hydra with a toy login app. This lab replaces the toy login app with Kratos. Two web apps, Reports and Wiki (`app.example.com`), sign Asha in through Hydra (`auth.example.com:23900`); Hydra sends her to the reference UI (`auth.example.com:23904`), which runs a Kratos login flow (`auth.example.com:23902`); Kratos tells Hydra who she is. Asha then adds an authenticator app, and you watch what that changes in the tokens. Ravi, the administrator, looks at the same events through both admin APIs.

[[09 - Hydra and Kratos Together]] explains the wiring and its source code; this lab builds it with the reference UI and a real browser and adds what that chapter did not cover: TOTP (time-based one-time passwords from an authenticator app, RFC 6238), `prompt=login`, a first-party client and the consent screen.

> [!warning] Lab configuration
> Hydra's admin API (port 23901) and Kratos's admin API (port 23903) have no authentication. Whoever reaches Hydra's admin API can accept a login challenge for any subject, and whoever reaches Kratos's can read password hashes ([[10 - Admin APIs and Identity Management]]). They are bound to `127.0.0.1` here and must sit on a private network in production. Hydra and Kratos use in-memory storage, so every run starts empty.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Hydra and Kratos v26.2.0 binaries from `demos/build-ory.sh` (or `ORY_BIN=/dir/with/binaries`), Docker or rootless Podman with the image `oryd/kratos-selfservice-ui-node:v26.2.0`, Go 1.27 with the module cache from Lab 08 (the apps build with `GOPROXY=off`), Google Chrome, Node (only as the browser driver), Python 3, openssl and curl. No Kubernetes.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` so the plain `docker` commands reach Podman.
- Done or read: [[Lab 07 - Kratos End to End]], [[Lab 08 - Hydra Authorization Code with PKCE]], [[09 - Hydra and Kratos Together]], [[08 - MFA, Passkeys and Step-Up in Kratos]].
- Ports 23900 to 23909 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-09-hydra-kratos/`.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Asha's browser (headless Chrome)"]
        CA["app.example.com cookies: __Host-reports-*, __Host-wiki-*"]
        CB["auth.example.com cookies: ory_hydra_session, ory_kratos_session, CSRF cookies"]
    end
    subgraph Apps["app.example.com (Go, confidential clients)"]
        R["Reports :23906"]
        W["Wiki :23907 (skip_consent)"]
    end
    subgraph Auth["auth.example.com"]
        H["Hydra public :23900"]
        UI["reference UI :23904 (container): /login /consent /logout /settings"]
        K["Kratos public :23902"]
    end
    HA["Hydra admin 127.0.0.1:23901"]
    KA["Kratos admin 127.0.0.1:23903"]
    Browser --> Apps
    Browser --> H
    Browser --> UI
    Browser --> K
    UI -->|"flows and whoami, with the browser's cookies"| K
    UI -->|"consent and logout challenges"| HA
    K -->|"get and accept login challenge (oauth2_provider.url)"| HA
    HA -.->|"on logout: disable Kratos session (urls.identity_provider.url)"| KA
    Apps -->|"back channel: token, JWKS"| H
```

Who decides what:

| Decision | Made by | Recorded in |
|---|---|---|
| Who Asha is, and whether her password and TOTP code are right | Kratos | `ory_kratos_session`, Kratos's session store |
| Which methods she used (`amr`) and her assurance level (`aal1`, `aal2`) | Kratos | The Kratos session's `authentication_methods` |
| Whether a login form is needed at all | Hydra (`skip`), then Kratos (`refresh`) | Hydra's login request; the Kratos flow |
| Whether Reports may have `email` and `profile` | Asha, on the reference UI's consent page | Hydra's consent session |
| Which claims go into the ID token | The reference UI's consent handler | `session.id_token` in Hydra's consent acceptance |
| Tokens, signatures, PKCE | Hydra | Hydra's database and JWKS (JSON Web Key Set, its published signing keys) |
| Whether the callback is genuine | Each app | Its own `state`, `nonce` and PKCE verifier |

Hydra trusts Kratos (through its admin API) to say who the user is, and trusts the UI (through the same admin API) to say what she consented to. The apps trust only Hydra's issuer and keys. The reference UI trusts Kratos's answer to `whoami` for the claims it puts into the ID token.

### Configuration decisions

| Setting | Value here | Default in v26.2.0 | Why | Chapter |
|---|---|---|---|---|
| Kratos `oauth2_provider.url` | Hydra admin `http://127.0.0.1:23901` | unset | Kratos accepts Hydra's login challenge itself after a successful login | [[09 - Hydra and Kratos Together]] |
| Hydra `urls.login`, `urls.consent`, `urls.logout` | reference UI pages | Hydra's built-in fallback pages | The UI forwards `login_challenge` to Kratos and implements consent and logout | [[03 - The Login and Consent Challenge Flow]] |
| Hydra `urls.identity_provider.url` | Kratos admin `http://127.0.0.1:23903` | unset | Logout through Hydra also disables the Kratos session | [[08 - Logout in Hydra]] |
| Hydra `oauth2.pkce.enforced` | `true` | `false` | As in Lab 08: every client must send an S256 challenge | [[04 - Authorization Code with PKCE in Hydra]] |
| Kratos `session.whoami.required_aal` | `highest_available` | `highest_available` | Once Asha has TOTP, a password alone is not a complete login, and Kratos will not accept Hydra's challenge before the second factor | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| Kratos `methods.totp` | enabled | disabled | Authenticator app as second factor | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| Kratos `methods.password.config.haveibeenpwned_enabled` | `false` | `true` | The lab must not depend on network access; Lab 07 shows the breach check | [[Lab 07 - Kratos End to End]] |
| Kratos `session.lifespan`, `session.cookie.persistent` | not set | `24h`, `true` | Kratos sends these to Hydra as `remember_for: 86400` and `remember: true` | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| Client `skip_consent` | Reports `false`, Wiki `true` | `false` | Wiki plays a first-party app; Reports shows the consent page | [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] |
| Hostnames | Hydra, Kratos and the UI all on `auth.example.com`, different ports | | Cookies ignore ports, so Kratos's cookies reach the UI without a `cookies.domain` setting | [[03 - Cookies in Depth]] |

## Step 1: read the configuration

`hydra.yml`:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 23900
    tls:
      enabled: true
      cert: {path: tls.crt}
      key: {path: tls.key}
  admin:
    host: 127.0.0.1
    port: 23901
urls:
  self:
    issuer: https://auth.example.com:23900/
  login: https://auth.example.com:23904/login
  consent: https://auth.example.com:23904/consent
  logout: https://auth.example.com:23904/logout
  identity_provider:
    url: http://127.0.0.1:23903
oauth2:
  pkce:
    enforced: true
secrets:
  system:
    - lab-09-system-secret-of-32-chars
log:
  level: warn
  format: json
```

`kratos.yml`:

```yaml
version: v26.2.0

dsn: memory

serve:
  public:
    base_url: https://auth.example.com:23902/
    host: 127.0.0.1
    port: 23902
    tls:
      cert: {path: tls.crt}
      key: {path: tls.key}
  admin:
    base_url: http://127.0.0.1:23903/
    host: 127.0.0.1
    port: 23903

session:
  whoami:
    required_aal: highest_available

identity:
  default_schema_id: person
  schemas:
    - id: person
      url: file://./identity.schema.json

selfservice:
  default_browser_return_url: https://auth.example.com:23904/welcome
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
    totp:
      enabled: true
      config:
        issuer: Example Auth
  flows:
    login:
      ui_url: https://auth.example.com:23904/login
    registration:
      ui_url: https://auth.example.com:23904/registration
    settings:
      ui_url: https://auth.example.com:23904/settings
      required_aal: highest_available
      privileged_session_max_age: 15m
    error:
      ui_url: https://auth.example.com:23904/error

oauth2_provider:
  url: http://127.0.0.1:23901

secrets:
  cookie:
    - lab09-cookie-secret-change-me-0123
  cipher:
    - lab09-cipher-secret-32-chars-xyz

log:
  level: warning
  format: json
```

`identity.schema.json` is Lab 07's schema: `email` is the password identifier, the TOTP account name and the verification and recovery address, plus an optional display `name`.

The reference UI gets everything from environment variables (`run.sh` below). The ones that matter for this lab, from the image's `src/pkg/sdk/index.ts` and `src/pkg/index.ts`:

| Variable | Value | What it does |
|---|---|---|
| `KRATOS_PUBLIC_URL`, `KRATOS_BROWSER_URL` | `https://auth.example.com:23902` | Where the UI fetches flows (with the browser's cookies) and where it sends the browser |
| `HYDRA_ADMIN_URL` | `http://127.0.0.1:23901` | Hydra admin API for consent and logout challenges |
| `CSRF_COOKIE_NAME`, `CSRF_COOKIE_SECRET`, `COOKIE_SECRET` | `__Host-lab09_ui_csrf`, secrets | The consent and logout routes are enabled only when the two `CSRF_` variables and `HYDRA_ADMIN_URL` (or `ORY_SDK_URL`) are set (`isOAuthConsentRouteEnabled`); the UI's own double-submit CSRF protection guards `POST /consent` and `POST /logout`; `COOKIE_SECRET` signs the UI's cookies |
| `TLS_CERT_PATH`, `TLS_KEY_PATH`, `NODE_EXTRA_CA_CERTS` | `/certs/tls.crt`, `/certs/tls.key` | Serve HTTPS, and trust the lab certificate when calling Kratos |
| `TRUSTED_CLIENT_IDS`, `REMEMBER_CONSENT_SESSION_FOR_SECONDS` | not set | A list of client IDs whose consent is skipped; how long a ticked "remember my decision" lasts (default 3600 s) |

## Step 2: read the apps, the driver and the run script

`webapp/` is Lab 08's Reports app with three additions, so one binary serves both Reports and Wiki:

1. A `-name` flag that also names the cookies (`__Host-reports-txn`, `__Host-wiki-session`), because two apps on one host would otherwise overwrite each other's cookies (cookies do not separate by port).
2. `/login?prompt=login` passes `prompt=login` to Hydra, as an app would before a sensitive action.
3. `POST /logout-everywhere` sends the browser to Hydra's `end_session_endpoint` (OpenID Connect RP-Initiated Logout 1.0 §2) with the ID token as `id_token_hint`.

The new parts:

```go
func (a *app) login(w http.ResponseWriter, r *http.Request) {
	t := txn{state: rand.Text(), nonce: rand.Text(), verifier: oauth2.GenerateVerifier(), created: time.Now()}
	id := rand.Text()
	a.mu.Lock()
	a.txns[id] = t
	a.mu.Unlock()
	setCookie(w, a.txnCookie, id, 600)
	opts := []oauth2.AuthCodeOption{oidc.Nonce(t.nonce), oauth2.S256ChallengeOption(t.verifier)}
	extra := ""
	if r.URL.Query().Get("prompt") == "login" {
		opts = append(opts, oauth2.SetAuthURLParam("prompt", "login"))
		extra = " with prompt=login"
	}
	log.Printf("GET  /login    -> 303 to Hydra%s", extra)
	http.Redirect(w, r, a.oauth.AuthCodeURL(t.state, opts...), http.StatusSeeOther)
}

// logoutEverywhere ends the local session and sends the browser to Hydra's end_session_endpoint (RP-initiated logout).
func (a *app) logoutEverywhere(w http.ResponseWriter, r *http.Request) {
	id, s := a.current(r)
	if s == nil {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	a.mu.Lock()
	delete(a.sessions, id)
	a.mu.Unlock()
	setCookie(w, a.sessCookie, "", -1)
	q := url.Values{"id_token_hint": {s.idToken}, "post_logout_redirect_uri": {*base + "/"}}
	log.Printf("POST /logout-everywhere -> 303 to Hydra's end_session_endpoint")
	http.Redirect(w, r, a.endSession+"?"+q.Encode(), http.StatusSeeOther)
}
```

and in `main`, the logout endpoint comes from discovery:

```go
	var meta struct {
		EndSession string `json:"end_session_endpoint"`
	}
	provider.Claims(&meta)
```

The callback (state, PKCE verifier, ID token, `nonce`, `at_hash`) is unchanged from Lab 08; read it there.

`browser.mjs` drives Chrome over the DevTools protocol like Lab 07's and Lab 08's drivers: it logs every document request with its status, fills the reference UI's forms, computes TOTP codes from the secret the settings page shows (the same RFC 6238 function as Lab 07), and asks Kratos's admin API which sessions Asha has. Step 1 in full; the closing comment only summarises steps 2 to 8, which are in the file:

```javascript
step("1. Asha opens Reports and signs in: Hydra -> reference UI -> Kratos login flow -> Hydra -> consent -> Reports");
await go(`${reports}/`);
await click("#signin");
await form();
await fill({ identifier: EMAIL, password: PW });
await click('button[name="method"][value="password"]');
await form();
await evaluate(`document.querySelectorAll('input[type=checkbox]').forEach(c => c.checked = true)`);
await click('button[name="consent_action"][value="accept"]');
const first = await showApp();
console.log(`  ${await kratosSessions()}`);
// 2. list cookies   3. Wiki sign-in   4. add TOTP in /settings   5. local sign-out of Reports and sign-in
// 6. /login?prompt=login   7. "Sign out everywhere" and answer Yes   8. Wiki again, local sign-out, sign-in
```

`views.py` prints one line per Hydra consent session, Kratos session or distinct log line:

```python
"""Summarises Hydra consent sessions, Kratos sessions (JSON on stdin) or Hydra and Kratos JSON logs, one line each."""
import json
import sys

what = sys.argv[1]
if what == "consent":
    d = json.load(sys.stdin)
    for s in sorted(d, key=lambda s: (s["consent_request"]["client"]["client_name"], len(s["consent_request"].get("amr") or []))):
        r = s["consent_request"]
        print(f"  client={r['client']['client_name']:8} granted={s['grant_scope']} remember={s['remember']} "
              f"remember_for={s['remember_for']} amr={r.get('amr')} acr={r.get('acr')!r}")
    print(f"  {len(d)} consent session(s)")
elif what == "sessions":
    for s in sorted(json.load(sys.stdin), key=lambda s: s["authenticated_at"]):
        print(f"  session {s['id'][:8]}... active={str(s['active']):5} aal={s['authenticator_assurance_level']} "
              f"methods={'+'.join(m['method'] for m in s['authentication_methods'])}")
else:
    for f in sys.argv[2:]:
        counts = {}
        for line in open(f):
            try:
                d = json.loads(line)
            except ValueError:
                continue
            err = d.get("error")
            detail = (err.get("message") if isinstance(err, dict) else err) or ""
            req = d.get("http_request") or {}
            where = f" during {req.get('method')} {req.get('path')}" if req.get("path") else ""
            line = f"level={d.get('level')} msg={d.get('msg')!r}" + (f" error={detail!r}" if detail else "") + where
            counts[line] = counts.get(line, 0) + 1
        for line, n in counts.items():
            print(f"  {f.split('/')[-1]:10} {n:2}x {line}")
```

`run.sh`:

```bash
#!/usr/bin/env bash
# Lab 09: Kratos as Hydra's login provider, the Ory reference UI as login, consent and logout UI, two OIDC clients.
# Native Hydra and Kratos v26.2.0 binaries, the reference UI in a container, headless Chrome as Asha's browser.
# Podman users: export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock first.
set -u
cd "$(dirname "$0")"
BIN=${ORY_BIN:-../../bin}
export SQA_OPT_OUT=true
HADM=http://127.0.0.1:23901 KADM=http://127.0.0.1:23903
UI=https://auth.example.com:23904 REPORTS=https://app.example.com:23906 WIKI=https://app.example.com:23907
UI_IMAGE=docker.io/oryd/kratos-selfservice-ui-node:v26.2.0
RUN=$(mktemp -d -p . tmp.XXXX)
PIDS=()
cleanup() {
  kill "${PIDS[@]}" 2>/dev/null; wait 2>/dev/null
  docker rm -f u34-lab09-ui >/dev/null 2>&1
  rm -rf "$RUN" bin tls.crt tls.key
}
trap cleanup EXIT
MAP=(--cacert tls.crt --connect-to auth.example.com::127.0.0.1: --connect-to app.example.com::127.0.0.1:)
wait_http() { for _ in $(seq 1 120); do curl -s -o /dev/null "${MAP[@]}" "$1" && return; sleep 0.5; done; echo "timeout waiting for $1"; exit 1; }
j() { python3 -c "import sys,json; d=json.load(sys.stdin); $1"; }

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=auth.example.com \
  -addext "subjectAltName=DNS:auth.example.com,DNS:app.example.com" -keyout tls.key -out tls.crt 2>/dev/null
chmod 644 tls.key # the UI container's user must read it; the key is deleted on exit
SPKI=$(openssl x509 -in tls.crt -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
(cd webapp && GOPROXY=off go build -o ../bin/webapp .) || exit 1

echo "== 0. Start Hydra and Kratos (native), the reference UI (container), Asha's identity and two clients"
"$BIN/hydra" serve all --sqa-opt-out -c hydra.yml > "$RUN/hydra.log" 2>&1 & PIDS+=($!)
"$BIN/kratos" serve -c kratos.yml > "$RUN/kratos.log" 2>&1 & PIDS+=($!)
wait_http $HADM/health/ready; wait_http $KADM/health/ready
docker rm -f u34-lab09-ui >/dev/null 2>&1
# The UI container reaches Hydra admin (23901) and Kratos public and admin (23902-23903) on the host's 127.0.0.1.
# Podman: pasta forwards those ports into the container (-T). Docker: host networking.
if docker version 2>/dev/null | grep -qi podman; then NET=(--network "pasta:-T,23901-23903" -p 127.0.0.1:23904:23904); else NET=(--network host); fi
docker run -d --name u34-lab09-ui "${NET[@]}" --add-host auth.example.com:127.0.0.1 \
  -v "$PWD/tls.crt:/certs/tls.crt:ro" -v "$PWD/tls.key:/certs/tls.key:ro" \
  -e PORT=23904 -e TLS_CERT_PATH=/certs/tls.crt -e TLS_KEY_PATH=/certs/tls.key -e NODE_EXTRA_CA_CERTS=/certs/tls.crt \
  -e KRATOS_PUBLIC_URL=https://auth.example.com:23902 -e KRATOS_BROWSER_URL=https://auth.example.com:23902 \
  -e KRATOS_ADMIN_URL=$KADM -e HYDRA_ADMIN_URL=$HADM \
  -e COOKIE_SECRET=lab09-ui-cookie-secret-0123 -e CSRF_COOKIE_NAME=__Host-lab09_ui_csrf \
  -e CSRF_COOKIE_SECRET=lab09-ui-csrf-secret-0123 $UI_IMAGE >/dev/null
wait_http $UI/health/alive
echo "  hydra $("$BIN/hydra" version | awk '/^Version/{print $2}'), kratos built from the v26.2.0 tag (it reports $(curl -s $KADM/version | j 'print(d["version"])')), reference UI $UI_IMAGE (package $(docker exec u34-lab09-ui node -p 'require("./package.json").version'))"
echo "  $(google-chrome --version), $(go version | cut -d' ' -f3), node $(node --version) as the test driver"

# Asha's identity: password, verified email, no second factor yet (she adds TOTP in step 4).
ID=$(curl -s -X POST $KADM/admin/identities -H 'Content-Type: application/json' -d '{"schema_id":"person",
  "traits":{"email":"asha@example.com","name":"Asha"},
  "verifiable_addresses":[{"value":"asha@example.com","via":"email","verified":true,"status":"completed"}],
  "credentials":{"password":{"config":{"password":"violet-harbour-lantern-42"}}}}' | j 'print(d["id"])')
echo "  Kratos identity for Asha: $ID"
register() { curl -s -X POST $HADM/admin/clients -H 'Content-Type: application/json' -d '{"client_name":"'$1'",
  "redirect_uris":["'$2'/callback"],"post_logout_redirect_uris":["'$2'/"],"grant_types":["authorization_code","refresh_token"],
  "response_types":["code"],"scope":"openid email profile","token_endpoint_auth_method":"client_secret_basic","skip_consent":'$3'}'; }
R=$(register Reports $REPORTS false); W=$(register Wiki $WIKI true)
echo "  clients: Reports (skip_consent false), Wiki (skip_consent true, first party)"
CLIENT_ID=$(echo "$R" | j 'print(d["client_id"])') CLIENT_SECRET=$(echo "$R" | j 'print(d["client_secret"])') \
  ./bin/webapp -name Reports -addr 127.0.0.1:23906 -base $REPORTS > "$RUN/reports.log" 2>&1 & PIDS+=($!)
CLIENT_ID=$(echo "$W" | j 'print(d["client_id"])') CLIENT_SECRET=$(echo "$W" | j 'print(d["client_secret"])') \
  ./bin/webapp -name Wiki -addr 127.0.0.1:23907 -base $WIKI > "$RUN/wiki.log" 2>&1 & PIDS+=($!)
wait_http $REPORTS/; wait_http $WIKI/
mkdir -p "$RUN/chrome"
google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PWD/$RUN/chrome" \
  --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP auth.example.com 127.0.0.1" \
  --ignore-certificate-errors-spki-list="$SPKI" --remote-debugging-port=23909 about:blank > /dev/null 2>&1 & PIDS+=($!)
wait_http http://127.0.0.1:23909/json/version
[ -n "${EXPLORE:-}" ] && { echo "exploring: $RUN"; echo "$ID" > "$RUN/id"; sleep "$EXPLORE"; exit 0; }

echo
echo "######## Part 1: Asha's browser"
node browser.mjs 23909 $REPORTS $WIKI $UI $KADM "$ID" || exit 1

echo
echo "######## Part 2: Ravi's view through the two admin APIs"
echo
echo "== 9. Hydra: consent sessions stored for Asha (GET /admin/oauth2/auth/sessions/consent?subject=...)"
curl -s "$HADM/admin/oauth2/auth/sessions/consent?subject=$ID" | python3 -I views.py consent
echo
echo "== 10. Kratos: all of Asha's sessions (GET /admin/identities/{id}/sessions)"
curl -s "$KADM/admin/identities/$ID/sessions" | python3 -I views.py sessions
echo
echo "== 11. Warnings and errors Hydra and Kratos logged"
python3 -I views.py logs "$RUN/hydra.log" "$RUN/kratos.log"
```

Three details in `run.sh` matter outside the lab:

- **The UI container must reach Hydra's and Kratos's admin APIs and Kratos's public API under the name the certificate carries.** `--add-host auth.example.com:127.0.0.1` plus Podman's `pasta -T` port forwarding (or Docker's host networking) does that here; in Kubernetes it is a Service name and a certificate for it.
- **Asha's identity is created through Kratos's admin API with a verified address.** The reference UI's consent handler copies `email_verified` from the first verifiable address, so an unverified address would show as `email_verified: false` in every app.
- **Wiki is registered with `skip_consent: true`.** The reference UI honours that field (`shouldSkipConsent`); a client registered through dynamic client registration should never get it.

## Step 3: run it

```bash
cd demos/06-labs/lab-09-hydra-kratos
./run.sh
```

Output (Hydra v26.2.0, Kratos built from the v26.2.0 tag, reference UI image v26.2.0, Go 1.27.4, Google Chrome 148.0.7778.178, Node v26.2.0, curl 8.14.1, Podman 5.4.2, captured 2026-12-03):

```text
== 0. Start Hydra and Kratos (native), the reference UI (container), Asha's identity and two clients
  hydra v26.2.0, kratos built from the v26.2.0 tag (it reports master), reference UI docker.io/oryd/kratos-selfservice-ui-node:v26.2.0 (package 0.23.10)
  Google Chrome 148.0.7778.178 , go1.27.4, node v26.2.0 as the test driver
  Kratos identity for Asha: a23a5b75-e287-48f4-abf7-7701cd277af4
  clients: Reports (skip_consent false), Wiki (skip_consent true, first party)

######## Part 1: Asha's browser

== 1. Asha opens Reports and signs in: Hydra -> reference UI -> Kratos login flow -> Hydra -> consent -> Reports
  GET  https://app.example.com:23906/ -> 200
  GET  https://app.example.com:23906/login -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/login?login_challenge=… -> 303
  GET  https://auth.example.com:23902/self-service/login/browser?aal=&refresh=&return_to=&organization=&via=&login_challenge=… -> 303
  GET  https://auth.example.com:23904/login?flow=<id> -> 200
  page: Sign in / To authenticate Reports (inputs: identifier, password)
  POST https://auth.example.com:23902/self-service/login?flow=<id> -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&login_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/consent?consent_challenge=… -> 200
  page: Reports / The application requests access to the following permissions: (inputs: grant_scope, grant_scope, grant_scope, remember)
  POST https://auth.example.com:23904/consent -> 302
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&consent_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23906/callback?code=…&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23906/ -> 200
  page: Reports: signed in as <asha>
  ID token: {"sub":"<asha>","amr":["password"],"email":"asha@example.com","email_verified":true,"name":"Asha","sid":"<id>"} (no acr claim)
  Kratos session d8ab9f2d… aal=aal1 methods=password

== 2. Cookies the browser now holds
  __Host-lab09_ui_csrf               host=auth.example.com httpOnly=true  secure=true sameSite=Lax    session
  __Host-reports-session             host=app.example.com  httpOnly=true  secure=true sameSite=Lax    session
  csrf_token_<hash>                  host=auth.example.com httpOnly=true  secure=true sameSite=Lax    expires in 525600 min
  ory_hydra_consent_csrf_<hash>      host=auth.example.com httpOnly=true  secure=true sameSite=None   expires in 30 min
  ory_hydra_login_csrf_<hash>        host=auth.example.com httpOnly=true  secure=true sameSite=None   expires in 30 min
  ory_hydra_session                  host=auth.example.com httpOnly=true  secure=true sameSite=None   expires in 1440 min
  ory_kratos_session                 host=auth.example.com httpOnly=true  secure=true sameSite=Lax    expires in 1440 min

== 3. Asha opens Wiki (a first-party client with skip_consent): single sign-on, no page in between
  GET  https://app.example.com:23907/ -> 200
  GET  https://app.example.com:23907/login -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23907%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/login?login_challenge=… -> 303
  GET  https://auth.example.com:23902/self-service/login/browser?aal=&refresh=&return_to=&organization=&via=&login_challenge=… -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&login_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23907%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/consent?consent_challenge=… -> 302
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&consent_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23907%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23907/callback?code=…&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23907/ -> 200
  page: Wiki: signed in as <asha>
  ID token: {"sub":"<asha>","amr":["password"],"email":"asha@example.com","email_verified":true,"name":"Asha","sid":"<id>"} (no acr claim)
  same Hydra login session as Reports: true, same auth_time: true

== 4. Asha adds an authenticator app in the reference UI's settings page
  GET  https://auth.example.com:23904/settings -> 303
  GET  https://auth.example.com:23902/self-service/settings/browser?return_to= -> 303
  GET  https://auth.example.com:23904/settings?flow=<id> -> 200
  settings page shows the TOTP secret (32 characters, base32)
  POST https://auth.example.com:23902/self-service/settings?flow=<id> -> 303
  GET  https://auth.example.com:23904/settings?flow=<id> -> 200
  Kratos session d8ab9f2d… aal=aal2 methods=password+totp

== 5. Sign out of Reports only, then sign in again (Hydra session and Kratos session both alive)
  GET  https://app.example.com:23906/ -> 200
  POST https://app.example.com:23906/logout -> 303
  GET  https://app.example.com:23906/ -> 200
  GET  https://app.example.com:23906/login -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/login?login_challenge=… -> 303
  GET  https://auth.example.com:23902/self-service/login/browser?aal=&refresh=&return_to=&organization=&via=&login_challenge=… -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&login_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/consent?consent_challenge=… -> 302
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&consent_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23906/callback?code=…&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23906/ -> 200
  page: Reports: signed in as <asha>
  ID token: {"sub":"<asha>","amr":["password","totp"],"email":"asha@example.com","email_verified":true,"name":"Asha","sid":"<id>"} (no acr claim)
  auth_time unchanged: true

== 6. Reports asks for a fresh login before a sensitive action: /login?prompt=login
  GET  https://app.example.com:23906/login?prompt=login -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&nonce=…&prompt=login&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/login?login_challenge=… -> 303
  GET  https://auth.example.com:23902/self-service/login/browser?aal=&refresh=&return_to=&organization=&via=&login_challenge=… -> 303
  GET  https://auth.example.com:23904/login?flow=<id> -> 200
  page: Confirm it's you / To authenticate Reports (inputs: password)
  POST https://auth.example.com:23902/self-service/login?flow=<id> -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&login_verifier=…&nonce=…&prompt=login&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/consent?consent_challenge=… -> 302
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&consent_verifier=…&nonce=…&prompt=login&redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23906/callback?code=…&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23906/ -> 200
  page: Reports: signed in as <asha>
  ID token: {"sub":"<asha>","amr":["password","totp","password"],"email":"asha@example.com","email_verified":true,"name":"Asha","sid":"<id>"} (no acr claim)
  auth_time moved forward: true, new Hydra login session: true
  Kratos session d8ab9f2d… aal=aal2 methods=password+totp+password

== 7. Sign out everywhere from Reports: RP-initiated logout through Hydra
  POST https://app.example.com:23906/logout-everywhere -> 303
  GET  https://auth.example.com:23900/oauth2/sessions/logout?id_token_hint=…&post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%3A23906%2F -> 302
  GET  https://auth.example.com:23904/logout?logout_challenge=… -> 200
  page: Do you wish to log out? / No (inputs: none)
  POST https://auth.example.com:23904/logout -> 302
  GET  https://auth.example.com:23900/oauth2/sessions/logout?logout_verifier=… -> 302
  GET  https://app.example.com:23906/ -> 200
  page: Reports
  2 s later: no active Kratos session

== 8. Wiki still has its own session; Asha signs out of Wiki and signs in again
  GET  https://app.example.com:23907/ -> 200
  page: Wiki: signed in as <asha>
  ID token: {"sub":"<asha>","amr":["password"],"email":"asha@example.com","email_verified":true,"name":"Asha","sid":"<id>"} (no acr claim)
  POST https://app.example.com:23907/logout -> 303
  GET  https://app.example.com:23907/ -> 200
  GET  https://app.example.com:23907/login -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23907%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/login?login_challenge=… -> 303
  GET  https://auth.example.com:23902/self-service/login/browser?aal=&refresh=&return_to=&organization=&via=&login_challenge=… -> 303
  GET  https://auth.example.com:23904/login?flow=<id> -> 200
  page: Sign in / To authenticate Wiki (inputs: identifier, password)
  POST https://auth.example.com:23902/self-service/login?flow=<id> -> 303
  GET  https://auth.example.com:23902/self-service/login/browser?aal=aal2&login_challenge=… -> 303
  GET  https://auth.example.com:23904/login?flow=<id> -> 200
  page: Confirm it's you / To authenticate Wiki (inputs: totp_code)
  POST https://auth.example.com:23902/self-service/login?flow=<id> -> 303
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&login_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23907%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 302
  GET  https://auth.example.com:23904/consent?consent_challenge=… -> 302
  GET  https://auth.example.com:23900/oauth2/auth?client_id=<id>&code_challenge=…&code_challenge_method=S256&consent_verifier=…&nonce=…&redirect_uri=https%3A%2F%2Fapp.example.com%3A23907%2Fcallback&response_type=code&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23907/callback?code=…&scope=openid+email+profile&state=… -> 303
  GET  https://app.example.com:23907/ -> 200
  page: Wiki: signed in as <asha>
  ID token: {"sub":"<asha>","amr":["password","totp"],"email":"asha@example.com","email_verified":true,"name":"Asha","sid":"<id>"} (no acr claim)
  Kratos session 3807325a… aal=aal2 methods=password+totp

######## Part 2: Ravi's view through the two admin APIs

== 9. Hydra: consent sessions stored for Asha (GET /admin/oauth2/auth/sessions/consent?subject=...)
  client=Reports  granted=['openid', 'email', 'profile'] remember=True remember_for=3600 amr=['password'] acr=''
  client=Wiki     granted=['openid', 'email', 'profile'] remember=False remember_for=0 amr=['password'] acr=''
  client=Wiki     granted=['openid', 'email', 'profile'] remember=False remember_for=0 amr=['password', 'totp'] acr=''
  3 consent session(s)

== 10. Kratos: all of Asha's sessions (GET /admin/identities/{id}/sessions)
  session d8ab9f2d... active=False aal=aal2 methods=password+totp+password
  session 3807325a... active=True  aal=aal2 methods=password+totp

== 11. Warnings and errors Hydra and Kratos logged
  hydra.log   1x level=warning msg='HTTPS is disabled. Please ensure that your proxy is configured to provide HTTPS, and that it redirects HTTP to HTTPS.'
  hydra.log   1x level=warning msg='JSON Web Key Set "hydra.openid.id-token" does not exist yet, generating new key pair...'
  hydra.log  10x level=error msg='An error occurred' error='the OAuth 2.0 Authorization request must be aborted' during GET /oauth2/auth
  hydra.log   1x level=warning msg='JSON Web Key Set "hydra.jwt.access-token" does not exist yet, generating new key pair...'
  kratos.log  1x level=warning msg="Config version is 'v26.2.0' but kratos runs on version 'master'"
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0` and the "Config version is 'v26.2.0' but kratos runs on version 'master'" warning no longer appears.

A second run (`output.2.txt`) was identical except for the random values: Asha's identity ID and the Kratos session IDs. The driver replaces client IDs, challenges, verifiers, codes, `state`, `nonce` and Hydra's `sid` before printing.

## Reading the output

### Step 1: one login, thirteen requests

- Hydra sent the browser to the UI's `/login` with a `login_challenge`. The UI does not log anyone in: it redirected to Kratos's `/self-service/login/browser` with the same challenge (and its own empty `aal`, `refresh`, `return_to`, `organization` and `via` parameters). Kratos fetched Hydra's login request, created a login flow that remembers the challenge, and sent the browser back to the UI with `flow=<id>`. The UI fetched that flow and rendered "Sign in / To authenticate Reports": the client name came from Hydra's login request, through Kratos.
- The form posted straight to Kratos. After the password check, Kratos accepted Hydra's login challenge itself and answered `303` to Hydra's `/oauth2/auth?…&login_verifier=…`. The UI never saw the password and never talked to Hydra about the login.
- Hydra then sent the browser to the UI's `/consent`. The reference UI showed "Reports / The application requests access to the following permissions" with the three scopes and a "remember my decision" box. The driver ticked everything and pressed Allow; the UI accepted the consent through Hydra's admin API, with `email`, `email_verified` and `name` taken from Asha's Kratos identity (read through `whoami` with her session cookie).
- The ID token: `sub` is the Kratos identity ID, `amr` is `["password"]` exactly as Kratos reported it, and there is no `acr` claim. Kratos's `AcceptLoginRequest` (`hydra/hydra.go`) sends `subject`, `identity_provider_session_id`, `remember`, `remember_for` and `amr`, and nothing else ([[09 - Hydra and Kratos Together]]).
- Kratos's session is `aal1` with one method, `password`.

### Step 2: seven cookies, four owners

- Reports: `__Host-reports-session` only (`__Host-reports-txn` was deleted by the callback).
- Kratos: `ory_kratos_session` (24 hours, the default `session.lifespan`, `SameSite=Lax`) and `csrf_token_<hash>` (one year).
- Hydra: `ory_hydra_session` (24 hours: Kratos sent `remember: true, remember_for: 86400` from its own session settings) and the two 30-minute CSRF cookies of the login and consent round trips, all `SameSite=None`.
- The reference UI: `__Host-lab09_ui_csrf`, its own double-submit CSRF cookie for the consent and logout forms.

All of Kratos's and Hydra's cookies sit on `auth.example.com`. Because cookies do not separate by port, the UI on port 23904 receives the Kratos session cookie and forwards it to Kratos. That is why this lab needs no `cookies.domain`; Lab 07 needed one because its UI was on `app.example.com`.

### Step 3: single sign-on, with and without consent

Wiki's sign-in went through all three servers without one page Asha could see: Hydra had a session (`skip: true`), Kratos had a session, so Kratos accepted the challenge on the spot (`createBrowserLoginFlow`, `selfservice/flow/login/handler.go`); then the UI's consent route answered `302` because Wiki has `skip_consent`. The two ID tokens share Hydra's `sid` and `auth_time`: one Hydra login session, one authentication, two clients.

### Step 4: TOTP upgrades the session in place

Adding the authenticator app in the reference UI's settings page made the Kratos session `aal2` with methods `password+totp`. Nothing told Hydra: the apps' existing ID tokens still say `amr: ["password"]`.

### Step 5: the skip path carries the new `amr`

After a local sign-out of Reports, the next sign-in again showed no page, and the new ID token says `amr: ["password","totp"]` with the same `auth_time`. On the skip path Kratos accepts Hydra's challenge with the current session's methods (`AuthenticationMethods: sess.AMR` in `createBrowserLoginFlow`), so the token reflects what the Kratos session has proven, not what happened during this sign-in. Compare Lab 08 step 4, where the toy login app accepted the skip path with the subject only and the claims vanished.

### Step 6: `prompt=login` asks for the password only

OpenID Connect Core §3.1.2.1 says that with `prompt=login` "The Authorization Server SHOULD prompt the End-User for reauthentication". Hydra forwarded the request with `skip: false`, so Kratos set `refresh=true` on the flow and the UI showed "Confirm it's you" with only a password field. Asha typed her password; no TOTP code was asked for. Then:

- `auth_time` moved forward and Hydra created a new login session (`sid` changed): this is a fresh authentication as far as Hydra is concerned.
- `amr` became `["password","totp","password"]`. Kratos appends each completed method to the session (`CompletedLoginForMethod`, `session/session.go`) and sends the whole list. OpenID Connect Core §2 defines `amr` as "identifiers for authentication methods used in the authentication"; here it includes `totp`, which this reauthentication did not use, and lists `password` twice.

> [!danger] Production-critical
> Do not use `amr` from this setup to decide that the user "just proved a second factor". After `prompt=login`, it still lists `totp` from earlier in the Kratos session. If an action needs a fresh second factor, require it at Kratos (a login flow with `aal=aal2` and `refresh=true`, [[08 - MFA, Passkeys and Step-Up in Kratos]]) or check `auth_time` together with a claim your own login code controls ([[05 - Session Lifetimes, Reauthentication and Step-Up]]).

The values are also not RFC 8176 identifiers: RFC 8176 §2 registers `pwd` and `otp`, Kratos sends `password` and `totp`. A client library that checks `amr` against the registry will not recognise them.

### Step 7: sign out everywhere

Reports sent the browser to Hydra's `/oauth2/sessions/logout` with `id_token_hint` and `post_logout_redirect_uri`. Hydra created a logout challenge and sent the browser to the UI's `/logout`, which asked "Do you wish to log out?" (Reports does not have `skip_logout_consent`). After Yes, the UI accepted the challenge, Hydra deleted its login session and redirected back to Reports. Two seconds later Kratos had no active session: Hydra called Kratos's admin API with the Kratos session ID it received at login, because `urls.identity_provider.url` is set ([[09 - Hydra and Kratos Together]] explains why the call is asynchronous).

### Step 8: what logout did not end

Wiki still showed Asha signed in with her old ID token. Hydra ended its own session and Kratos's, but Wiki's own session cookie is Wiki's business; nothing told Wiki. OpenID Connect has front-channel and back-channel logout for that ([[07 - Session Management and Logout in OIDC]]), and neither is configured here. Hydra's logout also revokes no tokens ([[08 - Logout in Hydra]]).

When Asha signed in to Wiki again, both servers had forgotten her: Kratos showed the password form, then, because her identity now has TOTP and `required_aal` is `highest_available`, redirected to a second login flow with `aal=aal2` and the same `login_challenge`. Only after the TOTP code did Kratos accept Hydra's challenge, and the ID token says `amr: ["password","totp"]`. This is the clean case: one fresh authentication with both factors.

### Steps 9 and 10: the two admin views

- Hydra holds three consent sessions for Asha: Reports with `remember: true, remember_for: 3600` (the box she ticked; 3600 s is the reference UI's default), and two for Wiki with `remember: false` (the UI's skip path accepts without `remember`). Each records the `amr` Hydra had at the time, and `acr` is empty in all of them. They survived "sign out everywhere": logout ends login sessions, not consents. The Reports consent is why step 5 and step 6 showed no consent page.
- Kratos holds two sessions: the first, now inactive (disabled by Hydra's logout call in step 7), with methods `password+totp+password`; and the second, active, from step 8.

### Step 11: the logs

- Hydra logged `level=error msg='An error occurred' error='the OAuth 2.0 Authorization request must be aborted'` ten times, all on `GET /oauth2/auth`. Ten is exactly the number of times Hydra redirected the browser to the UI's `/login` or `/consent` in steps 1 to 8. In `oAuth2Authorize` (`oauth2/handler.go`), Hydra logs `consent.ErrAbortOAuth2Request` with `x.LogError` and then does nothing (`// do nothing`), because the redirect has already been written. These lines are normal flow, not failures; filter them out of error-rate alerts or they will drown real errors ([[06 - Reading Ory Logs and Errors]]).
- The other lines are start-up warnings: the admin port has no TLS, the signing keys are generated on first use, and the Kratos binary built without version stamping reports `master` ([[11 - Kratos Configuration Walkthrough]]).

## Expected browser behaviour

Keep the stack running and use a visible browser:

```bash
EXPLORE=1800 ./run.sh &   # starts everything, prints "exploring: ./tmp.XXXX", keeps it up for 30 minutes
SPKI=$(openssl x509 -in tls.crt -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
google-chrome --user-data-dir="$(mktemp -d)" --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP auth.example.com 127.0.0.1" \
  --ignore-certificate-errors-spki-list="$SPKI" https://app.example.com:23906/
```

Sign in as `asha@example.com` with `violet-harbour-lantern-42`.

- **Reports** shows a Sign in link. Clicking it shows the reference UI's "Sign in" card with "To authenticate Reports" under the title, then the consent card listing `openid`, `email` and `profile` with "remember my decision", then "Reports: signed in as" and the claims.
- **Network tab** ("Preserve log" on): the chain from step 1. The form `POST` goes to port 23902 (Kratos), not to the UI. There is no request from the browser to Hydra's admin port or to `/oauth2/token`.
- **Application tab**: all Kratos and Hydra cookies under `auth.example.com`, the app cookies under `app.example.com`.
- **Wiki** (`https://app.example.com:23907/`): Sign in lands straight back on Wiki, signed in.
- **Settings** (`https://auth.example.com:23904/settings`): the QR code and the secret; scan it with an authenticator app and enter a code. Sign out everywhere from Reports, then sign in to Wiki: password, then "Confirm it's you" with a code field.

## How to verify success

- [ ] `./run.sh` output matches the captured output apart from identity and session IDs.
- [ ] Step 1's ID token has `sub` equal to Asha's Kratos identity ID, `amr: ["password"]` and no `acr`.
- [ ] Step 3 shows no login and no consent page, and the same `sid` as step 1.
- [ ] Step 6 asks for the password only, and you can explain why `amr` still contains `totp`.
- [ ] Step 7 ends with no active Kratos session, and step 8 shows Wiki still signed in.
- [ ] You can explain the ten "must be aborted" error lines.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| The UI container exits with "Cannot start the server without the required environment variables!" | `CSRF_COOKIE_NAME` empty or `CSRF_COOKIE_SECRET` shorter than 8 characters (`COOKIE_SECRET` is checked only when `ORY_ADMIN_API_TOKEN` is set) | Set all three variables as in `run.sh` |
| UI `/consent` redirects to `404` | `HYDRA_ADMIN_URL` (or `ORY_SDK_URL`) or the CSRF variables are missing, so the consent route is disabled | Set them; check `isOAuthConsentRouteEnabled` in the image's `src/pkg/index.ts` |
| UI error page: `self-signed certificate` or `unable to verify the first certificate` | The container does not trust the lab certificate | `NODE_EXTRA_CA_CERTS=/certs/tls.crt` and the certificate mounted |
| UI error page: `ECONNREFUSED 127.0.0.1:23902` | The container cannot reach the host's ports | Podman: `--network pasta:-T,23901-23903`; Docker: `--network host` |
| Kratos error: `refusing to parse login_challenge query parameter because oauth2_provider.url is invalid or unset` | Kratos has no `oauth2_provider.url` | Point it at Hydra's admin API |
| Kratos error page "Unable to accept OAuth 2.0 Login Challenge" | Kratos cannot reach Hydra admin, or the challenge expired (30 minutes) or was used | Check the URL; start a new sign-in from the app |
| Logged-in users get the password form when opening an app | Hydra has no session (expired, cookie lost, `prompt=login`, `max_age`) while Kratos has one: Kratos sets `refresh=true` | Expected; align lifetimes ([[09 - Hydra and Kratos Together]]) |
| `email_verified: false` in every ID token | The identity's address is not verified; the reference UI copies the flag | Verify addresses (Lab 07) or import them as verified |
| Logout leaves Kratos signed in | `urls.identity_provider.url` not set, or Kratos admin unreachable from Hydra (Hydra logs "Unable to revoke session in Ory Kratos.") | Set it; check network policy |
| `bind: address already in use` | A previous run is still alive | Stop old `hydra`, `kratos`, `webapp` processes and `docker rm -f u34-lab09-ui` |

## Cleanup

`run.sh` stops Hydra, Kratos, both apps and Chrome, removes the `u34-lab09-ui` container, and deletes the binaries, the certificate and key and its temporary directory on exit. Both Ory servers keep everything in memory. If a run was killed with `kill -9`, remove the container by hand: `docker rm -f u34-lab09-ui`.

## Extension exercises

1. **Registration into the OAuth flow.** Add `registration.after.password.hooks: [{hook: session}]` to `kratos.yml`, click "Sign up" on the login card during a Reports sign-in, and confirm the browser ends in Reports. Remove the hook and record what happens ([[09 - Hydra and Kratos Together]]).
2. **Fresh second factor.** Change Reports so that `/login?prompt=login` also sends `acr_values=aal2`, and find out whether anything in Hydra, Kratos or the reference UI uses it. Then design a working "re-enter your code before deleting the report" flow and say which component enforces it.
3. **Back-channel logout.** Give Wiki a `backchannel_logout_uri`, implement the endpoint (validate the logout token as in [[07 - Session Management and Logout in OIDC]]), and rerun step 7 until Wiki's session ends too. Note what the logout token lacks ([[08 - Logout in Hydra]]).
4. **Claims from metadata.** Store `metadata_public.role: "finance"` on Asha with the admin API and write your own consent handler (or fork the UI's `extractSession`) that puts `role` into the access token. Check it with Hydra's introspection.
5. **Lifetime mismatch.** Set Kratos `session.lifespan: 10m` and Hydra `ttl.authentication_session: 2m`. Predict what happens to the Wiki sign-in after three minutes and after eleven, then test it.
6. **Logout consent.** Register Reports with `skip_logout_consent: true` and confirm that the "Do you wish to log out?" page disappears. What does that page protect against?

## Key takeaways

- Kratos authenticates, Hydra issues tokens, and the UI glues them: it forwards `login_challenge` to Kratos and owns consent, claims and the logout confirmation.
- With `oauth2_provider.url`, Kratos accepts Hydra's login challenge itself, after every factor `required_aal` demands. The ID token's `sub` is the Kratos identity ID, `amr` is the Kratos session's method list, and there is no `acr`.
- Single sign-on needs both sessions: Hydra's `skip` plus a Kratos session gives no form. First-party clients can skip consent with `skip_consent`; everything else should see the consent page.
- `amr` describes the whole Kratos session, not the latest authentication: after `prompt=login` it still lists `totp` that was not used. Enforce fresh factors at Kratos, not by reading `amr`.
- RP-initiated logout through Hydra ends Hydra's and (with `urls.identity_provider.url`) Kratos's sessions. It does not end other apps' sessions, revoke tokens or delete remembered consents.
- Hydra logs every normal redirect to the login and consent UI as an error ("must be aborted"); filter them before alerting.

## Common misconceptions

- **"The reference UI logs the user in."** It renders Kratos's flows; Kratos checks the password and accepts Hydra's challenge.
- **"`amr: ["password","totp"]` means the user just entered a code."** Step 6 shows that list after a password-only reauthentication.
- **"Kratos sends the assurance level as `acr`."** It sends no `acr`; Hydra's consent sessions show it empty.
- **"Sign out everywhere signs the user out of every app."** Wiki stayed signed in (step 8).
- **"Logout forgets what the user consented to."** The Reports consent session survived logout.
- **"Errors in Hydra's log mean something is broken."** The "must be aborted" lines are Hydra's normal redirects.

## Self-check questions

1. In step 1, which component checked the password, and which component told Hydra the subject?
2. Why did step 3 (Wiki) show neither a login form nor a consent page? Name the two settings or states responsible.
3. Why does the ID token in step 5 contain `totp` although Asha typed nothing during that sign-in?
4. What exactly did `prompt=login` cause in Hydra, in Kratos and in the UI, and why was no TOTP code requested?
5. After step 7, which sessions were gone and which remained? Which mechanism would have ended the remaining one?
6. What did Kratos do in step 8 between the password and the redirect to Hydra, and which setting caused it?

> [!success]- Answers
> 1. Kratos checked the password (the form posted to Kratos's `/self-service/login`). Kratos also told Hydra the subject, by calling Hydra's admin API to accept the login challenge (`AcceptLoginRequest`), then redirected the browser to Hydra with the `login_verifier`.
> 2. Hydra had a login session for this browser, so its login request said `skip: true`, and Kratos had a session, so Kratos accepted the challenge without a form. Wiki is registered with `skip_consent: true`, which the reference UI's `shouldSkipConsent` honours.
> 3. Kratos accepted the skip-path challenge with the current session's methods (`sess.AMR`), and the session had gained `totp` when Asha added her authenticator app in step 4.
> 4. Hydra sent the login request with `skip: false` and later started a new login session (new `sid`, new `auth_time`). Kratos set `refresh=true` on the flow, which asks for one first-factor reauthentication; its session already satisfied `aal2`, so no second factor was required. The UI rendered "Confirm it's you" with a password field.
> 5. Hydra's login session and the Kratos session were gone; Reports' local session too. Wiki's local session, all issued tokens and the remembered consents remained. Back-channel or front-channel logout to Wiki would have ended Wiki's session.
> 6. It saw that the identity has TOTP and that `session.whoami.required_aal` is `highest_available`, so the `aal1` session did not satisfy it; it redirected to a new login flow with `aal=aal2` and the same `login_challenge`, and accepted Hydra's challenge only after the code.

## Exercises

1. From the output, list every redirect in step 1 and label it with the component that issued it and the reason.
2. Which of the seven cookies in step 2 would an attacker need to steal to sign in to Wiki as Asha from another browser, and for how long would it work?
3. Write the HTTP request the UI sends to Hydra's admin API to accept Reports' consent, with the body the reference UI builds from `extractSession`.
4. Run step 6 twice in a row. Predict the `amr` value, then check.
5. Change `session.whoami.required_aal` to `aal1` and rerun. Which steps change, and what does step 8's ID token say?

## What changed in your mental model?

Before: "Kratos plus Hydra" is a login page that produces tokens. After: it is three components, each with its own state, joined by a challenge handshake. Kratos owns who Asha is and how strongly she is authenticated, Hydra owns which apps get tokens and when it asks Kratos again, and the UI owns consent and claims. The claims in a token are a snapshot of decisions made in different places at different times: `amr` is the Kratos session's history, `auth_time` is Hydra's last fresh login, `email_verified` is whatever the UI copied. Logging out is three separate questions (Hydra, Kratos, each app), and this setup answers only the first two.

## Can you explain this to a teammate?

A teammate wants to protect "delete report" by checking that the ID token's `amr` contains `totp` after a `prompt=login` sign-in. Using steps 5 and 6 of the output, explain in two minutes why that check passes without a fresh code, and what to do instead.

## Red-team this design

> The team deploys Kratos, Hydra and the reference UI. To avoid the consent page they set `TRUSTED_CLIENT_IDS` to every client ID, including partner clients created through dynamic client registration. Their admin portal requires `"totp" in amr` and treats `auth_time` as irrelevant. Apps link to Kratos's self-service logout. `urls.identity_provider.url` is unset because "Kratos and Hydra are on the same host". The UI container reaches Hydra's admin API through the public ingress "so we don't need a second network", and no one filters Hydra's error logs because "they are always noisy".

What can go wrong?

> [!success]- Discussion
> - **Trusting every client:** a partner or dynamically registered client gets Asha's email and profile without her ever seeing a consent page. Skip consent only for first-party clients you operate, by `skip_consent` or an explicit list.
> - **`"totp" in amr` as step-up:** step 6 shows `totp` in `amr` after a password-only reauthentication, and step 5 shows it with no authentication at all. Require `aal2` with `refresh` at Kratos for sensitive actions and check `auth_time`.
> - **Logout through Kratos only:** Hydra's session survives, so apps sign Asha straight back in (only Kratos asks again, when its session is gone), and `prompt=none` checks still succeed ([[09 - Hydra and Kratos Together]]). Log out through Hydra.
> - **`urls.identity_provider.url` unset:** even a Hydra logout leaves the Kratos session alive; "same host" is irrelevant, the setting is what makes Hydra call Kratos.
> - **Hydra admin on the public ingress:** anyone can accept login challenges for any subject and mint tokens as anyone. Keep admin APIs on a private network ([[10 - Hydra Configuration, Database and Deployment]]).
> - **Unfiltered error logs:** the normal "must be aborted" lines hide real errors such as "Unable to revoke session in Ory Kratos.", so a broken logout path goes unnoticed. Filter the known-normal lines and alert on the rest.

## Common interview and system-design question

*"You run Ory Kratos for your own product. How do you give off-the-shelf tools such as Grafana single sign-on with MFA, and how do you make sure a sensitive action really required a second factor?"* A strong answer puts Hydra in front as the OpenID Connect provider and Kratos behind it as the login layer (`oauth2_provider.url`, a UI that forwards `login_challenge`), with consent shown for third-party clients and skipped only for first-party ones; keys accounts on `sub`; enforces MFA at Kratos with `required_aal: highest_available`; and explains the two sessions, `skip` and `refresh`. For step-up, it says that `amr` reflects the Kratos session's history (so it cannot prove a fresh factor), and that the robust approach is a Kratos login flow with `aal=aal2` and `refresh=true`, plus a check of `auth_time`, or a claim set by your own login code. It covers logout through Hydra with `identity_provider` configured, back-channel logout to the apps, keeping both admin APIs private, and filtering Hydra's normal "must be aborted" log lines.

## What to build next

Do [[Lab 10 - Multi-Tenant Authorization in Keto]], which adds the next question after "who is Asha?": "may Asha do this, in this tenant?". [[Lab 11 - Protecting an API with Oathkeeper]] then puts a gateway in front of an API that accepts the Kratos sessions and Hydra tokens from this lab. For the homelab version of this wiring, read [[06 - Deploying Kratos and Hydra with Flux]].

**Next:** [[Lab 10 - Multi-Tenant Authorization in Keto]]
