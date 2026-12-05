#iam-ory #protocols #hydra

# Authorization code flow with PKCE

> [!abstract] What you will learn
> - Why the authorization code flow splits into a front channel (browser redirects) and a back channel (a direct server-to-server request), and what each channel can and cannot be trusted with.
> - Every request, redirect, parameter and response of the flow, in a fully annotated sequence diagram and in a captured run against Ory Hydra v26.2.0.
> - What Proof Key for Code Exchange (PKCE, RFC 7636) is, the code interception and code injection attacks it stops, and why `S256` and never `plain`.
> - What `state` still does when PKCE is in place, and why Hydra insists on it.
> - What happens when a code is replayed, intercepted, or redeemed without its verifier, including a Hydra v26.2.0 behaviour in its default configuration that lets an intercepted public-client code be redeemed without the verifier, and the one configuration line that closes it.
> - How Hydra's login and consent challenges fit into the standard flow.

## The problem

PrintShop needs an access token for Asha's photos ([[01 - The Problem OAuth Solves]]). Asha must sign in at the authorization server, not at PrintShop, so her browser has to travel from PrintShop to `auth.example.com` and back. The browser is the only thing connecting the two, and the browser is a hostile place to carry a credential: URLs end up in history, logs, `Referer` headers and screenshots, and on phones another app may register for the same redirect URL.

So the flow must solve two problems at once:

1. Get the user's approval to the client through the browser, without exposing anything an attacker could use on its own.
2. Make sure the thing that comes back is used only by the client that started the flow, in the browser session that started it.

The authorization code flow solves the first by sending only a short-lived, one-time **code** through the browser and exchanging it for tokens on a direct connection. PKCE solves the second by binding that code to a secret only the original client instance knows.

## Two channels

| Channel | Path | Who can see and change the messages | Carries |
|---|---|---|---|
| **Front channel** | Client → browser → authorization server → browser → client, as HTTP redirects | The user, browser extensions, anything that reads URLs (history, proxies, `Referer`), and on mobile, other apps that claim the same redirect | The authorization request (public parameters) and the authorization response (`code`, `state`) |
| **Back channel** | Client → authorization server, a direct HTTPS request from the client's own process | Only the two endpoints (TLS) | The code, the PKCE verifier, client authentication; and in the response, the tokens |

Everything in the front channel must be useless on its own. A code alone is useless if redeeming it needs client authentication (confidential clients) or the PKCE verifier (every client).

## The flow, message by message

The diagram shows PrintShop's web backend (a confidential client) with Hydra as the authorization server. Hydra's login and consent apps are drawn separately because Hydra delegates both; with other authorization servers, those steps happen inside the server, but every message between the browser, the client and `/oauth2/auth` or `/oauth2/token` is the same.

```mermaid
sequenceDiagram
    autonumber
    participant B as Asha's browser
    participant C as PrintShop backend (client)
    participant AS as Hydra /oauth2/auth and /oauth2/token
    participant L as Login and consent app
    participant RS as Photo API
    B->>C: GET /print (Asha clicks "Import from Photos")
    Note over C: create state, code_verifier (random)<br/>code_challenge = BASE64URL(SHA256(verifier))<br/>store state and verifier in Asha's session
    C-->>B: 302 Location: AS /oauth2/auth?response_type=code&client_id&redirect_uri&scope&state&code_challenge&code_challenge_method=S256
    B->>AS: GET /oauth2/auth?... (front channel)
    Note over AS: check client_id, exact redirect_uri, allowed scope, state length
    AS-->>B: 302 Location: login app ?login_challenge=... (Set-Cookie login CSRF)
    B->>L: GET /login?login_challenge=...
    L-->>B: 200 login form
    B->>L: POST /login (username, password)
    Note over L,AS: PUT /admin/oauth2/auth/requests/login/accept {subject: asha}
    L-->>B: 303 Location: AS /oauth2/auth?...&login_verifier=...
    B->>AS: GET /oauth2/auth?...&login_verifier=...
    AS-->>B: 302 Location: consent app ?consent_challenge=...
    B->>L: GET /consent?consent_challenge=...
    L-->>B: 200 "PrintShop wants photos.read"
    B->>L: POST /consent (allow photos.read)
    Note over L,AS: PUT /admin/oauth2/auth/requests/consent/accept {grant_scope}
    L-->>B: 303 Location: AS /oauth2/auth?...&consent_verifier=...
    B->>AS: GET /oauth2/auth?...&consent_verifier=...
    Note over AS: store code bound to client, redirect_uri, scope, code_challenge
    AS-->>B: 303 Location: https://app.example.com/callback?code=...&scope=...&state=...
    B->>C: GET /callback?code=...&state=...
    Note over C: state must equal the value in Asha's session
    C->>AS: POST /oauth2/token (back channel)<br/>Basic client auth, grant_type=authorization_code, code, redirect_uri, code_verifier
    Note over AS: authenticate client, code unused and unexpired,<br/>same client and redirect_uri,<br/>SHA256(code_verifier) == code_challenge
    AS-->>C: 200 {access_token, token_type, expires_in, scope} Cache-Control: no-store
    C->>RS: GET /photos Authorization: Bearer access_token
    RS-->>C: 200 photos
    C-->>B: 200 "Choose photos to print"
```

### Step 3: the authorization request

RFC 6749 §4.1.1 and RFC 7636 §4.3 define the parameters. They travel in the query string of a `GET` to the authorization endpoint:

| Parameter | Required? | Value in the demo | Purpose |
|---|---|---|---|
| `response_type` | Required | `code` | Selects the authorization code flow |
| `client_id` | Required | `printshop` | Which registered client is asking; not a secret ([[02 - Roles, Clients and Client Authentication]]) |
| `redirect_uri` | Optional in RFC 6749 if exactly one is registered; always send it | `http://127.0.0.1:20224/callback` (stands in for `https://app.example.com/callback`) | Where to send the response; must match a registered value exactly |
| `scope` | Optional | `photos.read` | What access is requested ([[04 - Scopes, Consent and Grants]]) |
| `state` | "RECOMMENDED" in RFC 6749; required by Hydra | Random, 16 bytes | Ties the response to this browser session (CSRF protection, below) |
| `code_challenge` | Required by RFC 9700 for public clients | `BASE64URL(SHA256(code_verifier))` | The PKCE binding |
| `code_challenge_method` | Optional; defaults to `plain` in RFC 7636 | `S256` | How the challenge was derived; always `S256` |

