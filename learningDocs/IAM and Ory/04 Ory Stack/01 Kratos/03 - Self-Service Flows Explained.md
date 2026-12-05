#iam-ory #ory-stack #kratos

# Self-service flows explained

> [!abstract] What you will learn
> - Why Kratos models every account interaction (registration, login, settings, recovery, verification, logout) as a short-lived, server-side **flow** object instead of a single form post.
> - The anatomy of a flow: its ID, type, state, expiry, return URL, and the `ui` container with an action, a method, **UI nodes** and messages.
> - The difference between **browser flows** and **native (API) flows**: cookies versus tokens, redirects versus JSON, and the checks that stop a browser from using the native path.
> - How Kratos's built-in CSRF protection works for browser flows, and what a custom UI must do to keep it working.
> - How errors, expired flows and "already logged in" are reported, captured from a real Kratos v26.2.0.
> - How to build a UI that renders any flow generically, so new methods appear without UI changes.

## The problem

A login looks like one form and one `POST`. In practice it is a small protocol. The server must remember which method the user chose, which step they are on (password first, then a second factor), where to send them afterwards, and which browser started the attempt. It must reject a form that another site submitted (CSRF, [[06 - CSRF]]), a form that is hours old, and a native app that suddenly sends browser cookies. It must report errors in a way that a UI in any language can render, without revealing whether an account exists. And it must do the same for registration, settings, recovery and verification.

Kratos solves this once, with one abstraction: the self-service flow. Learn it here and every later Kratos chapter is a variation on it.

## The mental model

A flow is a record on Kratos's side that says "someone is in the middle of a login (or registration, or…), here is what they should see next, and here is how to submit it". The UI is a stateless renderer of that record.

```mermaid
sequenceDiagram
    participant B as Browser
    participant UI as Your UI (app.example.com)
    participant K as Kratos public (auth.example.com)
    B->>K: GET /self-service/login/browser
    K-->>B: 303 Location: /login?flow=ID, Set-Cookie: csrf_token_...
    B->>UI: GET /login?flow=ID (cookies for auth.example.com are not sent here)
    UI->>K: GET /self-service/login/flows?id=ID, Cookie: (forwarded from the browser)
    K-->>UI: 200 flow JSON: ui.action, ui.method, ui.nodes (with csrf_token value)
    UI-->>B: HTML form rendered from the nodes, action = ui.action
    B->>K: POST ui.action, form fields + csrf_token, Cookie: csrf_token_...
    alt success
        K-->>B: 303 Location: return_to, Set-Cookie: ory_kratos_session
    else validation error
        K-->>B: 303 Location: /login?flow=ID (same flow, now with messages)
    end
```

> [!warning] The UI server must forward cookies
> In the diagram the UI and Kratos are on different hosts, as in production. If your UI fetches the flow server-side, it must copy the browser's `Cookie` header into its request to Kratos (the browser only sent cookies for the UI's own host, so the UI must be on the same registrable domain and Kratos's cookies must be scoped to it, see `cookies.domain` in [[11 - Kratos Configuration Walkthrough]]). Without the CSRF cookie, Kratos refuses to hand out the flow, as block 2 of the demo shows. If the UI instead renders in the browser (a single-page app), the browser calls Kratos directly and sends the cookies itself.

## Anatomy of a flow

Every flow type shares the same core fields (`selfservice/flow/login/flow.go` for login; the others follow the same shape):

| Field | Meaning |
|---|---|
| `id` | UUID of the flow; appears in the UI URL as `?flow=` |
| `type` | `browser` or `api` |
| `issued_at`, `expires_at` | Lifetime; each flow type's `lifespan` defaults to `1h` in the configuration schema |
| `request_url` | The URL that created the flow (including `return_to` and other parameters) |
| `return_to` | Where to send the browser on success, if allowed by `selfservice.allowed_return_urls` |
| `state` | Where the flow is: `choose_method`, `sent_email`, `passed_challenge`, `show_form`, `success`, plus newer recovery states (`selfservice/flow/state.go`) |
| `active` | The method being used, once one is chosen |
| `ui` | What to render: `action` (the URL to submit to), `method` (`POST`), `nodes` and `messages` |
| `refresh`, `requested_aal` | Login only: forced re-authentication and the requested assurance level ([[05 - Sessions, Cookies and Tokens in Kratos]], [[08 - MFA, Passkeys and Step-Up in Kratos]]) |

