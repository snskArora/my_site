#iam-ory #labs #hydra

# Lab 04 - OAuth code flow with PKCE by hand

> [!abstract] What you will learn
> - How to run the OAuth 2.0 authorization code flow with Proof Key for Code Exchange (PKCE) one request at a time: you make the verifier with `openssl`, build the authorization URL yourself, act as the browser, read the code from the address bar and redeem it with curl.
> - What every redirect, parameter and cookie looks like in the browser's Network panel, captured from real Chrome against a local Ory Hydra v26.2.0.
> - How the authorization server refuses a replayed code (and revokes the tokens issued from it), a wrong verifier, an unregistered redirect URI and the `plain` challenge method.
> - How authorization code injection works (Mallory plants a code for her own account in Asha's callback), and how PKCE on the client stops it while a client without PKCE ends up holding Mallory's token.
> - Why "the server supports PKCE" is not "the server enforces PKCE", and the one Hydra setting that changes it.
> - Where in the flow each check happens, so you can tell from the browser alone whether a failure is the client's, the server's or the user's.

## Objective

Do the authorization code flow by hand, slowly enough to see everything: the front channel (the redirects your browser follows), the back channel (the token request your terminal sends), and the binding between them that PKCE provides. Then break the flow on purpose in five ways, and fix the server's configuration so that a client cannot skip PKCE.

This lab is the hands-on companion to [[03 - Authorization Code Flow with PKCE]], which explains every parameter and runs the flow with curl as the browser. Here a real browser does the browser's part, with DevTools open, and you do the client's part with your own hands. The authorization server is Ory Hydra v26.2.0 (Ory's open-source OAuth 2.0 and OpenID Connect server), but nothing in Part A is Hydra-specific except the admin API used to register the client; [[Lab 08 - Hydra Authorization Code with PKCE]] covers Hydra's own side of the flow in depth.

> [!danger] Only against your own servers
> Everything runs on `127.0.0.1`. Mallory's "attack" in step 10 is you logging in as a second test user on your own server. Never replay or inject codes against a system you do not own.

> [!warning] Toy code
> Hydra runs in `--dev` mode (plain HTTP, `_dev` cookie names) with an in-memory database, and the login and consent app accepts two hard-coded users. The redirect URI points at a port where nothing listens, on purpose: that is how you get to read the code from the address bar.

## Prerequisites

- [[Lab 00 - Environment Setup]]: Go 1.27, curl, openssl, jq, Python 3, Google Chrome (or any browser with DevTools), and the Hydra v26.2.0 binary from `demos/build-ory.sh` (found through `${ORY_BIN:-../../bin}`). No containers and no Kubernetes.
- Reading: [[03 - Authorization Code Flow with PKCE]] for the parameters, and [[01 - Browser DevTools for Identity]] if you have not used the Network panel's "Preserve log" before.
- Ports 23720 (Hydra public), 23721 (Hydra admin) and 23723 (login and consent app) free on `127.0.0.1`. Port 23724 must have *nothing* listening: it is the client's redirect URI.

All files are in `demos/06-labs/lab-04-pkce-by-hand/`. The login and consent app is the book's shared one from `demos/03-protocols/02-00-login-consent/` ([[03 - The Login and Consent Challenge Flow]]); `lab.sh` builds it from there.

## Architecture

```mermaid
flowchart LR
    subgraph You["You"]
        Br["Browser with DevTools (Asha, front channel)"]
        Term["Terminal with curl (the client, back channel)"]
    end
    subgraph AS["Authorization server (auth.example.com role)"]
        HP["Hydra public 127.0.0.1:23720: /oauth2/auth, /oauth2/token"]
        HA["Hydra admin 127.0.0.1:23721: /admin/clients, /admin/oauth2/introspect"]
        LC["Login and consent app 127.0.0.1:23723"]
    end
    CB["127.0.0.1:23724/callback (nothing listens: you read the code from the address bar)"]
    Br -->|"authorization request, login form, consent form"| HP
    Br --> LC
    LC -->|"accept login and consent"| HA
    HP -.->|"303 with code and state"| CB
    Term -->|"POST /oauth2/token with code and code_verifier"| HP
    Term -->|"register client, introspect"| HA
```

The client in this lab is `photo-cli`, a **public client**: it has no secret (`token_endpoint_auth_method: none`), like a command-line tool or a mobile app ([[02 - Roles, Clients and Client Authentication]]). That makes PKCE the only thing tying the code to the client instance that asked for it. The trust boundary that matters is the browser: anything in a URL (the authorization request, the code, `state`) is visible to the user, to browser extensions, to history and to anyone who can register the same redirect, so none of it may be usable on its own.

```mermaid
sequenceDiagram
    autonumber
    participant T as Terminal (client)
    participant B as Browser (Asha)
    participant H as Hydra /oauth2/auth and /oauth2/token
    participant L as Login and consent app
    Note over T: make code_verifier (random), code_challenge = BASE64URL(SHA256(verifier)), state
    T->>B: you paste the authorization URL (challenge and state, never the verifier)
    B->>H: GET /oauth2/auth?response_type=code&client_id=photo-cli&redirect_uri&scope&state&code_challenge&code_challenge_method=S256
    H-->>B: 302 to /login?login_challenge (Set-Cookie login CSRF)
    B->>L: GET /login, then POST /login (asha)
    L-->>B: 303 back to /oauth2/auth with login_verifier
    B->>H: GET /oauth2/auth?...&login_verifier
    H-->>B: 302 to /consent?consent_challenge (Set-Cookie consent CSRF)
    B->>L: GET /consent, then POST /consent (Allow)
    L-->>B: 303 back to /oauth2/auth with consent_verifier
    B->>H: GET /oauth2/auth?...&consent_verifier
    H-->>B: 303 to 127.0.0.1:23724/callback?code&scope&state
    B--xB: connection refused: the code sits in the address bar
    Note over T: compare state, copy code
    T->>H: POST /oauth2/token grant_type=authorization_code, client_id, code, redirect_uri, code_verifier
    Note over H: code unused and unexpired, same client and redirect_uri, SHA256(verifier) equals challenge
    H-->>T: 200 access_token (Cache-Control no-store)
```

## The files

`hydra.yml`:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 23720
  admin:
    host: 127.0.0.1
    port: 23721
urls:
  self:
    issuer: http://127.0.0.1:23720/
  login: http://127.0.0.1:23723/login
  consent: http://127.0.0.1:23723/consent
secrets:
  system:
    - lab04-demo-secret-not-for-production
```

Hydra's default access tokens are opaque strings (`ory_at_…`), which is all this lab needs; the token is checked with introspection instead of being decoded. `urls.login` and `urls.consent` tell Hydra where to send the browser to authenticate Asha and ask for her consent.

`pkce-enforced.yml`, layered on top for the fix in step 13:

```yaml
oauth2:
  pkce:
    enforced: true
```

`client.json`, the client registration:

```json
{
  "client_id": "photo-cli",
  "client_name": "Photo CLI",
  "token_endpoint_auth_method": "none",
  "grant_types": ["authorization_code"],
  "response_types": ["code"],
  "scope": "photos.read",
  "redirect_uris": ["http://127.0.0.1:23724/callback"]
}
```

`lab.sh` starts and stops the servers for the by-hand steps:

```bash
#!/usr/bin/env bash
# Lab 04: start or stop the local authorization server for the by-hand steps.
#   ./lab.sh up            Hydra (default PKCE settings) + login and consent app, in the background
#   ./lab.sh up-enforced   the same with oauth2.pkce.enforced: true
#   ./lab.sh down          stop both
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
PUB=http://127.0.0.1:23720 LC=http://127.0.0.1:23723
down() {
  [ -f tmp.pids ] && kill $(cat tmp.pids) 2>/dev/null
  for _ in $(seq 25); do curl -s -o /dev/null $PUB/health/alive || curl -s -o /dev/null $LC/healthz || break; sleep 0.2; done
  rm -f tmp.pids
}
up() {
  [ -x "$HYDRA" ] || { echo "Hydra not found at $HYDRA: run ../../build-ory.sh or set ORY_BIN"; exit 1; }
  mkdir -p bin
  (cd ../../03-protocols/02-00-login-consent && go build -o "$OLDPWD/bin/loginconsent" .) || exit 1
  down
  $HYDRA serve all --dev --sqa-opt-out "$@" >> hydra.log 2>&1 & echo $! > tmp.pids
  for _ in $(seq 50); do curl -sf $PUB/health/ready > /dev/null && break; sleep 0.2; done
  ./bin/loginconsent -listen 127.0.0.1:23723 -admin http://127.0.0.1:23721 >> loginconsent.log 2>&1 & echo $! >> tmp.pids
  until curl -s -o /dev/null $LC/healthz; do sleep 0.2; done
  echo "Hydra public $PUB, admin http://127.0.0.1:23721, login and consent $LC (users asha / correct-horse-battery, mallory / mallory-pass)"
}
case "${1:-}" in
  up) up -c hydra.yml ;;
  up-enforced) up -c hydra.yml -c pkce-enforced.yml ;;
  down) down ;;
  *) echo "usage: $0 up|up-enforced|down"; exit 2 ;;