Nothing here is secret. Mallory could construct the same URL, and that is fine: the URL only *starts* a flow in whoever's browser opens it.

### Steps 4 to 19: authentication and consent

RFC 6749 leaves this part to the authorization server: it "MUST first verify the identity of the resource owner. The way in which the authorization server authenticates the resource owner … is beyond the scope of this specification" ([RFC 6749 §3.1](https://www.rfc-editor.org/rfc/rfc6749#section-3.1)). In Hydra, the authorization endpoint hands the browser to your login app with a `login_challenge`, the login app reports the result through the admin API, and Hydra sends the browser back to `/oauth2/auth` with a `login_verifier`. The same round trip happens for consent ([[03 - The Login and Consent Challenge Flow]]). The original parameters, including `state` and `code_challenge`, ride along unchanged; the demo output below shows them on every hop.

### Step 20: the authorization response

The authorization server redirects to the client's `redirect_uri` with:

| Parameter | Meaning |
|---|---|
| `code` | The authorization code. RFC 6749 §4.1.2: it "MUST expire shortly after it is issued … A maximum authorization code lifetime of 10 minutes is RECOMMENDED. The client MUST NOT use the authorization code more than once." |
| `state` | Exactly the value from the request |
| `scope` | Hydra adds the granted scope; RFC 6749 only requires it in the token response when it differs |

On failure, the same redirect carries `error` and `error_description` instead (RFC 6749 §4.1.2.1), as long as the `client_id` and `redirect_uri` were valid. If they were not, the server must not redirect at all, because it cannot know the redirect is safe: Hydra then sends the browser to its own error page (`/oauth2/fallbacks/error`) instead.

### Steps 22 to 24: the token request and response

The client posts to the token endpoint over the back channel (RFC 6749 §4.1.3). Illustrative request, with the code and verifier values taken from the captured run below:

```http
POST /oauth2/token HTTP/1.1
Host: auth.example.com
Authorization: Basic cHJpbnRzaG9wOnByaW50c2hvcC1kZW1vLXNlY3JldA==
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&code=ory_ac_uK5OXVGM...&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&code_verifier=dstCuDcmZJ_GkXUumAFxyA0csjiMlUcqWsEguYObDDE
```

The authorization server must check, at minimum:

1. **Client authentication** for confidential clients ([[02 - Roles, Clients and Client Authentication]]).
2. **The code**: issued by this server, unexpired, never used before, issued to *this* client. RFC 6749 §4.1.2: "If an authorization code is used more than once, the authorization server MUST deny the request and SHOULD revoke (when possible) all tokens previously issued based on that authorization code."
3. **`redirect_uri`** identical to the one in the authorization request (RFC 6749 §4.1.3: "their values MUST be identical").
4. **PKCE**: `BASE64URL(SHA256(code_verifier))` equals the stored `code_challenge`. RFC 7636 §4.6: if not, return `invalid_grant`.

The response is JSON with `Cache-Control: no-store` (RFC 6749 §5.1) so no cache keeps the tokens.

## Why PKCE exists

### Code interception

PKCE was designed for native apps. RFC 7636's abstract: "OAuth 2.0 public clients utilizing the Authorization Code Grant are susceptible to the authorization code interception attack." On a phone, the redirect URI is often a custom scheme such as `com.example.printshop:/callback`, and a malicious app can register the same scheme. The operating system may hand the redirect, code included, to Mallory's app. A public client has no client secret, so without PKCE Mallory's app can redeem the code itself.

With PKCE, the client creates a fresh random **code verifier** for every authorization request: "high-entropy cryptographic random STRING using the unreserved characters … with a minimum length of 43 characters and a maximum length of 128 characters", and RFC 7636 recommends 32 random bytes, base64url-encoded, giving 43 characters ([RFC 7636 §4.1](https://www.rfc-editor.org/rfc/rfc7636#section-4.1)). It sends only the **challenge**, `BASE64URL(SHA256(verifier))`, in the front channel, and the verifier only in the back channel. Mallory sees the code and the challenge, but SHA-256 cannot be reversed, so she cannot produce the verifier.

### Code injection, and why confidential clients need PKCE too

The other direction is **code injection**: Mallory obtains a code for *her own* account (or steals one for Asha's) and gets Asha's browser, or the client, to redeem it in Asha's session. A client secret does not help, because the legitimate client is the one redeeming the code. RFC 9700 §4.5.3.1 explains how PKCE stops it: "When the attacker attempts to inject an authorization code, the check of the code_verifier fails: the client uses its correct verifier, but the code is associated with a code_challenge that does not match this verifier." That is why the OAuth Security Best Current Practice says, for every client type ([RFC 9700 §2.1.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.1)):

- "Public clients MUST use PKCE [RFC7636] to this end".
- "For confidential clients, the use of PKCE [RFC7636] is RECOMMENDED, as it provides strong protection against misuse and injection of authorization codes".
- "Note: Although PKCE was designed as a mechanism to protect native apps, this advice applies to all kinds of OAuth clients, including web applications."

### `S256`, never `plain`

RFC 7636 allows `plain`, where the challenge *is* the verifier. Then anyone who reads the authorization request (a log, a proxy, a malicious app that sees the outgoing URL) has the verifier. RFC 7636 §7.2: "'plain' SHOULD NOT be used and exists only for compatibility with deployed implementations where the request path is already protected." RFC 9700 §2.1.1: clients "SHOULD use PKCE code challenge methods that do not expose the PKCE verifier in the authorization request … Currently, S256 is the only such method."

### PKCE downgrade

If an authorization server enforces PKCE only when a `code_challenge` is present, an attacker can strip it from the request. RFC 9700 §4.8 describes this downgrade and requires that "Authorization servers MUST mitigate PKCE downgrade attacks by ensuring that a token request containing a code_verifier parameter is accepted only if a code_challenge parameter was present in the authorization request" (§2.1.1). The same section says: "If a client sends a valid PKCE code_challenge parameter in the authorization request, the authorization server MUST enforce the correct usage of code_verifier at the token endpoint." Keep that sentence in mind for section 5 of the demo.

### And `state`?

`state` is the client's CSRF protection for its callback: without it, Mallory can send Asha's browser to `/callback?code=<Mallory's code>` and Asha's session ends up connected to Mallory's photo account ([[06 - CSRF]] covers the general attack; RFC 6749 §10.12: "The client MUST implement CSRF protection for its redirection URI"). RFC 9700 §4.7.1 says PKCE provides the same protection, *provided* the client has confirmed the server supports PKCE. In practice, use both: `state` costs nothing and protects you against servers or configurations where PKCE is not enforced, which is exactly what the demo finds. [[05 - state, nonce and PKCE - Who Protects Against What]] compares all three mechanisms in detail.

## Seeing it: the whole flow against Hydra

The demo runs Hydra v26.2.0 with the book's shared login-and-consent app (`demos/03-protocols/02-00-login-consent/`, about 150 lines of Go using the Ory Hydra SDK) and plays Asha's browser with curl and a cookie jar. Two clients are registered: `printshop`, a confidential web client with a secret, and `printshop-cli`, a public client (`token_endpoint_auth_method: none`). Both use the same redirect URI, `http://127.0.0.1:20224/callback`, which nothing listens on: the script reads the code from the final `Location` header, as PrintShop's callback handler would.

The login-and-consent app is a minimal Hydra login and consent provider: `GET /login` fetches the login request from Hydra's admin API and shows a form (or accepts at once if Hydra says `skip`); `POST /login` checks the password and calls `PUT /admin/oauth2/auth/requests/login/accept`; consent works the same way, granting the scopes ticked in the form. `flow.sh` in the same folder provides `browse`, which follows redirects like a browser, fills in the login and consent forms, prints every hop when `VERBOSE` is set, and stops when it reaches the client's redirect URI.

`run.sh` (in `demos/03-protocols/02-03-auth-code-pkce/`, with `hydra.yml` and `pkce-enforced.yml`):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
[ -x "$HYDRA" ] || { echo "Hydra not found at $HYDRA: run ../../build-ory.sh or set ORY_BIN"; exit 1; }
PUB=http://127.0.0.1:20221 ADM=http://127.0.0.1:20222 LC=http://127.0.0.1:20223
CB=http://127.0.0.1:20224/callback JAR=$PWD/browser.jar
source ../02-00-login-consent/flow.sh
(cd ../02-00-login-consent && go build -o "$OLDPWD/bin/loginconsent" .) || exit 1

start() {
  $HYDRA serve all --dev --sqa-opt-out "$@" >> hydra.log 2>&1 & HPID=$!
  for _ in $(seq 50); do curl -sf $PUB/health/ready > /dev/null && break; sleep 0.2; done
  ./bin/loginconsent -listen 127.0.0.1:20223 -admin $ADM >> loginconsent.log 2>&1 & LPID=$!
  until curl -s -o /dev/null $LC/healthz; do sleep 0.2; done
  curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_id":"printshop","client_name":"PrintShop","client_secret":"printshop-demo-secret","grant_types":["authorization_code"],"response_types":["code"],"scope":"photos.read","redirect_uris":["'$CB'"]}' > /dev/null
  curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_id":"printshop-cli","client_name":"PrintShop CLI","token_endpoint_auth_method":"none","grant_types":["authorization_code"],"response_types":["code"],"scope":"photos.read","redirect_uris":["'$CB'"]}' > /dev/null
}
stop() { kill $LPID $HPID; wait $LPID $HPID 2>/dev/null; rm -f "$JAR" "$JAR.body"; }
authurl() { # client_id challenge(optional) method(optional)
  local u="$PUB/oauth2/auth?response_type=code&client_id=$1&redirect_uri=$(printf %s "$CB" | jq -sRr @uri)&scope=photos.read&state=$STATE"
  [ -n "${2:-}" ] && u+="&code_challenge=$2&code_challenge_method=${3:-S256}"
  printf '%s' "$u"
}
redeem() { # client_id code verifier(optional) [extra curl args]
  local id=$1 code=$2 ver=${3:-}; shift 3
  curl -s -d grant_type=authorization_code --data-urlencode "code=$code" --data-urlencode "redirect_uri=$CB" \
    ${ver:+--data-urlencode code_verifier=$ver} "$@" $PUB/oauth2/token
}
verdict() { json '"200 OK: access_token " + d["access_token"][:16] + "... scope=" + d["scope"] if "access_token" in d else d["error"] + ": " + d["error_description"].split(". ",1)[-1]'; }

echo "Hydra $($HYDRA version | sed -n 's/^Version: *//p'), $(go version | cut -d' ' -f3), curl $(curl --version | head -1 | cut -d' ' -f2)"
rm -f hydra.log loginconsent.log
start -c hydra.yml

echo; echo "== 1. PrintShop (confidential web client) prepares the authorization request"
STATE=$(python3 -c 'import secrets;print(secrets.token_urlsafe(16))')
read VERIFIER CHALLENGE < <(pkce_pair)
echo "state          = $STATE   (stored in PrintShop's session for this browser)"
echo "code_verifier  = $VERIFIER   (stored in the session, never sent to the browser)"
echo "code_challenge = $CHALLENGE   (BASE64URL(SHA256(code_verifier)))"

echo; echo "== 2. Asha's browser follows the redirects"
FINAL=$(VERBOSE=2 browse "$(authurl printshop "$CHALLENGE")")
echo "Browser lands on: $(short "$FINAL")"
echo "Cookies the browser now holds for 127.0.0.1: $(grep -v '^# ' "$JAR" | awk 'NF>=7{print $6}' | sort | tr '\n' ' ')"

echo; echo "== 3. PrintShop's callback checks state, then redeems the code (back channel)"
CODE=$(param "$FINAL" code)
[ "$(param "$FINAL" state)" = "$STATE" ] && echo "state matches the session: OK"
echo "POST /oauth2/token  Authorization: Basic base64(printshop:printshop-demo-secret)"
echo "     grant_type=authorization_code&code=${CODE:0:16}...&redirect_uri=$CB&code_verifier=${VERIFIER:0:10}..."
RESP=$(curl -s -D headers.txt -u printshop:printshop-demo-secret -d grant_type=authorization_code --data-urlencode "code=$CODE" \
  --data-urlencode "redirect_uri=$CB" --data-urlencode "code_verifier=$VERIFIER" $PUB/oauth2/token)
grep -iE '^(HTTP|cache-control|pragma|content-type)' headers.txt | tr -d '\r'; rm -f headers.txt
echo "$RESP" | json 'json.dumps({k:(v[:24]+"..." if k.endswith("token") else v) for k,v in d.items()}, indent=2)'
AT=$(echo "$RESP" | json 'd["access_token"]')
echo "introspection of the access token: $(curl -s -d token=$AT $ADM/admin/oauth2/introspect | json 'json.dumps({k:d[k] for k in ("active","sub","client_id","scope")})')"

echo; echo "== 4. The same code is redeemed a second time"
echo "second redemption: $(redeem printshop "$CODE" "$VERIFIER" -u printshop:printshop-demo-secret | verdict)"
echo "access token from step 3 is now: active=$(curl -s -d token=$AT $ADM/admin/oauth2/introspect | json 'd["active"]')"

echo; echo "== 5. Interception against a public client (PrintShop CLI, no client secret)"
STATE=$(python3 -c 'import secrets;print(secrets.token_urlsafe(16))'); read VERIFIER CHALLENGE < <(pkce_pair); rm -f "$JAR"
CODE=$(param "$(browse "$(authurl printshop-cli "$CHALLENGE")")" code)
echo "Mallory copies the code ${CODE:0:16}... from the redirect, but not the verifier"
echo "5a. Mallory, no code_verifier:           $(redeem printshop-cli "$CODE" "" -d client_id=printshop-cli | verdict)"
echo "5b. Mallory, no code_verifier, again:    $(redeem printshop-cli "$CODE" "" -d client_id=printshop-cli | verdict)"
echo "5c. The real CLI, correct code_verifier: $(redeem printshop-cli "$CODE" "$VERIFIER" -d client_id=printshop-cli | verdict)"

echo; echo "== 6. code_challenge_method=plain"
STATE=$(python3 -c 'import secrets;print(secrets.token_urlsafe(16))'); rm -f "$JAR"
FINAL=$(VERBOSE=1 browse "$(authurl printshop-cli "$VERIFIER" plain)" 2>&1 | grep -c 'form$')
echo "pages Asha saw before the error: $FINAL (login form and consent form)"
FINAL=$(browse "$(authurl printshop-cli "$VERIFIER" plain)")
echo "redirect: error=$(param "$FINAL" error) error_description=...$(param "$FINAL" error_description | sed 's/.*malformed\. //')"

echo; echo "== 7. Public client without PKCE (default configuration)"
STATE=$(python3 -c 'import secrets;print(secrets.token_urlsafe(16))'); rm -f "$JAR"
CODE=$(param "$(browse "$(authurl printshop-cli)")" code)
echo "redeem without code_verifier: $(redeem printshop-cli "$CODE" "" -d client_id=printshop-cli | verdict)"
echo "state=abc (3 characters): $(param "$(curl -s -o /dev/null -w '%{redirect_url}' "$(STATE=abc authurl printshop)")" error)"
stop

echo; echo "== 8. Restart with oauth2.pkce.enforced_for_public_clients: true"
start -c hydra.yml -c pkce-enforced.yml
STATE=$(python3 -c 'import secrets;print(secrets.token_urlsafe(16))'); rm -f "$JAR"
FINAL=$(browse "$(authurl printshop-cli)")
echo "8a. public client without PKCE: error=$(param "$FINAL" error) ...$(param "$FINAL" error_description | sed 's/.*malformed\. //')"
read VERIFIER CHALLENGE < <(pkce_pair); rm -f "$JAR"
CODE=$(param "$(browse "$(authurl printshop-cli "$CHALLENGE")")" code)
echo "8b. Mallory, no code_verifier:           $(redeem printshop-cli "$CODE" "" -d client_id=printshop-cli | verdict)"
echo "8c. Mallory, no code_verifier, again:    $(redeem printshop-cli "$CODE" "" -d client_id=printshop-cli | verdict)"
read VERIFIER CHALLENGE < <(pkce_pair); rm -f "$JAR"
CODE=$(param "$(browse "$(authurl printshop-cli "$CHALLENGE")")" code)
echo "8d. a fresh flow, real CLI with verifier: $(redeem printshop-cli "$CODE" "$VERIFIER" -d client_id=printshop-cli | verdict)"
stop

echo; echo "== Login-consent app log (both runs)"
cat loginconsent.log | grep -v listening | head -8; echo "  ..."
```

`pkce-enforced.yml`, layered on top of `hydra.yml` for section 8:

```yaml
oauth2:
  pkce:
    enforced_for_public_clients: true
```

Output (Ory Hydra v26.2.0 with an in-memory SQLite database, Go 1.27.4, curl 8.14.1, captured 2026-11-29; a second run produced the same output apart from the random state, verifier, challenge, codes, tokens and Hydra challenges, and `expires_in` varied between 3599 and 3600):

```text
Hydra v26.2.0, go1.27.4, curl 8.14.1

== 1. PrintShop (confidential web client) prepares the authorization request
state          = 4BMPQWyGHJq6KRoogfkqgg   (stored in PrintShop's session for this browser)
code_verifier  = dstCuDcmZJ_GkXUumAFxyA0csjiMlUcqWsEguYObDDE   (stored in the session, never sent to the browser)
code_challenge = Z3l7KVu_bWzhgneGfzuCJC79DdUBHp1w7lm0X5Zcnsk   (BASE64URL(SHA256(code_verifier)))

== 2. Asha's browser follows the redirects
  GET  http://127.0.0.1:20221/oauth2/auth?response_type=code&client_id=printshop&redirect_uri=http%3A%2...ethod=S256  -> 302 Location: http://127.0.0.1:20223/login?login_challenge=r81WzrxqY9mBgZ4ZO6QslK4YxThHeBIdfT0cAjXnvQIovPuLO9d...jLP56Mc%3D
        login_challenge        r81WzrxqY9mBgZ4ZO6QslK4YxThHeBIdfT0cAjXnvQIo...BwjLP56Mc=
  GET  http://127.0.0.1:20223/login?login_challenge=r81WzrxqY9mBgZ4ZO6QslK4YxThHeBIdfT0cAjXnvQIovPuLO9d...jLP56Mc%3D  -> 200 login form
  POST http://127.0.0.1:20223/login (username=asha)  -> 303 Location: http://127.0.0.1:20221/oauth2/auth?client_id=printshop&code_challenge=Z3l7KVu_bWzhgneGfzuCJC79Dd...KRoogfkqgg
        client_id              printshop
        code_challenge         Z3l7KVu_bWzhgneGfzuCJC79DdUBHp1w7lm0X5Zcnsk
        code_challenge_method  S256
        login_verifier         oV65g8j3SkZzxJnR5GMCawAHWmDyrK1rSZ2LiwjbxKaQ...5BHdJp96s=
        redirect_uri           http://127.0.0.1:20224/callback
        response_type          code
        scope                  photos.read
        state                  4BMPQWyGHJq6KRoogfkqgg
  GET  http://127.0.0.1:20221/oauth2/auth?client_id=printshop&code_challenge=Z3l7KVu_bWzhgneGfzuCJC79Dd...KRoogfkqgg  -> 302 Location: http://127.0.0.1:20223/consent?consent_challenge=vHdxOKyS5bTwwlppjQWPbYp5FSyYIBMuPaSG23Kty39MjWx...FAVg%3D%3D
        consent_challenge      vHdxOKyS5bTwwlppjQWPbYp5FSyYIBMuPaSG23Kty39M...4iNmFAVg==
  GET  http://127.0.0.1:20223/consent?consent_challenge=vHdxOKyS5bTwwlppjQWPbYp5FSyYIBMuPaSG23Kty39MjWx...FAVg%3D%3D  -> 200 consent form
  POST http://127.0.0.1:20223/consent (scope=all requested)  -> 303 Location: http://127.0.0.1:20221/oauth2/auth?client_id=printshop&code_challenge=Z3l7KVu_bWzhgneGfzuCJC79Dd...KRoogfkqgg
        client_id              printshop
        code_challenge         Z3l7KVu_bWzhgneGfzuCJC79DdUBHp1w7lm0X5Zcnsk
        code_challenge_method  S256
        consent_verifier       HoDNPiy-ho8yeKgu8P7PxFkWH-_ocneH6uwEBdc4oY43...OEpasakjA=
        redirect_uri           http://127.0.0.1:20224/callback
        response_type          code
        scope                  photos.read
        state                  4BMPQWyGHJq6KRoogfkqgg
  GET  http://127.0.0.1:20221/oauth2/auth?client_id=printshop&code_challenge=Z3l7KVu_bWzhgneGfzuCJC79Dd...KRoogfkqgg  -> 303 Location: http://127.0.0.1:20224/callback?code=ory_ac_uK5OXVGMjyn9WJGO_rwTcjbvNtF6LBfUw0tMtYUU7jM.wrmFogtx...KRoogfkqgg
        code                   ory_ac_uK5OXVGMjyn9WJGO_rwTcjbvNtF6LBfUw0tMt...AGdhmgI0JU
        scope                  photos.read
        state                  4BMPQWyGHJq6KRoogfkqgg
Browser lands on: http://127.0.0.1:20224/callback?code=ory_ac_uK5OXVGMjyn9WJGO_rwTcjbvNtF6LBfUw0tMtYUU7jM.wrmFogtx...KRoogfkqgg
Cookies the browser now holds for 127.0.0.1: ory_hydra_consent_csrf_dev_4229691364 ory_hydra_login_csrf_dev_4229691364 

== 3. PrintShop's callback checks state, then redeems the code (back channel)
state matches the session: OK
POST /oauth2/token  Authorization: Basic base64(printshop:printshop-demo-secret)
     grant_type=authorization_code&code=ory_ac_uK5OXVGMj...&redirect_uri=http://127.0.0.1:20224/callback&code_verifier=dstCuDcmZJ...
HTTP/1.1 200 OK
Cache-Control: no-store
Content-Type: application/json;charset=UTF-8
Pragma: no-cache
{
  "access_token": "ory_at_pTgLcU7dBIXbTNexL...",
  "expires_in": 3600,
  "scope": "photos.read",
  "token_type": "bearer"
}
introspection of the access token: {"active": true, "sub": "asha", "client_id": "printshop", "scope": "photos.read"}

== 4. The same code is redeemed a second time
second redemption: invalid_grant: The authorization code has already been used.
access token from step 3 is now: active=False

== 5. Interception against a public client (PrintShop CLI, no client secret)
Mallory copies the code ory_ac_aODmVkADv... from the redirect, but not the verifier
5a. Mallory, no code_verifier:           invalid_grant: The PKCE code verifier must be at least 43 characters.
5b. Mallory, no code_verifier, again:    200 OK: access_token ory_at_nvKghcbvg... scope=photos.read
5c. The real CLI, correct code_verifier: invalid_grant: The authorization code has already been used.

== 6. code_challenge_method=plain
pages Asha saw before the error: 2 (login form and consent form)
redirect: error=invalid_request error_description=...Clients must use code_challenge_method=S256, plain is not allowed.

== 7. Public client without PKCE (default configuration)
redeem without code_verifier: 200 OK: access_token ory_at_OQNMpr7u5... scope=photos.read
state=abc (3 characters): invalid_state

== 8. Restart with oauth2.pkce.enforced_for_public_clients: true
8a. public client without PKCE: error=invalid_request ...This client must include a code_challenge when performing the authorize code flow, but it is missing.
8b. Mallory, no code_verifier:           invalid_grant: The PKCE code verifier must be at least 43 characters.
8c. Mallory, no code_verifier, again:    invalid_request: This client must include a code_challenge when performing the authorize code flow, but it is missing.
8d. a fresh flow, real CLI with verifier: 200 OK: access_token ory_at_Rrhz7UuwL... scope=photos.read

== Login-consent app log (both runs)
[login-consent] GET /login client=PrintShop requested_scope=[photos.read] skip=false -> show login form
[login-consent] PUT /admin/oauth2/auth/requests/login/accept subject=asha remember=false
[login-consent] GET /consent client=PrintShop subject=asha requested_scope=[photos.read] requested_audience=[] skip=false
[login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false
[login-consent] GET /login client=PrintShop CLI requested_scope=[photos.read] skip=false -> show login form
[login-consent] PUT /admin/oauth2/auth/requests/login/accept subject=asha remember=false
[login-consent] GET /consent client=PrintShop CLI subject=asha requested_scope=[photos.read] requested_audience=[] skip=false
[login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false
  ...
```

### Reading the output

**Section 1.** The verifier is 43 characters, the RFC 7636 recommendation (32 random bytes, base64url without padding). The challenge is its SHA-256, also 43 characters. Only the challenge goes into the URL.

**Section 2 maps onto the sequence diagram one hop at a time.**
- Hydra answers the authorization request with `302` to the login app and a `login_challenge`; it also sets `ory_hydra_login_csrf_dev_…`, a cookie that ties the challenge to this browser so a challenge copied into another browser fails ([[03 - Cookies in Depth]] explains the `_dev` suffix of dev mode).
- After the login app accepts, the browser returns to `/oauth2/auth` with **all the original parameters plus `login_verifier`**: `state`, `code_challenge`, `scope` and `redirect_uri` survive the detour untouched.
- Consent repeats the pattern with `consent_challenge`, `ory_hydra_consent_csrf_dev_…` and `consent_verifier`.
- The final response is a `303` to the redirect URI with `code`, `scope` and `state`. The code has Hydra's `ory_ac_` prefix (`fosite/handler/oauth2/strategy_hmacsha_prefixed.go`), which helps secret scanners and log reviewers recognise it. Hydra did not add an `iss` parameter (RFC 9207, a mix-up defence covered in [[12 - OAuth Attacks and the Security BCP]]).
- No `ory_hydra_session` cookie appears because the login app accepted with `remember: false`; [[04 - Scopes, Consent and Grants]] turns that on.

**Section 3.** PrintShop compares `state` with its session before doing anything else, then redeems the code with Basic client authentication and the verifier. The response carries `Cache-Control: no-store` and `Pragma: no-cache`, as RFC 6749 §5.1 requires, and an opaque `ory_at_` access token valid for one hour (Hydra's default `ttl.access_token`). Introspection shows the token belongs to `asha`, was issued to `printshop`, with scope `photos.read`.

**Section 4.** Replaying the code fails with `invalid_grant` "The authorization code has already been used", and the access token issued from it in section 3 is now inactive. Hydra follows the RFC's SHOULD: on code reuse it revokes the tokens from the first redemption, because a second redemption means the code leaked and the server cannot tell which party is legitimate.

**Section 5 is a Hydra finding.** The public client used PKCE correctly. Mallory has the code but not the verifier:
- **5a:** her first redemption without a verifier fails, as it should.
- **5b:** her *second* identical redemption **succeeds**. She now holds Asha's access token.
- **5c:** the real CLI, with the right verifier, is told the code was already used.

The cause is the order of operations in fosite's PKCE handler (`HandleTokenEndpointRequest` in `fosite/handler/pkce/handler.go`, bundled in Hydra v26.2.0). It looks up the stored PKCE record for the code and **deletes it before validating the verifier**; the token endpoint's database transaction starts only later (`NewAccessResponse` inside `h.r.Transaction` in `oauth2/handler.go`), so the deletion is not rolled back when validation fails. On the next attempt the PKCE record is gone, and with no verifier in the request the handler falls into `validateNoPKCE`, which returns success unless PKCE is enforced by configuration. The result breaks RFC 9700 §2.1.1's rule that if a client sends a valid `code_challenge`, "the authorization server MUST enforce the correct usage of code_verifier at the token endpoint." Any failed verifier attempt has the same effect; sending no verifier is simply the easiest. Confidential clients are not exposed in the same way, because Mallory also needs the client's credentials to redeem the code.

**Section 6.** `plain` is refused, but only at the very end: Asha saw the login form and the consent form before the client got `invalid_request` "plain is not allowed". Hydra hard-codes `plain` off (`GetEnablePKCEPlainChallengeMethod` returns `false` in `fositex/config.go`) even though its discovery document advertises `"code_challenge_methods_supported": ["plain", "S256"]`. A client that picks the method from discovery could choose `plain` and fail after the user has done all the work. Always send `S256`.

**Section 7.** In the default configuration a public client can skip PKCE entirely and still redeem its code. RFC 9700 says public clients "MUST use PKCE"; Hydra leaves enforcement to you. Separately, Hydra refuses a `state` shorter than 8 characters with `invalid_state` (`fosite/authorize_request_handler.go` checks `len(request.State) < f.GetMinParameterEntropy(ctx)`, and the minimum is 8 in `fosite/fosite.go`), even though RFC 6749 only *recommends* `state`. A client that sends no `state` cannot use Hydra at all.

**Section 8, the fix.** With `oauth2.pkce.enforced_for_public_clients: true`:
- **8a:** a public client that omits PKCE is rejected at the authorization endpoint with `invalid_request`, as RFC 7636 §4.4.1 specifies.
- **8b, 8c:** Mallory's first attempt still burns the PKCE record, but her second attempt is now rejected too, because `validateNoPKCE` refuses public clients without PKCE. The code is effectively dead, which is the safe failure.
- **8d:** a normal flow with the verifier works.

> [!danger] Production-critical
> Set `oauth2.pkce.enforced_for_public_clients: true` (or `oauth2.pkce.enforced: true` to require PKCE from every client, which RFC 9700 recommends) on every Hydra v26.2.0 deployment that has public clients. In the default configuration, an attacker who intercepts a public client's authorization code can redeem it without the PKCE verifier by making two token requests (section 5). The issue was reproduced with Hydra's in-memory SQLite database; the order of operations that causes it is in code shared by all databases, but other databases were not tested.

> [!question] Verify against current documentation
> The section 5 behaviour was found while writing this chapter and no public advisory for it was found on 2026-11-29. Check Hydra's release notes and security advisories for the version you run, and re-run section 5 of the demo against it.

## How it looks in Ory

| Item | Hydra v26.2.0 |
|---|---|
| Authorization endpoint | `GET`/`POST /oauth2/auth` on the public port (4444 by default) |
| Token endpoint | `POST /oauth2/token` on the public port |
| Login and consent | Your apps at `urls.login` and `urls.consent`, driven by `login_challenge` and `consent_challenge` ([[03 - The Login and Consent Challenge Flow]]) |
| Redirect URI matching | Exact string match against the client's `redirect_uris`, with variable ports for loopback IP addresses (`isMatchingRedirectURI` in `fosite/authorize_helper.go`); a mismatch never redirects |
| `state` | Required, at least 8 characters |
| PKCE methods | `S256` only (`plain` is hard-coded off despite discovery) |
| PKCE enforcement | `oauth2.pkce.enforced` and `oauth2.pkce.enforced_for_public_clients`, both off by default; PKCE is validated after login and consent |
| Code lifetime | `ttl.auth_code`, default `10m` |
| Code reuse | Rejected, and tokens issued from the code are revoked |
| Authorization response status | `303 See Other` |
| Token response | `Cache-Control: no-store`, `Pragma: no-cache` |

Hydra's configuration file for production should therefore always contain:

```yaml
oauth2:
  pkce:
    enforced: true
```

`enforced: true` covers confidential clients too, which RFC 9700 recommends and which makes sections 5 and 7 impossible for every client.

## In the homelab

In the capstone, browsers use a Kratos session rather than OAuth ([[10 - Tokens vs Sessions]]), so the authorization code flow appears only where a tool is an OIDC client of Hydra (Grafana is the planned first one) and for any CLI you write. Both should use PKCE. Whatever else the capstone's Hydra configuration ends up containing ([[06 - Deploying Kratos and Hydra with Flux]]), it should include `oauth2.pkce.enforced: true` from the first deployment, so no client can fall back to the section 5 or section 7 behaviour.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Browser stops on Hydra's error page "redirect_uri does not match" | The `redirect_uri` parameter differs from every registered value by even one character: trailing slash, `http` versus `https`, port, path case |
| Callback gets `error=invalid_state` | `state` missing or shorter than 8 characters (Hydra) |
| Callback gets `error=invalid_request` "plain is not allowed" after the user logged in and consented | Client uses `code_challenge_method=plain` or omits the method (RFC 7636's default is `plain`) |
| Token endpoint `invalid_grant` "The PKCE code challenge did not match the code verifier" | Verifier lost or replaced between request and callback (two tabs, session not persisted, wrong base64 variant with padding) |
| Token endpoint `invalid_grant` "Unable to find initial PKCE data tied to this request" | An earlier token request for the same code already failed and consumed the PKCE record |
| `invalid_grant` "The authorization code has already been used" and the user's earlier tokens stop working | Callback handled twice (double submit, browser prefetch, retry logic) or a real code leak |
| `invalid_grant` on a code that worked in testing | Code expired (`ttl.auth_code`), or `redirect_uri` in the token request differs from the authorization request |
| Users can be logged into someone else's account at the client | Client does not check `state` (and PKCE not enforced): login CSRF via code injection |

## Debugging

- **Trace the redirects** in the browser's DevTools Network panel with "Preserve log" on ([[01 - Browser DevTools for Identity]], [[03 - Tracing OAuth and OIDC Redirect Chains]]). Check that `state` and `code_challenge` survive every hop, as in section 2.
- **Recompute the challenge** from the verifier your client stored: `printf %s "$VERIFIER" | openssl dgst -sha256 -binary | basenc --base64url | tr -d '='` must equal the `code_challenge` in the first URL.
- **Read Hydra's log** for the hint behind each `invalid_grant`; the error description in the response is often generic.
- **Never retry a failed code redemption** in client code. A code is single-use; on any failure, start a new authorization request.
- **Check discovery and configuration**: `code_challenge_methods_supported` is not a promise with Hydra, and `oauth2.pkce.*` decides enforcement.

## When to use the authorization code flow

| Situation | Use |
|---|---|
| Server-side web app acting for a user | Authorization code + PKCE, confidential client |
| SPA | Authorization code + PKCE through a BFF; without a backend, as a public client ([[10 - Tokens vs Sessions]]) |
| Mobile or desktop app | Authorization code + PKCE, public client, system browser, claimed HTTPS or loopback redirect ([[07 - OAuth for Native Apps and CLIs]]) |
| CLI on a machine with a browser | Authorization code + PKCE with a loopback redirect ([[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]) |
| CLI over SSH, TV, device without a browser | Device authorization flow ([[07 - Device Authorization Flow]]) |
| Service with no user | Client credentials ([[06 - Client Credentials]]) |
| Anything still on the implicit or password grant | Migrate to this flow ([[11 - Legacy Grants - Implicit and Password]]) |

## Key takeaways

- The authorization code flow sends only a short-lived, single-use code through the browser and exchanges it for tokens on a direct, authenticated connection.
- PKCE binds the code to a random verifier that never leaves the client: the browser carries only `SHA256(verifier)`. It stops interception (public clients) and injection (all clients). RFC 9700 makes it mandatory for public clients and recommended for all.
- Use `S256`, never `plain`. Send `state` as well, and check it before redeeming the code.
- The token endpoint checks client authentication, code freshness and single use, the exact `redirect_uri`, and the verifier. Hydra revokes tokens when a code is reused.
- Hydra v26.2.0 requires `state` (8+ characters), supports only `S256`, does not enforce PKCE by default, and in that default lets an intercepted public-client code be redeemed without the verifier after one failed attempt. Set `oauth2.pkce.enforced: true`.
- With Hydra, login and consent are separate apps reached through challenges; the original request parameters survive the detour unchanged.

## Common misconceptions

- **"PKCE is only for mobile apps."** RFC 9700 applies it to every client, including server-side web apps, because it also stops code injection.
- **"With a client secret, the code is safe."** A secret stops *others* redeeming the code, not the legitimate client redeeming an *injected* code.
- **"PKCE replaces `state`."** Only if the server enforces PKCE, which Hydra does not by default. Keep both.
- **"The server supports PKCE, so it enforces it."** Supporting and enforcing are different; Hydra's default supports without enforcing.
- **"If discovery lists a method, the server accepts it."** Hydra lists `plain` and rejects it.
- **"Codes are harmless because they are short-lived."** Ten minutes is plenty for an attacker who intercepts one in real time.

## Self-check questions

1. What travels in the front channel and what travels in the back channel of this flow, and why is that split important?
2. Why can the code challenge be sent in the browser URL but not the verifier?
3. A confidential web client authenticates with a secret. Name the attack PKCE still protects it against.
4. In the demo, why did Mallory's second redemption in section 5 succeed when her first failed?
5. What does Hydra do with tokens already issued from a code when the same code is redeemed again, and which RFC sentence asks for that?
6. Which two Hydra settings control PKCE enforcement, and which one would you set in production?

> [!success]- Answers
> 1. Front channel: the authorization request parameters and the response (`code`, `state`, `scope`), all visible to the browser and anything reading URLs. Back channel: the code, the verifier, client authentication and the tokens. Anything that leaks from the front channel must be useless on its own.
> 2. The challenge is `BASE64URL(SHA256(verifier))`; SHA-256 cannot be reversed, so seeing the challenge does not reveal the verifier. The verifier is the proof, so it must only travel on the direct TLS connection to the token endpoint.
> 3. Authorization code injection: Mallory gets a code for her own account into Asha's session at the client. The client redeems it with its own secret, so the secret does not help; the verifier mismatch does.
> 4. Hydra's PKCE handler deleted the stored PKCE record before checking the verifier, and that deletion was not rolled back when the check failed. On the second request there was no PKCE record and no verifier, and PKCE was not enforced, so the code was treated as a non-PKCE code.
> 5. It rejects the second redemption and revokes the access token issued from the first. RFC 6749 §4.1.2: the server "MUST deny the request and SHOULD revoke (when possible) all tokens previously issued based on that authorization code."
> 6. `oauth2.pkce.enforced_for_public_clients` and `oauth2.pkce.enforced`. In production, `oauth2.pkce.enforced: true`, which covers every client.

## Exercises

1. Run `demos/03-protocols/02-03-auth-code-pkce/run.sh`. Change section 5 so Mallory's first attempt uses a wrong 43-character verifier instead of none. Confirm the second, verifier-less attempt still succeeds in the default configuration.
2. Add `oauth2.pkce.enforced: true` instead of `enforced_for_public_clients` and rerun section 5 with the confidential `printshop` client (Mallory has the secret in this exercise). What changes?
3. Change the redirect URI in one authorization request to `http://127.0.0.1:20224/callback/` (trailing slash). Where does the browser end up, and why does Hydra not redirect to the client with an error?
4. Write a 40-line Go HTTP handler for PrintShop's `/callback` that checks `state` against a cookie-backed session, redeems the code once with the verifier, and never retries on failure.
5. Repeat the flow in a real browser against the demo (open the first URL from section 2 in Chrome with DevTools open) and match each request in the Network panel to a numbered step in the sequence diagram.

## What changed in your mental model?

Before: the code flow is a series of redirects that a library handles, and PKCE is a mobile thing. After: the flow is built around one rule, nothing that crosses the browser may be usable alone, and PKCE is what makes the code unusable without a secret held by the exact client instance that started the flow. You also know that "supports PKCE" and "enforces PKCE" are different promises, and that an authorization server's defaults deserve as much scrutiny as your own code.

## Can you explain this to a teammate?

A teammate says "our web app has a client secret, so we can skip PKCE, and state is just a nice-to-have". Using the code injection attack and sections 5 and 7 of the demo, explain in two minutes why both PKCE and `state` stay, and what Hydra setting you would add.

## Red-team this design

> A company runs Hydra v26.2.0 with default settings. Its mobile app is a public client that uses PKCE with `S256` and a custom-scheme redirect `com.example.app:/oauth`. Its web app is a confidential client that does not use PKCE "because it has a secret", and its callback ignores `state` because "Hydra enforces state anyway". On any token endpoint error, both clients retry the same code twice before giving up. The discovery document is used to choose the PKCE method.

What can go wrong?

> [!success]- Discussion
> - **Default PKCE enforcement plus custom-scheme redirect:** a malicious app that registers `com.example.app` receives codes; in Hydra's default configuration it can redeem them without the verifier on its second attempt (section 5). Set `oauth2.pkce.enforced: true` and use claimed HTTPS redirects ([[07 - OAuth for Native Apps and CLIs]]).
> - **Retrying the same code:** retries interact badly with single-use codes. A retry after a successful but lost response triggers Hydra's code-reuse revocation and logs the user out; a retry after a PKCE failure finds the PKCE record gone. Never retry a code; restart the flow.
> - **Web app without PKCE and ignoring `state`:** Hydra requires the client to *send* `state`, but only the client can *check* it. With neither PKCE nor a `state` check, the callback accepts injected codes: login CSRF and account mix-up.
> - **PKCE method from discovery:** Hydra advertises `plain`; a library that prefers the first listed method could send `plain`, which Hydra rejects after login and consent, or on another server that accepts it, exposes the verifier. Hard-code `S256`.
> - **Better design:** `oauth2.pkce.enforced: true` on Hydra, PKCE with `S256` and a checked `state` in every client, claimed HTTPS redirects for the mobile app, and callbacks that redeem each code exactly once.

## Common interview and system-design question

*"Walk me through the authorization code flow with PKCE, and tell me what each parameter protects against."* A strong answer draws the front and back channels, walks the authorization request (`response_type`, `client_id`, exact `redirect_uri`, `scope`, `state`, `code_challenge`, `code_challenge_method=S256`), the user's login and consent, the redirect with `code` and `state`, and the token request with client authentication, `redirect_uri` and `code_verifier`. It explains interception (public clients) and injection (all clients) as PKCE's two jobs, CSRF as `state`'s job, single-use codes with revocation on reuse, `no-store` on the token response, and why `plain` and the implicit flow are out. Strong candidates add PKCE downgrade, that "supports" is not "enforces", and that the client must never retry a code.

## What to build next

Do exercise 4, then [[Lab 04 - OAuth Code Flow with PKCE by Hand]] to run the same flow in a real browser with DevTools open. Next, [[04 - Scopes, Consent and Grants]] looks at what the user actually approved on that consent screen, and what Hydra remembers about it.

**Next:** [[04 - Scopes, Consent and Grants]]