Flows are persisted in their own tables (`selfservice_login_flows` and so on, [[01 - What Kratos Is]]) and are single-purpose: one flow per attempt, and an expired flow is replaced, not revived.

### UI nodes

A node is one element of the form, described abstractly so any UI technology can render it. This is the password node of a login flow from the demo's Kratos, with `"disabled": false` left out of `attributes`:

```json
{
  "type": "input",
  "group": "password",
  "attributes": { "name": "password", "type": "password", "required": true, "autocomplete": "current-password", "node_type": "input" },
  "messages": [],
  "meta": { "label": { "id": 1070001, "text": "Password", "type": "info" } }
}
```

| Part | Values in v26.2.0 |
|---|---|
| `type` | `input`, `img` (for example the QR code for a TOTP authenticator app), `a` (links), `script` (WebAuthn and passkey JavaScript), `text` (for example recovery codes to show once), `div` (`ui/node/node.go`) |
| `group` | Which method the node belongs to: `default` (shared, such as `csrf_token` and the identifier), `password`, `oidc`, `profile`, `link`, `code`, `totp`, `lookup_secret`, `webauthn`, `passkey`, `identifier_first`; `captcha` and `saml` are commented "Available in OEL" (the Ory Enterprise License build) (`ui/node/node.go`) |
| `attributes` | HTML-like attributes: `name`, `type`, `value`, `required`, `autocomplete`, `disabled` |
| `messages` | Errors or hints attached to this field |
| `meta.label` | The label, with a stable numeric `id` and English `text` |

Message and label IDs are stable numbers with structure (`text/id.go`): `1xxxxxx` are informational (`1010000` login, `1040000` registration, `1070000` node labels), `4xxxxxx` are validation errors (`4000000` general, `4010000` login, `4040000` registration), and `5xxxxxx` are system errors. A UI that translates by ID, not by English text, survives Kratos upgrades and supports other languages ([[13 - Building a Frontend for Kratos]]).

> [!tip] Render nodes, do not hard-code forms
> A UI that loops over `ui.nodes`, renders each by `type` and `attributes`, groups them by `group`, and shows `messages` will display a password form today and a passkey button tomorrow without a code change. A UI that hard-codes an email and password field breaks the first time you enable a method or Kratos adds a step, as the two-step registration in [[04 - Registration and Login]] shows.

## Browser flows versus native flows