esac
```

## Part A: the flow by hand

Open two terminals in `demos/06-labs/lab-04-pkce-by-hand/`. The first runs the servers; the second is "the client".

### Step 1: start the authorization server

```bash
./lab.sh up
```

```text
Hydra public http://127.0.0.1:23720, admin http://127.0.0.1:23721, login and consent http://127.0.0.1:23723 (users asha / correct-horse-battery, mallory / mallory-pass)
```

### Step 2: read the discovery document

A client should never hard-code endpoints it can discover. OpenID Connect Discovery publishes them at a well-known URL ([[03 - Discovery, JWKS and Key Rotation]]):

```bash
curl -s http://127.0.0.1:23720/.well-known/openid-configuration | jq '{issuer, authorization_endpoint, token_endpoint, code_challenge_methods_supported}'
```

Note `code_challenge_methods_supported`: Hydra lists `plain` and `S256`. Keep that in mind for step 12.

### Step 3: register the client

```bash
curl -s -X POST http://127.0.0.1:23721/admin/clients -H 'Content-Type: application/json' -d @client.json | jq '{client_id, token_endpoint_auth_method, redirect_uris, client_secret}'
```

The response has `client_secret: null`: a public client has nothing to keep secret. Hydra's admin API has no authentication of its own in v26.2.0, which is why it listens on a separate port that must never be exposed ([[10 - Hydra Configuration, Database and Deployment]]).

### Step 4: make the verifier, the challenge and `state`

```bash
VERIFIER=$(openssl rand 32 | basenc --base64url | tr -d '=')
CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary | basenc --base64url | tr -d '=')
STATE=$(openssl rand 16 | basenc --base64url | tr -d '=')
echo "$VERIFIER  ${#VERIFIER}"; echo "$CHALLENGE"; echo "$STATE"
```

Thirty-two random bytes in base64url without padding give 43 characters, the length RFC 7636 recommends: the verifier must be a "high-entropy cryptographic random STRING using the unreserved characters … with a minimum length of 43 characters and a maximum length of 128 characters" ([RFC 7636 §4.1](https://www.rfc-editor.org/rfc/rfc7636#section-4.1)). The challenge is `BASE64URL(SHA256(verifier))`, also 43 characters. `tr -d '='` matters: RFC 7636 uses base64url *without* padding, and a challenge with a trailing `=` never matches.

### Step 5: open the authorization URL in a browser

```bash
echo "http://127.0.0.1:23720/oauth2/auth?response_type=code&client_id=photo-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A23724%2Fcallback&scope=photos.read&state=$STATE&code_challenge=$CHALLENGE&code_challenge_method=S256"
```

Open a new browser window with a throwaway profile (`google-chrome --user-data-dir="$(mktemp -d)"`), open DevTools (F12), select the Network panel, tick **Preserve log** (otherwise every redirect clears the list), and paste the URL. Log in as `asha` with `correct-horse-battery`, keep `photos.read` ticked and press **Allow**. The browser ends on an error page, "This site can't be reached. 127.0.0.1 refused to connect. ERR_CONNECTION_REFUSED". That is expected: the redirect URI belongs to a client that is not running. The address bar holds the authorization response.

### Step 6: check `state`, then redeem the code

Copy the address bar into the client terminal:

```bash
CB_URL='http://127.0.0.1:23724/callback?code=ory_ac_...&scope=photos.read&state=...'   # paste yours
CODE=$(python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query)["code"][0])' "$CB_URL")
python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query)["state"][0])' "$CB_URL"   # must equal $STATE
curl -s -i http://127.0.0.1:23720/oauth2/token -d grant_type=authorization_code -d client_id=photo-cli \
  --data-urlencode "code=$CODE" -d redirect_uri=http://127.0.0.1:23724/callback --data-urlencode "code_verifier=$VERIFIER"
```

A public client authenticates with nothing but its `client_id` in the body. The `redirect_uri` must be identical to the one in the authorization request (RFC 6749 §4.1.3). The verifier travels only here, on the direct connection to the token endpoint.

### Step 7: ask the server about the token

```bash
AT='ory_at_...'   # from the token response
curl -s -d "token=$AT" http://127.0.0.1:23721/admin/oauth2/introspect | jq '{active, sub, client_id, scope}'
```

### Steps 8 to 12: break it

Each break uses a fresh flow (repeat steps 4 and 5 first, except where noted):

- **Step 8, code replay.** Run the step 6 `curl` again with the same code, then repeat step 7.
- **Step 9, wrong verifier.** Do a fresh flow, then redeem with a different verifier (`openssl rand 32 | basenc --base64url | tr -d '='`). Do **not** retry the same code afterwards; start a new flow. [[03 - Authorization Code Flow with PKCE]] explains why retrying a code after a failed PKCE check is dangerous with Hydra's default configuration.
- **Step 10, code injection.** In a *second* throwaway browser profile, Mallory starts her own flow with her own verifier and logs in as `mallory` / `mallory-pass`. She copies the code from *her* address bar and sends Asha a link to `http://127.0.0.1:23724/callback?code=<her code>&state=…`. Redeem Mallory's code with *Asha's* verifier. Then repeat with a flow that has no PKCE at all (remove `&code_challenge=…&code_challenge_method=S256` from both Mallory's URL and the token request) and introspect the token you got.
- **Step 11, unregistered redirect URI.** Change `redirect_uri` in the authorization URL to `http%3A%2F%2F127.0.0.1%3A23724%2Fcallback%2F` (one trailing slash) and open it.
- **Step 12, `plain`.** Put the *verifier* in `code_challenge` and set `code_challenge_method=plain`, open it, and log in and consent.

### Step 13: fix the server

```bash
./lab.sh up-enforced
curl -s -X POST http://127.0.0.1:23721/admin/clients -H 'Content-Type: application/json' -d @client.json > /dev/null   # the in-memory database started empty
```

Open the authorization URL *without* `code_challenge` and `code_challenge_method`, log in and consent, and look at where you land. Then do a normal flow with PKCE and redeem it.

## Part B: the same steps, captured

`run.sh` performs every step above, with headless Chrome as Asha's (and Mallory's) browser and curl as the client. `browser.py` drives Chrome over the DevTools protocol (the same protocol DevTools itself uses), fills in the login form, presses Allow, stops when the browser reaches the redirect URI, and prints one line per request the way the Network panel shows it, with the cookies sent and set (names and attributes, never values).

`run.sh`:

```bash
#!/usr/bin/env bash
# Lab 04: the authorization code flow with PKCE, step by step, with headless Chrome as Asha's browser
# and curl as the client. Repeats every by-hand step of the lab and captures the output.
set -u
cd "$(dirname "$0")"
PUB=http://127.0.0.1:23720 ADM=http://127.0.0.1:23721
CB=http://127.0.0.1:23724/callback CLIENT=photo-cli
trap './lab.sh down >/dev/null; rm -rf tmp.chrome.*' EXIT
rm -f hydra.log loginconsent.log

b64url() { basenc --base64url | tr -d '='; }
param() { python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query).get(sys.argv[2],[""])[0])' "$1" "$2"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
newpkce() { VERIFIER=$(openssl rand 32 | b64url); CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary | b64url); STATE=$(openssl rand 16 | b64url); }
authurl() { # [challenge] [method] [redirect_uri]
  local u="$PUB/oauth2/auth?response_type=code&client_id=$CLIENT&redirect_uri=$(printf %s "${3:-$CB}" | jq -sRr @uri)&scope=photos.read&state=$STATE"
  [ -n "${1:-}" ] && u+="&code_challenge=$1&code_challenge_method=${2:-S256}"
  printf '%s' "$u"
}
browser() { python3 browser.py --stop-at "$CB" "$@" | tee tmp.browser | grep -v '^FINAL'; FINAL=$(sed -n 's/^FINAL //p' tmp.browser); rm -f tmp.browser; }
redeem() { # code [verifier]
  curl -s $PUB/oauth2/token -d grant_type=authorization_code -d client_id=$CLIENT --data-urlencode "code=$1" \
    --data-urlencode "redirect_uri=$CB" ${2:+--data-urlencode "code_verifier=$2"}
}
verdict() { json '"200 access_token=" + d["access_token"][:14] + "... scope=" + d["scope"] if "access_token" in d else d["error"] + ": " + d.get("error_description","").split(". ",1)[-1]'; }
introspect() { curl -s -d "token=$1" $ADM/admin/oauth2/introspect | json 'json.dumps({k:d[k] for k in ("active","sub","client_id","scope") if k in d})'; }

echo "Hydra $(${ORY_BIN:-../../bin}/hydra version | sed -n 's/^Version: *//p'), $(go version | cut -d' ' -f3), curl $(curl --version | head -1 | cut -d' ' -f2), $(openssl version | cut -d' ' -f1-2)"
./lab.sh up > /dev/null || exit 1

echo; echo "== Step 2. Discovery: where the endpoints are and what the server says it supports"
curl -s $PUB/.well-known/openid-configuration | json '"\n".join(f"{k}: {d[k]}" for k in ("issuer","authorization_endpoint","token_endpoint","code_challenge_methods_supported","token_endpoint_auth_methods_supported"))'

echo; echo "== Step 3. Register the public client (POST /admin/clients with client.json)"
curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d @client.json \
  | json 'json.dumps({k:d.get(k) for k in ("client_id","token_endpoint_auth_method","grant_types","redirect_uris","scope","client_secret")})'

echo; echo "== Step 4. The client makes a code verifier, its challenge, and a state value"
newpkce
echo "code_verifier  = $VERIFIER  (${#VERIFIER} characters, kept by the client)"
echo "code_challenge = $CHALLENGE  (BASE64URL(SHA256(verifier)), goes in the URL)"
echo "state          = $STATE"
echo "recomputed     = $(printf %s "$VERIFIER" | openssl dgst -sha256 -binary | b64url)"

echo; echo "== Step 5. Asha's browser opens the authorization URL, logs in, allows, and is sent to the redirect URI"
echo "URL: $(authurl "$CHALLENGE")"
browser --log --params "$(authurl "$CHALLENGE")"

echo; echo "== Steps 6 and 7. The client checks state, then redeems the code on the back channel"
CODE=$(param "$FINAL" code)
[ "$(param "$FINAL" state)" = "$STATE" ] && echo "state in callback = state sent: OK"
echo "POST $PUB/oauth2/token"
echo "  grant_type=authorization_code&client_id=$CLIENT&code=${CODE:0:20}...&redirect_uri=$CB&code_verifier=${VERIFIER:0:8}..."
curl -s -D tmp.hdr -o tmp.body $PUB/oauth2/token -d grant_type=authorization_code -d client_id=$CLIENT --data-urlencode "code=$CODE" \
  --data-urlencode "redirect_uri=$CB" --data-urlencode "code_verifier=$VERIFIER"
grep -iE '^(HTTP|cache-control|pragma|content-type)' tmp.hdr | tr -d '\r'
json 'json.dumps({k:(v[:20]+"..." if k.endswith("token") else v) for k,v in d.items()}, indent=2)' < tmp.body
AT=$(json 'd["access_token"]' < tmp.body); rm -f tmp.hdr tmp.body
echo "introspection (admin port): $(introspect "$AT")"

echo; echo "== Step 8. BREAK: redeem the same code a second time"
echo "second redemption: $(redeem "$CODE" "$VERIFIER" | verdict)"
echo "the access token from step 6: $(introspect "$AT")"

echo; echo "== Step 9. BREAK: a fresh flow, redeemed with the wrong verifier (and never retried)"
newpkce; browser "$(authurl "$CHALLENGE")"
WRONG=$(openssl rand 32 | b64url)
echo "redeem with a different 43-character verifier: $(redeem "$(param "$FINAL" code)" "$WRONG" | verdict)"

echo; echo "== Step 10. BREAK: code injection. Mallory logs in as herself and plants her code in Asha's callback"
newpkce; ASHA_VERIFIER=$VERIFIER
STATE=$(openssl rand 16 | b64url); read MV MC < <(V=$(openssl rand 32 | b64url); echo "$V $(printf %s "$V" | openssl dgst -sha256 -binary | b64url)")
browser --user mallory --password mallory-pass "$(authurl "$MC")"
M_CODE=$(param "$FINAL" code)
echo "10a. Asha's client (uses PKCE) redeems Mallory's code with Asha's verifier: $(redeem "$M_CODE" "$ASHA_VERIFIER" | verdict)"
browser --user mallory --password mallory-pass "$(authurl)"
M_CODE=$(param "$FINAL" code)
echo "10b. Mallory's flow without PKCE, Asha's client sends its verifier anyway: $(redeem "$M_CODE" "$ASHA_VERIFIER" | verdict)"
browser --user mallory --password mallory-pass "$(authurl)"
M_CODE=$(param "$FINAL" code)
R=$(redeem "$M_CODE")
echo "10c. a client that does not use PKCE redeems Mallory's code: $(echo "$R" | verdict)"
echo "    whose token did Asha's client just get? $(introspect "$(echo "$R" | json 'd["access_token"]')")"

echo; echo "== Step 11. BREAK: a redirect_uri that is not registered (trailing slash)"
newpkce; browser --log "$(authurl "$CHALLENGE" S256 "$CB/")"

echo; echo "== Step 12. BREAK: code_challenge_method=plain (the verifier itself in the URL)"
newpkce; browser --log "$(authurl "$VERIFIER" plain)"
echo "callback: error=$(param "$FINAL" error)  error_description=$(param "$FINAL" error_description)"

echo; echo "== Step 13. FIX: restart Hydra with oauth2.pkce.enforced: true (pkce-enforced.yml)"
./lab.sh down; ./lab.sh up-enforced > /dev/null || exit 1
curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d @client.json > /dev/null
newpkce; browser --log "$(authurl)"
echo "13a. no code_challenge: error=$(param "$FINAL" error)  error_description=$(param "$FINAL" error_description)"
newpkce; browser "$(authurl "$CHALLENGE")"
echo "13b. with PKCE, correct verifier: $(redeem "$(param "$FINAL" code)" "$VERIFIER" | verdict)"

echo; echo "== Login and consent app log (first run, first flow)"
head -4 loginconsent.log | grep -v listening
```

`browser.py` (Python 3.13, standard library only):