| | Browser flow (`/self-service/<type>/browser`) | Native flow (`/self-service/<type>/api`) |
|---|---|---|
| For | Server-rendered web apps and single-page apps running in a browser | Mobile and desktop apps, CLIs, server-to-server tests |
| CSRF protection | Anti-CSRF cookie plus a `csrf_token` node value that must come back with the submission | None needed: no cookies are involved |
| Responses | Redirects (303) to your UI, or JSON when the request asks for it | Always JSON |
| Result of login | `ory_kratos_session` cookie | `session_token` in the response body |
| Guard rails | | Submissions carrying an `Origin` header or any cookie (except Cloudflare's) are rejected (`EnsureCSRF` in `selfservice/flow/request.go`) |

Ory's documentation explains the reason for the split: "Because of the broad capabilities browsers offer, they pose a higher security risk than native applications. To shield your users from those risks, Ory Identities implements special browser APIs which use additional security measures such as anti-CSRF cookies", and "Because it is very dangerous to use native app endpoints in a browser context, Ory prevents you from using these APIs in the browser" ([Browser vs. native apps](https://www.ory.com/docs/identities/native-browser), read 2026-11-29).

**Redirects or JSON?** For browser flows Kratos decides by content negotiation: a request whose `Accept` header negotiates to `application/json`, or whose `Content-Type` is `application/json`, gets JSON; everything else is treated as a browser navigation (`IsJSONRequest` and `IsBrowserRequest` in `x/isjsonrequest.go`). That is how a single-page app uses browser flows: it calls them with `fetch` and `Accept: application/json`, gets JSON instead of redirects, and still benefits from the CSRF cookie. When such a request must leave the page (for example to a social sign-in provider), Kratos answers `422` with `error.id` `browser_location_change_required` and a `redirect_browser_to` URL for the app to navigate to (`NewBrowserLocationChangeRequiredError` in `selfservice/flow/error.go`).

### CSRF protection inside flows

Browser flows use the synchronizer-token pattern described in [[06 - CSRF]]: creating the flow sets an `HttpOnly` cookie named `csrf_token_<SHA-256 of the public base URL>` with a one-year `Max-Age`, and puts the matching token into the `csrf_token` node. A submission is accepted only if both arrive and match. Reading the flow through `GET /self-service/<type>/flows?id=` is also refused without the cookie. Mallory's page can make Asha's browser submit a form to Kratos. From another site, the `SameSite=Lax` CSRF cookie is not even sent with that `POST`; from a page on the same site, where it would be sent, Mallory still cannot read the token from Asha's flow, so the submission fails.

## Seeing it: one login flow, every outcome

The demo runs Kratos v26.2.0 with a 10-second login lifespan, creates Asha through the admin API, and then drives login flows with curl, acting as a browser (cookie jar, no `Accept: application/json`) and as a UI server (fetching flows with the browser's cookies).

`kratos.yml`:

```yaml
dsn: memory
serve:
  public: { base_url: "http://127.0.0.1:20940/", host: 127.0.0.1, port: 20940 }
  admin: { host: 127.0.0.1, port: 20941 }
identity:
  default_schema_id: person
  schemas: [{ id: person, url: "file://./identity.schema.json" }]
selfservice:
  default_browser_return_url: http://127.0.0.1:20942/
  flows:
    login: { ui_url: "http://127.0.0.1:20942/login", lifespan: 10s }
    registration: { ui_url: "http://127.0.0.1:20942/registration" }
    error: { ui_url: "http://127.0.0.1:20942/error" }
  methods:
    password: { enabled: true, config: { haveibeenpwned_enabled: false } }
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log: { level: warning, format: json }
```

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
export TZ=UTC
PUB=http://127.0.0.1:20940 ADM=http://127.0.0.1:20941
$KRATOS serve -c kratos.yml --dev > kratos.log 2>&1 &
PID=$!
JAR=$(mktemp -p .)
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null; rm -f "$JAR"' EXIT
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
curl -s -o /dev/null -X POST $ADM/admin/identities -H 'Content-Type: application/json' \
  -d '{"schema_id":"person","traits":{"email":"asha@example.com"},"credentials":{"password":{"config":{"password":"correct-horse-battery-9"}}}}'
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
heads() { tr -d '\r' | grep -iE '^(HTTP|location|set-cookie)' | sed -E 's/(csrf_token_[0-9a-f]{8})[0-9a-f]+=[^;]+/\1...=<random>/; s/(ory_kratos_session=)[^;]+/\1<encrypted>/'; }
CSRF_EXPR='[n["attributes"]["value"] for n in d["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0]'
GOOD='method=password&identifier=asha@example.com&password=correct-horse-battery-9'

echo "== 1. Browser flow, started by a plain navigation (Accept: text/html)"
curl -s -o /dev/null -D - -c "$JAR" -H 'Accept: text/html' $PUB/self-service/login/browser | heads

echo
echo "== 2. The UI server fetches the flow it was sent to (GET /self-service/login/flows?id=...)"
FLOW_JSON=$(curl -s -c "$JAR" -b "$JAR" -H 'Accept: application/json' $PUB/self-service/login/browser)
ID=$(echo "$FLOW_JSON" | j 'd["id"]'); CSRF=$(echo "$FLOW_JSON" | j "$CSRF_EXPR")
echo "without the browser's cookies: $(curl -s "$PUB/self-service/login/flows?id=$ID" | j 'd["error"]["code"], d["error"]["id"]')"
curl -s -b "$JAR" "$PUB/self-service/login/flows?id=$ID" | j '"with the cookies: type=%s state=%s issued_at=%s expires_at=%s\nui.action=%s ui.method=%s" % (d["type"], d["state"], d["issued_at"][11:19], d["expires_at"][11:19], d["ui"]["action"].replace(d["id"], "<id>"), d["ui"]["method"])'
curl -s -b "$JAR" "$PUB/self-service/login/flows?id=$ID" | j '"\n".join("  node group=%-8s type=%s name=%-10s input_type=%-8s value=%-14s label=%s" % (n["group"], n["type"], n["attributes"].get("name"), n["attributes"].get("type"), (n["attributes"].get("value") or "")[:10] + ("..." if len(n["attributes"].get("value") or "") > 10 else ""), n["meta"].get("label", {}).get("id")) for n in d["ui"]["nodes"])'

echo
echo "== 3. Native (API) flow: same UI nodes, but the csrf_token value is empty"
API_JSON=$(curl -s $PUB/self-service/login/api)
API=$(echo "$API_JSON" | j 'd["id"]')
echo "$API_JSON" | j '"type=%s, csrf_token value=%r, Set-Cookie sent: see headers below" % (d["type"], [n["attributes"]["value"] for n in d["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0])'
curl -s -o /dev/null -D - $PUB/self-service/login/api | heads | grep -ic set-cookie | sed 's/^/Set-Cookie headers on the API flow: /'

echo
echo "== 4. Submitting the browser flow"
echo "a) form post without csrf_token:"
curl -s -o /dev/null -D - -b "$JAR" -d "$GOOD" "$PUB/self-service/login?flow=$ID" | heads
ERR=$(curl -s -o /dev/null -D - -b "$JAR" -d "$GOOD" "$PUB/self-service/login?flow=$ID" | tr -d '\r' | sed -n 's/.*error?id=//p')
echo "   the error UI looks up the error: $(curl -s "$PUB/self-service/errors?id=$ERR" | j 'd["error"]["code"], d["error"]["id"]')"
echo "b) form post with csrf_token but a wrong password:"
curl -s -o /dev/null -D - -b "$JAR" --data-urlencode "csrf_token=$CSRF" -d "method=password&identifier=asha@example.com&password=wrong-pass-1" "$PUB/self-service/login?flow=$ID" | heads | sed "s/$ID/<same id>/"
echo "   the UI re-fetches the flow and shows: $(curl -s -b "$JAR" "$PUB/self-service/login/flows?id=$ID" | j '[(m["id"], m["type"]) for m in d["ui"]["messages"]]')"
echo "c) form post with csrf_token and the right password:"
curl -s -o /dev/null -D - -b "$JAR" -c "$JAR" --data-urlencode "csrf_token=$CSRF" -d "$GOOD" "$PUB/self-service/login?flow=$ID" | heads
echo "d) a new browser login flow while that session exists:"
curl -s -o /dev/null -D - -b "$JAR" $PUB/self-service/login/browser | heads
echo "   same with Accept: application/json: $(curl -s -b "$JAR" -H 'Accept: application/json' $PUB/self-service/login/browser | j 'd["error"]["code"], d["error"]["id"]')"

echo
echo "== 5. Submitting the API flow the way a browser would"
echo "with an Origin header: $(curl -s -H 'Origin: http://127.0.0.1:20942' -H 'Content-Type: application/json' -d '{"method":"password","identifier":"asha@example.com","password":"correct-horse-battery-9"}' "$PUB/self-service/login?flow=$API" | j '[m["id"] for m in d["ui"]["messages"]], d["ui"]["messages"][0]["text"][:75] + "..."')"
echo "with a Cookie header:  $(curl -s -H 'Cookie: theme=dark' -H 'Content-Type: application/json' -d '{"method":"password","identifier":"asha@example.com","password":"correct-horse-battery-9"}' "$PUB/self-service/login?flow=$API" | j '[m["id"] for m in d["ui"]["messages"]], d["ui"]["messages"][0]["text"][:75] + "..."')"

echo
echo "== 6. Flows expire (login lifespan set to 10s here)"
rm -f "$JAR"
FLOW_JSON=$(curl -s -c "$JAR" -H 'Accept: application/json' $PUB/self-service/login/browser)
ID=$(echo "$FLOW_JSON" | j 'd["id"]'); CSRF=$(echo "$FLOW_JSON" | j "$CSRF_EXPR")
API=$(curl -s $PUB/self-service/login/api | j 'd["id"]')
sleep 11
echo "browser form post:"
curl -s -o /dev/null -D - -b "$JAR" --data-urlencode "csrf_token=$CSRF" -d "$GOOD" "$PUB/self-service/login?flow=$ID" | heads | sed -E 's/flow=[0-9a-f-]+/flow=<new id>/'
echo "API submit: $(curl -s -H 'Content-Type: application/json' -d '{"method":"password","identifier":"asha@example.com","password":"correct-horse-battery-9"}' "$PUB/self-service/login?flow=$API" | j '"%s %s, use_flow_id present: %s" % (d["error"]["code"], d["error"]["id"], "use_flow_id" in d)')"
```

Output (Kratos built from the v26.2.0 tag, captured 2026-11-29; two consecutive runs were identical apart from the random flow IDs, CSRF token values, timestamps and cookie expiry date):

```text
== 1. Browser flow, started by a plain navigation (Accept: text/html)
HTTP/1.1 303 See Other
Location: http://127.0.0.1:20942/login?flow=43542d62-a2bc-4f9e-a65e-a57616ce70ed
Set-Cookie: csrf_token_20fa0a80...=<random>; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax

== 2. The UI server fetches the flow it was sent to (GET /self-service/login/flows?id=...)
without the browser's cookies: 403 security_csrf_violation
with the cookies: type=browser state=choose_method issued_at=03:31:11 expires_at=03:31:21
ui.action=http://127.0.0.1:20940/self-service/login?flow=<id> ui.method=POST
  node group=default  type=input name=csrf_token input_type=hidden   value=gL3J50HjA7...  label=None
  node group=default  type=input name=identifier input_type=text     value=               label=1070004
  node group=password type=input name=password   input_type=password value=               label=1070001
  node group=password type=input name=method     input_type=submit   value=password       label=1010022

== 3. Native (API) flow: same UI nodes, but the csrf_token value is empty
type=api, csrf_token value='', Set-Cookie sent: see headers below
Set-Cookie headers on the API flow: 0

== 4. Submitting the browser flow
a) form post without csrf_token:
HTTP/1.1 303 See Other
Location: http://127.0.0.1:20942/error?id=635a0c27-bbce-469d-b053-629a246d67fd
   the error UI looks up the error: 403 security_csrf_violation
b) form post with csrf_token but a wrong password:
HTTP/1.1 303 See Other
Location: http://127.0.0.1:20942/login?flow=<same id>
   the UI re-fetches the flow and shows: [(4000006, 'error')]