```python
#!/usr/bin/env python3
"""Drive headless Chrome through an OAuth login over the DevTools protocol and print what its Network panel shows.

Standard library only. Chrome is started with --remote-debugging-pipe, so no debugging port is opened.
It fills the login form (username, password) and presses Allow on the consent form, then stops when the
browser reaches the redirect URI (or after --timeout seconds). Cookie values are never printed.
"""
import argparse
import collections
import fcntl
import json
import os
import select
import shutil
import subprocess
import tempfile
import time
import urllib.parse


class Chrome:
    def __init__(self, args):
        r1, w1 = os.pipe()
        r2, w2 = os.pipe()

        def child_fds():
            a = fcntl.fcntl(r1, fcntl.F_DUPFD, 10)
            b = fcntl.fcntl(w2, fcntl.F_DUPFD, 10)
            os.dup2(a, 3)
            os.dup2(b, 4)

        self.proc = subprocess.Popen(args, pass_fds=(3, 4), preexec_fn=child_fds, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
        os.close(r1)
        os.close(w2)
        self.w, self.r, self.buf, self.next_id = w1, r2, b"", 0
        self.events = collections.deque()

    def send(self, method, params=None, session=None):
        self.next_id += 1
        msg = {"id": self.next_id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        os.write(self.w, json.dumps(msg).encode() + b"\0")
        return self.next_id

    def read(self, timeout):
        while b"\0" not in self.buf:
            ready, _, _ = select.select([self.r], [], [], timeout)
            if not ready:
                return None
            chunk = os.read(self.r, 1 << 20)
            if not chunk:
                return None
            self.buf += chunk
        raw, self.buf = self.buf.split(b"\0", 1)
        return json.loads(raw)

    def call(self, method, params=None, session=None, timeout=10):
        want = self.send(method, params, session)
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = self.read(deadline - time.time())
            if msg is None:
                break
            if msg.get("id") == want:
                return msg.get("result", {})
            if "method" in msg:
                self.events.append(msg)
        return {}

    def next_event(self, timeout):
        if self.events:
            return self.events.popleft()
        msg = self.read(timeout)
        while msg is not None and "method" not in msg:
            msg = self.read(timeout)
        return msg

    def close(self):
        try:
            self.send("Browser.close")
            self.proc.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            pass
        try:
            os.killpg(self.proc.pid, 9)
        except ProcessLookupError:
            pass
        self.proc.wait()


FILL_JS = """(() => {
  const f = document.querySelector('form');
  if (!f) return 'no-form';
  const u = f.querySelector('[name=username]');
  if (u) { u.value = %s; f.querySelector('[name=password]').value = %s; f.submit(); return 'login'; }
  const allow = f.querySelector('button[value=allow]');
  if (allow) { allow.click(); return 'consent'; }
  return 'other-form';
})()"""


def short(url, width):
    return url if len(url) <= width else url[:width - 14] + "..." + url[-11:]


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("url")
    ap.add_argument("--stop-at", required=True, help="URL prefix of the redirect URI")
    ap.add_argument("--user", default="asha")
    ap.add_argument("--password", default="correct-horse-battery")
    ap.add_argument("--log", action="store_true", help="print one line per request, like the Network panel")
    ap.add_argument("--params", action="store_true", help="also list the query parameters of each Location")
    ap.add_argument("--timeout", type=float, default=20)
    a = ap.parse_args()

    profile = tempfile.mkdtemp(prefix="tmp.chrome.", dir=os.getcwd())
    chrome = Chrome(["google-chrome", "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                     "--remote-debugging-pipe", "--user-data-dir=" + profile, "about:blank"])
    chains, rx, sx, final, out = collections.defaultdict(list), collections.defaultdict(list), collections.defaultdict(list), "", []

    def sync(rid):  # attach the n-th ExtraInfo event of a request ID to the n-th hop of its redirect chain
        for n, hop in enumerate(chains[rid]):
            if n < len(rx[rid]) and "cookies" not in hop:
                hop["cookies"] = [c["cookie"]["name"] for c in rx[rid][n].get("associatedCookies", []) if not c.get("blockedReasons")]
            if n < len(sx[rid]) and "setcookies" not in hop:
                h = {k.lower(): v for k, v in sx[rid][n].get("headers", {}).items()}
                hop["setcookies"] = [l.split("=", 1)[0] + " (" + "; ".join(x.strip() for x in l.split(";")[1:]
                                     if not x.strip().lower().startswith("expires")) + ")" for l in h.get("set-cookie", "").split("\n") if l]

    try:
        version = chrome.call("Browser.getVersion").get("product", "?")
        target = chrome.call("Target.createTarget", {"url": "about:blank"})["targetId"]
        session = chrome.call("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
        for d in ("Network.enable", "Page.enable"):
            chrome.call(d, {}, session)
        chrome.call("Page.navigate", {"url": a.url}, session)
        end, done, settle, last = time.time() + a.timeout, False, None, time.time()
        while time.time() < end and not (done and time.time() > settle) and time.time() - last < 3:
            ev = chrome.next_event(0.2)
            if ev is None or ev.get("sessionId") != session:
                continue
            if ev["method"].startswith(("Network.", "Page.")):
                last = time.time()
            m, p = ev["method"], ev.get("params", {})
            rid = p.get("requestId")
            if m == "Network.requestWillBeSent":
                if p.get("redirectResponse") and chains[rid]:
                    chains[rid][-1]["status"] = p["redirectResponse"]["status"]
                    chains[rid][-1]["location"] = p["redirectResponse"]["headers"].get("Location", "")
                r = p["request"]
                hop = {"method": r["method"], "url": r["url"], "status": None, "location": "", "post": r.get("postData", "")}
                chains[rid].append(hop)
                out.append(hop)
                if r["url"].startswith(a.stop_at):
                    final = r["url"]
            elif m == "Network.requestWillBeSentExtraInfo":
                rx[rid].append(p)
            elif m == "Network.responseReceivedExtraInfo":
                sx[rid].append(p)
            elif m == "Network.responseReceived" and chains[rid]:
                chains[rid][-1]["status"] = p["response"]["status"]
            elif m == "Network.loadingFailed" and chains[rid]:
                chains[rid][-1]["status"] = p.get("errorText", "failed")
                if final and not done:
                    done, settle = True, time.time() + 0.3
            elif m == "Page.loadEventFired" and not final:
                chrome.call("Runtime.evaluate", {"expression": FILL_JS % (json.dumps(a.user), json.dumps(a.password)),
                                                 "returnByValue": True}, session)
            if rid:
                sync(rid)
        text = chrome.call("Runtime.evaluate", {"expression": "document.body ? document.body.innerText : ''",
                                                "returnByValue": True}, session).get("result", {}).get("value", "")
    finally:
        chrome.close()
        shutil.rmtree(profile, ignore_errors=True)

    if a.log:
        print(f"  ({version.replace('HeadlessChrome', 'Chrome')}, fresh profile)")
        for r in out:
            if r["url"].endswith("/favicon.ico") or r["url"].startswith("data:"):
                continue
            line = f"  {r['method']:<4} {short(r['url'], 96)}  -> {r['status']}"
            print(line)
            if r["post"]:
                print("       form: " + ", ".join(k + ("=" + v if k in ("username", "action", "scope") else "=…")
                                                for k, v in urllib.parse.parse_qsl(r["post"])))
            if r.get("cookies"):
                print("       cookies sent: " + ", ".join(r["cookies"]))
            for c in r.get("setcookies", []):
                print("       set-cookie: " + c)
            if r["location"]:
                print("       Location: " + short(r["location"], 100))
                if a.params:
                    for k, v in urllib.parse.parse_qsl(urllib.parse.urlsplit(r["location"]).query):
                        print(f"         {k:<22} {v if len(v) <= 60 else v[:44] + '...' + v[-10:]}")
        if not final and text:
            print("  page text: " + " | ".join(l.strip() for l in text.splitlines() if l.strip())[:300])
    print("FINAL " + (final or "none"))


if __name__ == "__main__":
    main()
```

```bash
cd demos/06-labs/lab-04-pkce-by-hand
./run.sh
```

Output (Ory Hydra v26.2.0 built from source with SQLite, Go 1.27.4, curl 8.14.1, OpenSSL 3.5.6, Google Chrome 148.0.7778.178 headless, captured 2026-11-29):

```text
Hydra v26.2.0, go1.27.4, curl 8.14.1, OpenSSL 3.5.6

== Step 2. Discovery: where the endpoints are and what the server says it supports
issuer: http://127.0.0.1:23720/
authorization_endpoint: http://127.0.0.1:23720/oauth2/auth
token_endpoint: http://127.0.0.1:23720/oauth2/token
code_challenge_methods_supported: ['plain', 'S256']
token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'private_key_jwt', 'none']

== Step 3. Register the public client (POST /admin/clients with client.json)
{"client_id": "photo-cli", "token_endpoint_auth_method": "none", "grant_types": ["authorization_code"], "redirect_uris": ["http://127.0.0.1:23724/callback"], "scope": "photos.read", "client_secret": null}

== Step 4. The client makes a code verifier, its challenge, and a state value
code_verifier  = 8x1rQS9Z4816C04TL5bOpG9-_FUa64EncQfu-ijgalc  (43 characters, kept by the client)
code_challenge = MIf4XfRGHwCZ5yRGhoGleLuekZ0_hh6KfqzXT6zwLoU  (BASE64URL(SHA256(verifier)), goes in the URL)
state          = l1iAk3wugA0qL662Vt9Efw
recomputed     = MIf4XfRGHwCZ5yRGhoGleLuekZ0_hh6KfqzXT6zwLoU

== Step 5. Asha's browser opens the authorization URL, logs in, allows, and is sent to the redirect URI
URL: http://127.0.0.1:23720/oauth2/auth?response_type=code&client_id=photo-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A23724%2Fcallback&scope=photos.read&state=l1iAk3wugA0qL662Vt9Efw&code_challenge=MIf4XfRGHwCZ5yRGhoGleLuekZ0_hh6KfqzXT6zwLoU&code_challenge_method=S256
  (Chrome/148.0.7778.178, fresh profile)
  GET  http://127.0.0.1:23720/oauth2/auth?response_type=code&client_id=photo-cli&redirect...method=S256  -> 302
       set-cookie: ory_hydra_login_csrf_dev_2806068571 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
       Location: http://127.0.0.1:23723/login?login_challenge=yapUMBjpFqLaIlihpvPMd2ah1LGA-UQ5UE30egg38...ISW2-3t0%3D
         login_challenge        yapUMBjpFqLaIlihpvPMd2ah1LGA-UQ5UE30egg386kD...jISW2-3t0=
  GET  http://127.0.0.1:23723/login?login_challenge=yapUMBjpFqLaIlihpvPMd2ah1LGA-UQ5UE30e...ISW2-3t0%3D  -> 200
       cookies sent: ory_hydra_login_csrf_dev_2806068571
  POST http://127.0.0.1:23723/login  -> 303
       form: challenge=…, username=asha, password=…
       cookies sent: ory_hydra_login_csrf_dev_2806068571
       Location: http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&code_challenge=MIf4XfRGHwCZ5yRG...qL662Vt9Efw
         client_id              photo-cli
         code_challenge         MIf4XfRGHwCZ5yRGhoGleLuekZ0_hh6KfqzXT6zwLoU
         code_challenge_method  S256
         login_verifier         UEJ3EbIE7j8P6AwSWfsBwnyZiqqV0SYgKABY4RXZjLUo...I1-CnWJEMs
         redirect_uri           http://127.0.0.1:23724/callback
         response_type          code
         scope                  photos.read
         state                  l1iAk3wugA0qL662Vt9Efw
  GET  http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&code_challenge=MIf4XfRGHwCZ...qL662Vt9Efw  -> 302
       cookies sent: ory_hydra_login_csrf_dev_2806068571
       set-cookie: ory_hydra_session_dev (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
       set-cookie: ory_hydra_consent_csrf_dev_2806068571 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
       Location: http://127.0.0.1:23723/consent?consent_challenge=rJbh3g9JxJXWmtFfzWqi3TFHWLhmjUwheaoh-...KzyZzwNbvJu
         consent_challenge      rJbh3g9JxJXWmtFfzWqi3TFHWLhmjUwheaoh-f26M6fM...zyZzwNbvJu
  GET  http://127.0.0.1:23723/consent?consent_challenge=rJbh3g9JxJXWmtFfzWqi3TFHWLhmjUwhe...KzyZzwNbvJu  -> 200
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
  POST http://127.0.0.1:23723/consent  -> 303
       form: challenge=…, scope=photos.read, action=allow
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
       Location: http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&code_challenge=MIf4XfRGHwCZ5yRG...qL662Vt9Efw
         client_id              photo-cli
         code_challenge         MIf4XfRGHwCZ5yRGhoGleLuekZ0_hh6KfqzXT6zwLoU
         code_challenge_method  S256
         consent_verifier       01344gJvVGzajgk6FByM1u1Q7At3SfnqYh7tSS6gAhfm...MVTYp4Qvdh
         redirect_uri           http://127.0.0.1:23724/callback
         response_type          code
         scope                  photos.read
         state                  l1iAk3wugA0qL662Vt9Efw
  GET  http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&code_challenge=MIf4XfRGHwCZ...qL662Vt9Efw  -> 303
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
       Location: http://127.0.0.1:23724/callback?code=ory_ac_QGi39A9-_kvhCt0ipT16ycS6_S0-qexteorUoZlW4N...qL662Vt9Efw
         code                   ory_ac_QGi39A9-_kvhCt0ipT16ycS6_S0-qexteorUo...y53DrXobjo
         scope                  photos.read
         state                  l1iAk3wugA0qL662Vt9Efw
  GET  http://127.0.0.1:23724/callback?code=ory_ac_QGi39A9-_kvhCt0ipT16ycS6_S0-qexteorUoZ...qL662Vt9Efw  -> net::ERR_CONNECTION_REFUSED

== Steps 6 and 7. The client checks state, then redeems the code on the back channel
state in callback = state sent: OK
POST http://127.0.0.1:23720/oauth2/token
  grant_type=authorization_code&client_id=photo-cli&code=ory_ac_QGi39A9-_kvhC...&redirect_uri=http://127.0.0.1:23724/callback&code_verifier=8x1rQS9Z...
HTTP/1.1 200 OK
Cache-Control: no-store
Content-Type: application/json;charset=UTF-8
Pragma: no-cache
{
  "access_token": "ory_at_eZbOEZWWR1fS3...",
  "expires_in": 3600,
  "scope": "photos.read",
  "token_type": "bearer"
}
introspection (admin port): {"active": true, "sub": "asha", "client_id": "photo-cli", "scope": "photos.read"}

== Step 8. BREAK: redeem the same code a second time
second redemption: invalid_grant: The authorization code has already been used.
the access token from step 6: {"active": false}

== Step 9. BREAK: a fresh flow, redeemed with the wrong verifier (and never retried)
redeem with a different 43-character verifier: invalid_grant: The PKCE code challenge did not match the code verifier.

== Step 10. BREAK: code injection. Mallory logs in as herself and plants her code in Asha's callback
10a. Asha's client (uses PKCE) redeems Mallory's code with Asha's verifier: invalid_grant: The PKCE code challenge did not match the code verifier.
10b. Mallory's flow without PKCE, Asha's client sends its verifier anyway: invalid_grant: Unable to find initial PKCE data tied to this request
10c. a client that does not use PKCE redeems Mallory's code: 200 access_token=ory_at_JZrgRfX... scope=photos.read
    whose token did Asha's client just get? {"active": true, "sub": "mallory", "client_id": "photo-cli", "scope": "photos.read"}

== Step 11. BREAK: a redirect_uri that is not registered (trailing slash)
  (Chrome/148.0.7778.178, fresh profile)
  GET  http://127.0.0.1:23720/oauth2/auth?response_type=code&client_id=photo-cli&redirect...method=S256  -> 302
       Location: http://127.0.0.1:23720/oauth2/fallbacks/error?error=invalid_request&error_description=...irect+urls.
  GET  http://127.0.0.1:23720/oauth2/fallbacks/error?error=invalid_request&error_descript...irect+urls.  -> 500
  page text: The OAuth2 request resulted in an error. | Error: invalid_request | Description: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's

== Step 12. BREAK: code_challenge_method=plain (the verifier itself in the URL)
  (Chrome/148.0.7778.178, fresh profile)
  GET  http://127.0.0.1:23720/oauth2/auth?response_type=code&client_id=photo-cli&redirect...ethod=plain  -> 302
       set-cookie: ory_hydra_login_csrf_dev_2806068571 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
       Location: http://127.0.0.1:23723/login?login_challenge=OVWDZDrYUo12sQfjScf7vqsqG6L3xJ-OsBW6ccvI6...o2s4DpDo%3D
  GET  http://127.0.0.1:23723/login?login_challenge=OVWDZDrYUo12sQfjScf7vqsqG6L3xJ-OsBW6c...o2s4DpDo%3D  -> 200
       cookies sent: ory_hydra_login_csrf_dev_2806068571
  POST http://127.0.0.1:23723/login  -> 303
       form: challenge=…, username=asha, password=…
       cookies sent: ory_hydra_login_csrf_dev_2806068571
       Location: http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&code_challenge=OjUiH1zJzjSbSdAd...CUIJ7rIiBbw
  GET  http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&code_challenge=OjUiH1zJzjSb...CUIJ7rIiBbw  -> 302
       cookies sent: ory_hydra_login_csrf_dev_2806068571
       set-cookie: ory_hydra_session_dev (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
       set-cookie: ory_hydra_consent_csrf_dev_2806068571 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
       Location: http://127.0.0.1:23723/consent?consent_challenge=VcJOYrtqWPR_h2dwVCL0GGf1JTGKEFUAnIdYB...uiA4g%3D%3D
  GET  http://127.0.0.1:23723/consent?consent_challenge=VcJOYrtqWPR_h2dwVCL0GGf1JTGKEFUAn...uiA4g%3D%3D  -> 200
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
  POST http://127.0.0.1:23723/consent  -> 303
       form: challenge=…, scope=photos.read, action=allow
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
       Location: http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&code_challenge=OjUiH1zJzjSbSdAd...CUIJ7rIiBbw
  GET  http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&code_challenge=OjUiH1zJzjSb...CUIJ7rIiBbw  -> 303
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
       Location: http://127.0.0.1:23724/callback?error=invalid_request&error_description=The+request+is...CUIJ7rIiBbw
  GET  http://127.0.0.1:23724/callback?error=invalid_request&error_description=The+reques...CUIJ7rIiBbw  -> net::ERR_CONNECTION_REFUSED
callback: error=invalid_request  error_description=The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must use code_challenge_method=S256, plain is not allowed.

== Step 13. FIX: restart Hydra with oauth2.pkce.enforced: true (pkce-enforced.yml)
  (Chrome/148.0.7778.178, fresh profile)
  GET  http://127.0.0.1:23720/oauth2/auth?response_type=code&client_id=photo-cli&redirect...BfUXjVGsaNw  -> 302
       set-cookie: ory_hydra_login_csrf_dev_2806068571 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
       Location: http://127.0.0.1:23723/login?login_challenge=Qm8EveKx_CIqesB882rkn_Jm3W-WM9Ni9nOQP2ocK...xnr-TNlw%3D
  GET  http://127.0.0.1:23723/login?login_challenge=Qm8EveKx_CIqesB882rkn_Jm3W-WM9Ni9nOQP...xnr-TNlw%3D  -> 200
       cookies sent: ory_hydra_login_csrf_dev_2806068571
  POST http://127.0.0.1:23723/login  -> 303
       form: challenge=…, username=asha, password=…
       cookies sent: ory_hydra_login_csrf_dev_2806068571
       Location: http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&login_verifier=XAv2296xPiILjSur...BfUXjVGsaNw
  GET  http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&login_verifier=XAv2296xPiIL...BfUXjVGsaNw  -> 302
       cookies sent: ory_hydra_login_csrf_dev_2806068571
       set-cookie: ory_hydra_session_dev (Path=/; Max-Age=0; HttpOnly; SameSite=Lax)
       set-cookie: ory_hydra_consent_csrf_dev_2806068571 (Path=/; Max-Age=1800; HttpOnly; SameSite=Lax)
       Location: http://127.0.0.1:23723/consent?consent_challenge=CWCZHVZsBmWu7sR37H7lkZLcRCqe7L6NnexaY...js5qb2V0o37
  GET  http://127.0.0.1:23723/consent?consent_challenge=CWCZHVZsBmWu7sR37H7lkZLcRCqe7L6Nn...js5qb2V0o37  -> 200
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
  POST http://127.0.0.1:23723/consent  -> 303
       form: challenge=…, scope=photos.read, action=allow
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
       Location: http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&consent_verifier=tGTEtIpByeypBc...BfUXjVGsaNw
  GET  http://127.0.0.1:23720/oauth2/auth?client_id=photo-cli&consent_verifier=tGTEtIpBye...BfUXjVGsaNw  -> 303
       cookies sent: ory_hydra_login_csrf_dev_2806068571, ory_hydra_consent_csrf_dev_2806068571
       Location: http://127.0.0.1:23724/callback?error=invalid_request&error_description=The+request+is...BfUXjVGsaNw
  GET  http://127.0.0.1:23724/callback?error=invalid_request&error_description=The+reques...BfUXjVGsaNw  -> net::ERR_CONNECTION_REFUSED
13a. no code_challenge: error=invalid_request  error_description=The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must include a code_challenge when performing the authorize code flow, but it is missing.
13b. with PKCE, correct verifier: 200 access_token=ory_at_QUlGm4j... scope=photos.read

== Login and consent app log (first run, first flow)
[login-consent] GET /login client=Photo CLI requested_scope=[photos.read] skip=false -> show login form
[login-consent] PUT /admin/oauth2/auth/requests/login/accept subject=asha remember=false
[login-consent] GET /consent client=Photo CLI subject=asha requested_scope=[photos.read] requested_audience=[] skip=false
```