c) form post with csrf_token and the right password:
HTTP/1.1 303 See Other
Location: http://127.0.0.1:20942/
Set-Cookie: csrf_token_20fa0a80...=<random>; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax
Set-Cookie: ory_kratos_session=<encrypted>; Path=/; Expires=Mon, 30 Nov 2026 03:31:11 GMT; Max-Age=86399; HttpOnly; SameSite=Lax
d) a new browser login flow while that session exists:
HTTP/1.1 303 See Other
Location: http://127.0.0.1:20942/
   same with Accept: application/json: 400 session_already_available

== 5. Submitting the API flow the way a browser would
with an Origin header: [4000001] The HTTP Request Header included the "Origin" key, indicating that this req...
with a Cookie header:  [4000001] The HTTP Request Header included the "Cookie" key, indicating that this req...

== 6. Flows expire (login lifespan set to 10s here)
browser form post:
HTTP/1.1 303 See Other
Location: http://127.0.0.1:20942/login?flow=<new id>
API submit: 410 self_service_flow_expired, use_flow_id present: True
```

### Reading the output

**Block 1: a browser flow starts with a redirect and a cookie.** A plain navigation to `/self-service/login/browser` got `303 See Other` to the UI URL with `?flow=<id>`, and an `HttpOnly`, `SameSite=Lax` anti-CSRF cookie valid for a year. The cookie name ends in a hash of Kratos's public base URL, so two Kratos deployments on one domain do not collide.

**Block 2: the flow is only readable with the cookie.** The UI server's fetch without the browser's cookies was refused (`403 security_csrf_violation`); with them it returned the flow: type `browser`, state `choose_method`, a 10-second lifetime, the action URL on Kratos, and four nodes. The `csrf_token` node carries the token; the identifier, password and submit nodes carry the label IDs a UI translates (`1070004` "ID", because this schema gives the email no `title`; `1070001` "Password"; `1010022` "Sign in with password").

**Block 3: a native flow has no CSRF machinery.** The API flow has the same nodes but an empty `csrf_token` value, and Kratos sent no `Set-Cookie` at all.

**Block 4: every browser outcome is a redirect.**
- (a) Without `csrf_token`, Kratos redirected to the error UI with an error ID, and the error UI's lookup returned `403 security_csrf_violation`.
- (b) With the token but a wrong password, Kratos redirected back to the *same* flow. The flow now carries message `4000006` (invalid credentials); the UI only has to re-render it.
- (c) With the right password, Kratos redirected to `default_browser_return_url`, set the session cookie, and rotated the CSRF cookie.
- (d) Starting a new login flow while logged in redirected straight to the return URL; asked for JSON, Kratos explained why (`400 session_already_available`). Re-authentication needs `?refresh=true` ([[05 - Sessions, Cookies and Tokens in Kratos]]).

**Block 5: the native path refuses browser-looking requests.** Submitting the API flow with an `Origin` header, or with any cookie, returned message `4000001` explaining that the request looks like it came from a browser. That closes the loophole of using the token-less API flow to bypass CSRF protection from a web page.

**Block 6: flows expire.** After 11 seconds the browser submission was redirected to a *new* flow (Kratos replaced the expired one), and the API submission returned `410 self_service_flow_expired` with a `use_flow_id` for the replacement. A UI must treat 410 as "re-render with the new flow", not as a fatal error.

## How it looks in Ory

The endpoints, which follow the same pattern for every flow type (`login`, `registration`, `settings`, `recovery`, `verification`):

| Endpoint | Purpose |
|---|---|
| `GET /self-service/<type>/browser` | Create a browser flow; redirect to `selfservice.flows.<type>.ui_url` (or JSON on request) |
| `GET /self-service/<type>/api` | Create a native flow; JSON |
| `GET /self-service/<type>/flows?id=<id>` | Fetch a flow (browser flows need the CSRF cookie) |
| `POST /self-service/<type>?flow=<id>` | Submit the flow (the `ui.action` URL) |
| `GET /self-service/errors?id=<id>` | Fetch a browser error by ID for the error UI |
| `GET /self-service/logout/browser`, `GET /self-service/logout?token=`, `DELETE /self-service/logout/api` | Logout, which works slightly differently ([[04 - Registration and Login]]) |

Configuration per flow type lives under `selfservice.flows.<type>`: `ui_url`, `lifespan`, `before` and `after` hooks ([[09 - Hooks, Webhooks and Customization]]). Login also has `style` (`unified` or `identifier_first`) and registration has `style` (`profile_first` by default, or `unified`), both with defaults from the configuration schema.

> [!info] Standard versus implementation
> Flows, UI nodes and message IDs are Kratos's own design, not a standard. The CSRF technique is the standard synchronizer-token pattern from the OWASP CSRF Prevention Cheat Sheet. Content negotiation by `Accept` is standard HTTP ([RFC 9110 §12.5.1](https://www.rfc-editor.org/rfc/rfc9110#section-12.5.1)); what Kratos does with it is its own choice.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every submission fails with `security_csrf_violation` | UI server does not forward the browser's `Cookie` header when fetching the flow, or does not render the `csrf_token` node; or UI and Kratos are on different registrable domains so the cookie never reaches the UI's requests |
| Works on `localhost`, fails on `127.0.0.1` (or the reverse) | Mixed hostnames: the CSRF cookie was set for one host and the form is submitted to the other |
| Single-page app gets HTML or redirects instead of JSON | `Accept: application/json` missing on the `fetch` |
| A mobile app's login fails with `4000001` | The app or an HTTP library adds an `Origin` header or stored cookies to API flow requests |
| "This flow has expired" loops | The UI caches the flow ID, or ignores `use_flow_id` and the redirect to the new flow |
| New login method enabled, but users cannot see it | The UI hard-codes fields instead of rendering `ui.nodes` |
| Users land on Ory's documentation site | A flow's `ui_url` is not configured, so the default fallback URL is used |

## Debugging

- **Get the flow ID from the URL** and fetch the flow with the same cookies the browser has (copy them from DevTools). The `ui.messages` and node `messages` say what Kratos thinks is wrong.
- **For CSRF errors**, check in DevTools that the `csrf_token_…` cookie exists for Kratos's host, is sent with the submission, and that the form contains the hidden `csrf_token` field with the flow's value. The error's `details` distinguish the cases: `reject_reason` says whether the `Cookie` header was empty, lacked the anti-CSRF cookie or carried a token that did not match, and a missing token is reported in `hint` (`x/nosurfx/nosurf.go`, [[06 - CSRF]]).
- **Look up browser errors** with `GET /self-service/errors?id=` using the ID from the error UI's URL.
- **Replay with curl**, as the demo does, to separate a UI bug from a Kratos configuration problem.
- **Read Kratos's logs** at `info`: each rejected submission is logged with the flow ID and reason ([[06 - Reading Ory Logs and Errors]]).

## When to use which flow type

| Client | Flow type |
|---|---|
| Server-rendered web app (Go, Python, PHP templates) | Browser flows, UI server forwards cookies |
| Single-page app on the same registrable domain as Kratos | Browser flows with `fetch(..., {credentials: "include"})` and `Accept: application/json`; CORS (cross-origin resource sharing) configured on Kratos |
| Mobile or desktop app | Native flows and session tokens; for social sign-in, the session token exchange described in [[07 - Social Sign-In and Account Linking]] |
| CLI | Native flows only for first-party CLIs; better, OAuth device flow through Hydra ([[07 - Device Authorization Flow]]) |
| Automated tests | Native flows for speed; browser flows when you test the UI's cookie handling |
| A web page from another site | Neither: that is what OAuth and Hydra are for |

## Key takeaways

- Every Kratos interaction is a flow: a short-lived, server-side record with an ID, a state, an expiry and a `ui` container that tells the UI what to render and where to submit.
- The UI renders `ui.nodes` generically and posts to `ui.action`; Kratos validates and either completes the flow or returns the same flow with messages.
- Browser flows carry CSRF protection (cookie plus token, both required, even to read the flow) and answer with redirects or, on request, JSON. Native flows use no cookies, return JSON and session tokens, and refuse requests with `Origin` or cookies.
- Errors have stable numeric IDs; expired flows return 410 with a replacement flow; "already logged in" is `session_already_available`.
- A UI server must forward the browser's cookies to Kratos and keep one hostname throughout.

## Common misconceptions

- **"A flow is a form."** It is a server-side state machine that the form represents. The same flow can go through several forms (profile, then password; password, then second factor).
- **"API flows are a simpler way to do login from JavaScript."** They are for native apps and are blocked in browsers on purpose. JavaScript in a browser uses browser flows with JSON.
- **"The CSRF token is only needed on submit."** Kratos also requires the CSRF cookie to read a browser flow.
- **"A 400 response from a flow submission is an error to show as a crash."** For JSON clients, 400 carries the updated flow with field messages; render it.
- **"Hard-coding the login form is fine because we only use passwords."** The default registration in v26.2.0 already takes two steps.

## Self-check questions

1. What does `ui.action` contain, and why does the form post go to Kratos rather than to your UI server?
2. In block 2, why did the UI server's fetch fail without cookies, and what would that look like in production?
3. Name two differences between the responses of a browser flow and a native flow.
4. Why does Kratos reject a native flow submission that carries an `Origin` header?
5. A UI shows "flow expired" and stops. What should it do instead, using what the demo returned?
6. How does a single-page app use browser flows without getting redirects?

> [!success]- Answers
> 1. The URL on Kratos's public API that accepts the submission, including the flow ID. The form posts directly to Kratos so that passwords and other credentials never pass through the UI server, and so that Kratos receives its own CSRF cookie with the request.
> 2. Kratos requires the anti-CSRF cookie to read a browser flow. The UI server got the request from the browser but did not forward its `Cookie` header, so Kratos answered `403 security_csrf_violation`; in production the login page would fail to render or show an error for every user.
> 3. Any two of: browser flows set an anti-CSRF cookie and require the token, native flows do not; browser flows answer with 303 redirects (unless JSON is requested), native flows always answer JSON; browser login ends with a session cookie, native login with a `session_token` in the body.
> 4. An `Origin` header means the request came from JavaScript in a browser. Allowing the token-less native flow there would let any web page drive Kratos without CSRF protection, so Kratos forces browsers to use browser flows.
> 5. Use the replacement: for browsers, follow the redirect to the new flow; for JSON clients, read `use_flow_id` from the `410 self_service_flow_expired` response (or create a new flow) and render it.
> 6. It calls the browser endpoints with `fetch`, sending `Accept: application/json` and `credentials: "include"`. Kratos returns JSON instead of redirects, the browser handles the CSRF cookie, and for steps that require leaving the page Kratos returns `422 browser_location_change_required` with `redirect_browser_to`.

## Exercises

1. Extend the demo to drive a registration flow the same way and record the state and nodes after each step.
2. Write a 60-line Go handler (standard library only) that fetches a login flow with the browser's cookies and renders every input node generically as HTML. Test it with a browser against the demo's Kratos.
3. Set `selfservice.flows.login.style: identifier_first` and capture how the nodes change between the first and second step.
4. Find the code path in `selfservice/flow/login/handler.go` that creates a new flow when an expired browser flow is submitted, and explain why the redirect goes to the UI rather than back to Kratos.

## What changed in your mental model?

Before: a login is a form and a `POST`, and a native app is the same with JSON. After: a login is a server-side flow that the UI renders and Kratos drives, with its own lifetime, state and CSRF protection. Browsers and native apps get different flows on purpose, and Kratos enforces the difference. The UI's job is small but strict: forward cookies, render nodes, post to `ui.action`, handle expiry.

## Can you explain this to a teammate?

A frontend developer asks why they cannot just `POST` email and password to Kratos from the React app with the API flow. In two minutes, explain browser versus native flows, what the CSRF cookie and token protect against, what Kratos does when an API flow request carries an `Origin` header, and how the app should call browser flows with JSON instead.

## Red-team this design

> A company's login UI at `login.example.net` fetches Kratos flows from `auth.example.com` server-side with a shared HTTP client that has no cookie handling, "because the flow ID is enough". To work around the resulting CSRF errors, the team switched the web login to native flows and added a reverse proxy rule that strips the `Origin` and `Cookie` headers from requests to `/self-service/login`. The UI caches flows for an hour to reduce calls to Kratos, and the login lifespan is raised to 24 hours "so users never see expiry errors".

What can go wrong?

> [!success]- Discussion
> - **Different registrable domains:** `login.example.net` and `auth.example.com` are different sites, so the browser never sends Kratos's cookies to the UI and the UI can never forward them. Put the UI and Kratos on the same registrable domain.
> - **Native flows from the browser, with headers stripped:** this removes Kratos's CSRF protection entirely. Any page on the web can now submit logins (login CSRF) and other flows on behalf of a visitor. The session token also ends up in JavaScript instead of an `HttpOnly` cookie.
> - **Stripping cookies on the proxy:** affects every request matching the rule, including legitimate browser flows if they are ever reintroduced.
> - **Caching flows for an hour:** different users can receive the same flow (and its CSRF token, which is tied to the first browser). Flows are per attempt.
> - **24-hour login lifespan:** stale flows (and their CSRF tokens) stay valid much longer, widening replay windows. Keep lifespans short and handle 410 properly.

## Common interview and system-design question

*"How do you design a login API that serves both a web app and a mobile app securely?"* A strong answer separates the two clients: cookie-based sessions with CSRF protection for browsers, token-based sessions for native apps; uses a server-side state object per attempt (a flow) with an expiry, so multi-step logins and redirects are safe; returns structured, translatable errors that do not reveal account existence; prevents the native path from being used in a browser (reject `Origin` and cookies); explains content negotiation for single-page apps; and mentions that third-party clients should use OAuth instead of either path.

## What to build next

Run `demos/04-ory/01-03-self-service-flows/`, then open the same flows in a real browser with DevTools against the demo's Kratos and watch the redirects and cookies. Continue with [[04 - Registration and Login]], which walks both flows request by request.

**Next:** [[04 - Registration and Login]]