A second run (`output.2.txt`) produced the same output line for line except for the random values: the verifier, challenge and `state`, the login and consent challenges and verifiers, the codes and the access tokens. `expires_in` was 3600 in one run and 3599 in the other (Hydra's default one hour, counted down from the moment the token was issued).

## Reading the output

### Steps 2 to 4: before the browser is involved

- Discovery gave the two endpoints the flow needs and advertised `code_challenge_methods_supported: ['plain', 'S256']` and `none` among the token endpoint authentication methods (that is what a public client uses).
- The registration response echoed `token_endpoint_auth_method: none` and `client_secret: null`.
- The `recomputed` line is the check you should do whenever PKCE fails: hash the verifier your client stored and compare it with the challenge in the first URL.

### Step 5: the front channel, hop by hop

Match each line with the sequence diagram:

- **Hop 1** (`/oauth2/auth` → `302`): Hydra validated the client, the exact redirect URI, the scope and `state`, encrypted the whole request into the challenge (Hydra v26.2.0 keeps the pending flow inside the `login_challenge` itself, gzipped JSON sealed with XChaCha20-Poly1305, `Encode` in `flow/encoding.go`, instead of in a database row), and sent the browser to the login app with a `login_challenge`. It also set `ory_hydra_login_csrf_dev_2806068571` (`HttpOnly`, `SameSite=Lax`, 30 minutes). That cookie ties the challenge to this browser, so a challenge copied into another browser fails. The numeric suffix is a MurmurHash3 of the client ID (`CookieSuffix` in Hydra's `client/client.go`), so every client gets its own CSRF cookie, and the suffix is the same in every run because the client ID is.
- **Hops 2 and 3** (`/login`): the login app showed its form, then accepted the login through the admin API and answered `303` back to `/oauth2/auth`. The parameter list shows the point of the detour: **every original parameter came back unchanged** (`client_id`, `code_challenge`, `code_challenge_method`, `redirect_uri`, `response_type`, `scope`, `state`) plus a `login_verifier`.
- **Hop 4**: Hydra set the consent CSRF cookie and *deleted* `ory_hydra_session_dev` (`Max-Age=0`), because the login app accepted with `remember: false`: Hydra keeps no single sign-on session for Asha ([[04 - Scopes, Consent and Grants]]).
- **Hops 5 and 6** repeat the pattern for consent, ending with a `303` back to `/oauth2/auth` with `consent_verifier`.
- **Hop 7**: `303 See Other` to the redirect URI with `code` (Hydra's `ory_ac_` prefix), `scope` and the same `state`.
- **Hop 8**: Chrome tried to load the callback and got `net::ERR_CONNECTION_REFUSED`. In a real client, this is where the client's callback handler runs.

Two cookie details are worth noticing. The cookies have no `Secure` attribute, because dev mode over plain HTTP drops it (outside dev mode Hydra always sets `Secure`, [[03 - Cookies in Depth]]). And the browser sent Hydra's CSRF cookies to the login app on port 23723 too: cookies are scoped to a host, not a port. RFC 6265 says so plainly: "Cookies do not provide isolation by port" ([RFC 6265 §8.5](https://www.rfc-editor.org/rfc/rfc6265#section-8.5)). In production the login app and Hydra live on different hostnames, or both under `auth.example.com`.

### Steps 6 to 8: the back channel, and single use

- The token response was `200` with `Cache-Control: no-store` and `Pragma: no-cache` (RFC 6749 §5.1 requires both), an opaque access token, `expires_in` and `scope`. Introspection on the admin port confirmed `active: true`, `sub: asha`, `client_id: photo-cli`.
- **The replay** failed with `invalid_grant` "The authorization code has already been used", and the access token from the first redemption turned `active: false`. RFC 6749 asks exactly this: "If an authorization code is used more than once, the authorization server MUST deny the request and SHOULD revoke (when possible) all tokens previously issued based on that authorization code" ([RFC 6749 §4.1.2](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2)). A second redemption means the code leaked, and the server cannot tell which redeemer is legitimate, so both lose.

### Step 9: the wrong verifier

`invalid_grant` "The PKCE code challenge did not match the code verifier" (RFC 7636 §4.6). This is what an attacker who intercepted the code, but not the verifier, sees. The script never retries the code, and neither should any client: a code is single-use, and after a failure the only safe move is a new authorization request.

### Step 10: code injection, three ways

Mallory logged in as herself, so her code is for *her* account. The attack is to get Asha's client to redeem it in Asha's session, which connects Asha's session at the client to Mallory's photos (or, for a login, logs Asha in as Mallory).

- **10a.** Asha's client uses PKCE, so it redeemed Mallory's code with *Asha's* verifier, and the code was bound to *Mallory's* challenge: `invalid_grant`, "did not match". RFC 9700 (the OAuth 2.0 Security Best Current Practice) describes exactly this: "When the attacker attempts to inject an authorization code, the check of the code_verifier fails: the client uses its correct verifier, but the code is associated with a code_challenge that does not match this verifier" ([RFC 9700 §4.5.3.1](https://www.rfc-editor.org/rfc/rfc9700#section-4.5.3.1)).
- **10b.** Mallory tried to dodge that by starting her flow *without* PKCE. Asha's client still sent its verifier, and Hydra refused: "Unable to find initial PKCE data tied to this request". That is the PKCE downgrade defence RFC 9700 requires: servers "MUST mitigate PKCE downgrade attacks by ensuring that a token request containing a code_verifier parameter is accepted only if a code_challenge parameter was present in the authorization request" ([RFC 9700 §2.1.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.1)). In Hydra's code (`fosite/handler/pkce/handler.go`, `HandleTokenEndpointRequest`) a request with a verifier but no stored PKCE data is rejected with that hint.
- **10c.** A client that does not use PKCE redeemed Mallory's code and got a working token, and introspection shows whose: `sub: mallory`. Nothing at the server could notice, because the code is valid and the client is the right one. The only remaining defence is the client's own `state` check: Mallory's link carries a `state` that is not the one stored in Asha's session, and a careful client refuses it. RFC 6749 §10.12: "The client MUST implement CSRF protection for its redirection URI."

### Step 11: an unregistered redirect URI never redirects

One trailing slash, and Hydra sent the browser to its own error page, `/oauth2/fallbacks/error`, which answered with HTTP `500` and the text "The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls." No login, no consent, no redirect to the client. That is what RFC 6749 requires: when the redirection URI is missing, invalid or mismatching, the server "SHOULD inform the resource owner of the error and MUST NOT automatically redirect the user-agent to the invalid redirection URI" ([RFC 6749 §4.1.2.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1)). If it did redirect, Mallory could register nothing at all and still collect codes at any URL she liked. Hydra matches redirect URIs as exact strings, with a port exception only for loopback IP addresses ([[03 - Authorization Code Flow with PKCE]]).

### Step 12: `plain` fails, but only at the end

Asha saw the login form and the consent form, allowed, and only then did the client receive `error=invalid_request` with "Clients must use code_challenge_method=S256, plain is not allowed." So Hydra refuses `plain` although its discovery document lists it, and it tells the client after the user has done all the work. With `plain` the challenge *is* the verifier, so anyone who sees the authorization URL has the proof; RFC 7636 §7.2 says "'plain' SHOULD NOT be used". Hard-code `S256` in clients instead of picking from discovery.

### Step 13: the fix

With `oauth2.pkce.enforced: true`:

- **13a.** A flow without `code_challenge` ended at the callback with `error=invalid_request` "Clients must include a code_challenge when performing the authorize code flow, but it is missing." Note *when*: after the login form and the consent form, at the very end of the authorization endpoint's work, just like `plain` in step 12. The user still logs in for nothing, but no code is ever issued, so there is nothing to intercept or inject.
- **13b.** A normal flow with PKCE worked.

Before the fix (step 10c), the same public client got a code without PKCE and redeemed it with nothing but its public `client_id`. RFC 9700 §2.1.1 says "Public clients MUST use PKCE"; Hydra v26.2.0 leaves enforcing that to your configuration. [[03 - Authorization Code Flow with PKCE]] shows a second, more serious reason to enable enforcement on every Hydra deployment.

> [!danger] Production-critical
> Set `oauth2.pkce.enforced: true` in Hydra's configuration (or at least `oauth2.pkce.enforced_for_public_clients: true`). Without it, a public client that forgets PKCE gets codes that anyone who sees them can redeem, and PKCE protects only the clients that remember to use it.

### The login and consent app's log

The last lines show the other side of step 5: `GET /login` found no existing session (`skip=false`) and showed the form; the login was accepted for `asha` without "remember me"; consent asked for `photos.read`. [[03 - The Login and Consent Challenge Flow]] explains the `skip` logic.

## Expected browser behaviour

With DevTools open and **Preserve log** ticked, step 5 in a real Chrome window looks like this:

- **Network panel.** Eight document requests, matching hop for hop the step 5 lines of the captured output: `auth` (302), `login?login_challenge=…` (200), `login` (POST, 303), `auth?…login_verifier=…` (302), `consent?consent_challenge=…` (200), `consent` (POST, 303), `auth?…consent_verifier=…` (303), and `callback?code=…` shown in red with "(failed) net::ERR_CONNECTION_REFUSED". Click the first `auth` request and open **Payload** to see the query parameters, and **Headers** to see the `Location` and `Set-Cookie` response headers.
- **The page.** "This site can't be reached. **127.0.0.1** refused to connect. ERR_CONNECTION_REFUSED" (captured with headless Chrome 148 on the same URL). The address bar keeps the full callback URL with `code`, `scope` and `state`.
- **Application panel, Cookies, `http://127.0.0.1:23720`.** `ory_hydra_login_csrf_dev_…` and `ory_hydra_consent_csrf_dev_…`, both `HttpOnly`, `SameSite` `Lax`, with an expiry 30 minutes ahead, and no `ory_hydra_session_dev`. The same two cookies also appear under `http://127.0.0.1:23723`, because cookies ignore ports.
- **Step 11 (unregistered redirect URI).** No login page at all: one `302` to `/oauth2/fallbacks/error` and a plain page that reads "The OAuth2 request resulted in an error. Error: invalid_request Description: … The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls." The Network panel shows that page's status as `500`.
- **Step 12 (`plain`) and step 13 without PKCE.** The full login and consent, then the failed callback request, whose URL carries `error=invalid_request&error_description=…` instead of `code`.

[[03 - Tracing OAuth and OIDC Redirect Chains]] shows how to save the whole chain as a HAR file (the Network panel's export format) and read it offline.

## How to verify success

- [ ] By hand, you redeemed a code you copied from the address bar, and introspection showed `active: true`, `sub: asha`.
- [ ] Your recomputed challenge (step 4's `openssl` line) equals the `code_challenge` in the first URL of the Network panel.
- [ ] Replaying the code gave `invalid_grant` and turned the first access token inactive.
- [ ] Mallory's code was refused with Asha's verifier (10a), and a no-PKCE redemption gave a token for `sub: mallory` (10c).
- [ ] After `./lab.sh up-enforced`, a flow without `code_challenge` ends at the callback with `error=invalid_request`.
- [ ] `./run.sh` output matches the captured output apart from random values.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Browser stops on Hydra's error page "redirect_uri does not match" | The `redirect_uri` differs from `client.json` by a character (slash, port, `localhost` instead of `127.0.0.1`) or is not URL-encoded | Copy it from `client.json` and encode it (`http%3A%2F%2F127.0.0.1%3A23724%2Fcallback`) |
| Callback has `error=invalid_state` | `state` missing or shorter than 8 characters (Hydra's minimum) | Use the `openssl rand 16` value from step 4 |
| `invalid_grant` "did not match the code verifier" on your own code | The verifier was regenerated after building the URL (you reran step 4), or the challenge kept a `=` | Rebuild the URL after step 4; strip padding with `tr -d '='` |
| `invalid_grant` "already been used" on the first try | The callback URL was opened twice, or you redeemed in two terminals | Start a new flow |
| `invalid_grant` "Unable to find initial PKCE data" | You sent a verifier for a flow started without `code_challenge`, or an earlier failed attempt already consumed the code's PKCE data | Start a new flow with PKCE; never retry a code |
| `invalid_client` at the token endpoint | Registered with the wrong `token_endpoint_auth_method`, or `client_id` missing from the body | Re-register with `client.json`; a public client sends `client_id` in the form body |
| The login page answers `502 Bad Gateway` with a one-line body such as `401 Unauthorized` or `404 Not Found` | The login app could not fetch the login request from Hydra's admin API: the `login_challenge` expired (`ttl.login_consent_request`, 30 minutes by default) or was mangled while copying | Restart from the authorization URL |
| Callback has `error=request_forbidden` "No CSRF value available in the session cookie" | The browser that came back to `/oauth2/auth` with `login_verifier` lacks Hydra's login CSRF cookie (you finished the login in another profile, or cookies are blocked) | Restart from the authorization URL and finish the flow in the same browser profile |
| `./lab.sh up` (or `up-enforced`) reports success but the old behaviour stays, for example step 13 still issues codes without PKCE | A Hydra or login app started some other way (not listed in `tmp.pids`) still holds the ports; the new processes cannot bind (`loginconsent.log` shows `bind: address already in use`) and the old ones keep answering | Stop the old processes (`pkill -f 'hydra serve'` if nothing else of yours runs Hydra), then `./lab.sh up` again |

## Cleanup

`run.sh` stops both servers and deletes its Chrome profiles on exit. After the by-hand part:

```bash
./lab.sh down; rm -rf bin hydra.log loginconsent.log
```

Close the throwaway browser windows and delete their profile directories.

## Extension exercises

1. **A real callback.** Write a 60-line Go program that listens on `127.0.0.1:23724`, makes the verifier and `state`, opens the browser, checks `state` in `/callback`, redeems the code once and prints the token. That is a loopback-redirect CLI login ([[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]); note that Hydra accepts any port for a loopback IP redirect, so the program may pick a free port at run time.
2. **A confidential client.** Register a second client with a secret and `client_secret_basic`, redo the flow, and redeem with `curl -u client:secret`. Then try steps 10a and 10c with it: which attacks does the secret stop, and which only PKCE stops?
3. **Code lifetime.** Restart Hydra with `ttl.auth_code: 30s` (add it to a third YAML file), wait 40 seconds before redeeming, and read the error. Compare with RFC 6749 §4.1.2's recommendation of at most 10 minutes.
4. **Refresh tokens.** Add `offline_access` to the client's `scope` and `refresh_token` to its `grant_types`, request `scope=photos.read offline_access`, and use the refresh token ([[05 - Refresh Tokens and Rotation]]).
5. **Firefox.** Repeat step 5 in Firefox's Network monitor and compare how it shows the failed callback and the cookies.
6. **HAR.** Export the step 5 chain from DevTools as a HAR file and find the `code`, the `state` and the CSRF cookie names in it with `jq`. Then decide what you would have to remove before attaching that file to a bug report ([[03 - Tracing OAuth and OIDC Redirect Chains]]).

## Key takeaways

- The authorization code flow sends only a short-lived, single-use code through the browser; the tokens come back on a direct request that carries the PKCE verifier.
- You can do the whole flow with a browser, `openssl` and curl, and doing it once by hand makes every later library bug easier to see.
- Every original parameter survives the login and consent detour unchanged; the Network panel with "Preserve log" shows it hop by hop.
- A replayed code is refused and its tokens revoked; a wrong verifier is refused; an unregistered redirect URI never redirects; `plain` is refused after the user has done all the work.
- PKCE on the client stops authorization code injection (10a), and the server's downgrade check stops the variant without PKCE (10b). A client without PKCE and without a `state` check holds Mallory's token (10c).
- "Supports PKCE" is not "enforces PKCE": set `oauth2.pkce.enforced: true` in Hydra.
- Never retry a code after a failure. Start a new authorization request.

## Common misconceptions

- **"The browser error page at the end means the login failed."** It means the client's callback is not running. The authorization server did its job, and the code is in the address bar.
- **"Public clients cannot be secured because they have no secret."** PKCE is the per-request secret; it is generated fresh for every flow and never leaves the client.
- **"The code is safe because it expires in minutes."** Step 10c needed seconds.
- **"PKCE replaces `state`."** Only when the server enforces PKCE for every client. A client should send and check both.
- **"Discovery lists `plain`, so `plain` works."** Not with Hydra, and you only find out after the user has consented.
- **"If the redirect URI is wrong, the user gets sent back to the app with an error."** They must not be: the server cannot trust that URL, so it shows its own error page (step 11).

## Self-check questions

1. Which values in the step 5 URL are secret, and which value from step 4 must never appear in any URL?
2. Why did the browser end on "This site can't be reached", and where was the authorization response?
3. After the replay in step 8, why did Hydra also revoke the access token from the first redemption?
4. In step 10a, Mallory's code was valid and Asha's client was the right client. What exactly failed?
5. What did step 10b test, and which RFC 9700 rule does Hydra's answer satisfy?
6. In step 13a, at which point in the flow did the enforced configuration refuse the request, and why is that still safe?

> [!success]- Answers
> 1. None of them is secret: `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge` and the method can all be seen by anyone. The verifier must never appear in a URL; it travels only in the token request body.
> 2. The redirect URI pointed at `127.0.0.1:23724`, where nothing listens, so Chrome could not load it. The authorization response (`code`, `scope`, `state`) was in that callback URL, still visible in the address bar.
> 3. A second redemption means the code leaked and two parties hold it; the server cannot tell which is legitimate. RFC 6749 §4.1.2 says the server MUST deny the request and SHOULD revoke the tokens already issued from that code.
> 4. The PKCE check: Mallory's code was bound to the challenge from *her* authorization request, and Asha's client sent *Asha's* verifier, whose SHA-256 does not match that challenge.
> 5. Whether a client's verifier is accepted for a code that was issued without any challenge (a PKCE downgrade). Hydra refused, which satisfies RFC 9700 §2.1.1: a token request with a `code_verifier` is accepted only if a `code_challenge` was present in the authorization request.
> 6. At the end of the authorization endpoint's processing, after login and consent, when the code would have been issued; the browser was sent to the callback with `error=invalid_request`. No code was ever issued, so there was nothing to intercept or inject.

## Exercises

1. From the captured step 5 output, write down every value that would let Mallory do something if she saw it, and what she could do with it.
2. Run step 5 twice in the same browser profile without restarting Hydra. Which cookies does the second run send on its first request, and does Asha see the login form again? Then change the login app call to `remember: true` (the checkbox) and repeat.
3. Repeat step 10 with the roles swapped: Asha's code is planted into a flow Mallory started. What does Mallory need to redeem it, and which step of this lab shows she cannot get it?
4. Write the three checks a client's callback handler must do before calling the token endpoint, and the two things it must never do after a token error.

## What changed in your mental model?

Before: OAuth login is a redirect to a provider and back, handled by a library. After: it is a sequence of individually inspectable messages, split between a front channel that must leak nothing usable and a back channel that carries the proof. The code is only half a credential; PKCE's verifier is the other half, generated per flow and kept by the client. And the authorization server's defaults matter as much as the client's code: the same server that refused `plain` and an unregistered redirect issued a code to a public client with no PKCE at all until you changed one setting.

## Can you explain this to a teammate?

A teammate is debugging "OAuth login sometimes fails with `invalid_grant`" and suggests retrying the token request automatically. Using steps 8 and 9 of the output, explain in two minutes what `invalid_grant` can mean, why a retry can make things worse, and what the client should do instead.

## Red-team this design

> A desktop app registers as a public client with Hydra (default configuration) and redirect URI `http://127.0.0.1/callback`, accepting any port. It uses PKCE, but builds the verifier from the current time in milliseconds so that the app's two processes can compute the same value. It sends `state=1`. It reads the callback by polling the browser's history. When the token endpoint returns an error, it waits a second and retries the same code twice. It chooses the PKCE method from discovery.

What can go wrong?

> [!success]- Discussion
> - **Time-based verifier:** the verifier must be "high-entropy cryptographic random" (RFC 7636 §4.1). A millisecond timestamp has a few hundred guessable values around the time of the request, so anyone who intercepts the code can brute-force the verifier offline against the challenge in the URL.
> - **`state=1`:** Hydra rejects `state` shorter than 8 characters (`invalid_state`), so the login never works; and a constant `state` would give no CSRF protection anyway. Generate it randomly per flow and check it.
> - **Reading browser history:** codes end up in history files that other local software can read; and the app relies on history instead of its own loopback listener. Listen on `127.0.0.1` with an ephemeral port and handle `/callback` directly.
> - **Retrying the same code:** a code is single-use. A retry after a lost success revokes the first tokens (step 8); a retry after a PKCE failure is the pattern [[03 - Authorization Code Flow with PKCE]] warns about in Hydra's default configuration. Start a new flow instead.
> - **Method from discovery:** Hydra lists `plain` and rejects it after consent (step 12). Hard-code `S256`.
> - **Default configuration:** nothing stops a variant of the app (or a malicious app using the same `client_id`) from skipping PKCE (step 10c). Set `oauth2.pkce.enforced: true`.

## Common interview and system-design question

*"You are handed a browser, curl and openssl. Show me the authorization code flow with PKCE, and tell me where each attack is stopped."* A strong answer generates a 43-character verifier and its S256 challenge, builds the authorization URL with `response_type`, `client_id`, exact `redirect_uri`, `scope`, random `state` and the challenge, follows the redirects through login and consent while pointing out that all parameters survive the detour, checks `state` on the callback, and redeems the code with the verifier on the back channel, noting `Cache-Control: no-store`. It then places each defence: exact redirect matching and no redirect on mismatch (code theft via open redirect URIs), single-use codes with revocation on reuse (replay), PKCE (interception and injection), the downgrade check (stripping PKCE), `S256` only (verifier leaking from the URL), `state` (CSRF on the callback), and server-side enforcement so that clients cannot opt out. Strong candidates add that a client must never retry a code, and that "the server supports PKCE" must be checked as "the server enforces PKCE".

## What to build next

Do extension exercise 1, then [[Lab 05 - OIDC Login Against a Local IdP]], which adds OpenID Connect on top of this flow: an ID token, `nonce`, the UserInfo endpoint and logout, with a real relying-party app instead of your terminal. [[Lab 08 - Hydra Authorization Code with PKCE]] returns to this flow from Hydra's side: configuration, the login and consent app, and token settings.

**Next:** [[Lab 05 - OIDC Login Against a Local IdP]]
