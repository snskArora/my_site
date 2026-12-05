#iam-ory #labs #kratos

# Lab 07 - Kratos end to end

> [!abstract] What you will learn
> - How to run a complete Ory Kratos v26.2.0 setup on one machine: the native binary with SQLite, the Ory reference UI and the Mailpit mail catcher in containers, and a headless Chrome as the user's browser.
> - The whole account life cycle as the browser experiences it, redirect by redirect: registration (including a password refused because it appears in data breaches), email verification with a code, settings, adding an authenticator app, logout, two-step login, recovery and a new password.
> - Why recovery does not bypass the second factor, and why it ends every other session.
> - What Kratos stores and exposes about an identity through the admin API, including the password hash, and why that API must never be reachable from outside.
> - How a registration web hook, the email courier and "log out everywhere" look from the operator's side.
> - Which settings in `kratos.yml` produce each behaviour, so you can change them and predict the result.

## Objective

Stand up Kratos with every self-service flow enabled and walk Asha through the full account life cycle in a real browser, then look at the same events as Ravi, the administrator, through Kratos's admin API, its courier, its logs and a web hook receiver. Every behaviour described in the Kratos chapters ([[03 - Self-Service Flows Explained]] to [[10 - Admin APIs and Identity Management]]) appears here at least once, captured from a real run.

[[Lab 01 - Sessions and Cookies from Scratch]] built a session layer by hand. This lab replaces it with Kratos; keep Lab 01's design table next to you and compare.

> [!warning] Lab configuration
> Kratos runs with `--dev` over plain HTTP so that the browser can be driven without certificates; in development mode Kratos's cookies are not `Secure`. The admin API (port 23821) has no authentication at all, by design: anyone who reaches it can read password hashes and delete identities. It is bound to `127.0.0.1` here and must be on a private network in production ([[10 - Admin APIs and Identity Management]]).

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Kratos v26.2.0 binary from `demos/build-ory.sh`, Docker or rootless Podman with the images `oryd/kratos-selfservice-ui-node:v26.2.0` and `axllent/mailpit:v1.33.1`, Google Chrome, Node (only as the browser driver), Python 3 and curl. No Kubernetes.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` so the plain `docker` commands in the script reach Podman.
- Network access to `api.pwnedpasswords.com` for the breached-password check in step 1 (only the first five characters of the password's SHA-1 hash are sent). Without it, step 1 accepts the weak password, because Kratos ignores network errors in that check by default.
- Reading: [[03 - Self-Service Flows Explained]], [[05 - Sessions, Cookies and Tokens in Kratos]], [[06 - Recovery and Verification]] and [[08 - MFA, Passkeys and Step-Up in Kratos]]. The lab can be done first; the reading explains the why.
- Ports 23820 to 23827 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-07-kratos/`.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Asha's browser (headless Chrome, driven by browser.mjs)"]
        Jar["Cookies for .example.com: ory_kratos_session, csrf_token_..., UI's own CSRF cookie"]
    end
    subgraph UI["app.example.com:23822 (reference UI container)"]
        Pages["/registration /login /settings /recovery /verification /welcome"]
    end
    subgraph Kratos["auth.example.com:23820 (Kratos v26.2.0, native)"]
        Public["public API: /self-service/* /sessions/whoami"]
        Admin["admin API 127.0.0.1:23821: identities, sessions, courier"]
        DB["SQLite kratos.sqlite"]
        Courier["courier"]
    end
    Mail["Mailpit container: SMTP 23825, web and API 23826"]
    Hook["receiver.py 127.0.0.1:23827 (stands in for a CRM)"]
    Ravi["Ravi: curl"]
    Browser -->|"page requests"| UI
    Browser -->|"form POSTs and flow redirects"| Public
    UI -->|"fetch flow JSON, forwarding the browser's cookies"| Public
    Public --> DB
    Courier -->|"SMTP"| Mail
    Public -->|"web hook after registration"| Hook
    Ravi --> Admin
```

The reference UI never handles a password or a session itself. It asks Kratos for the current flow (a JSON description of the form to render), renders it, and the browser posts the form straight to Kratos. Kratos sets the cookies, for the parent domain `example.com`, so that both `auth.example.com` and `app.example.com` receive them ([[13 - Building a Frontend for Kratos]]).

The two trust boundaries that matter are the browser (everything it sends is untrusted; Kratos checks the CSRF token on every form) and the admin API (whoever reaches it is fully trusted). The web hook is a third: Kratos authenticates itself to the receiver with an API key header, and the receiver must check it.

The life cycle, as one sequence:

```mermaid
sequenceDiagram
    participant A as Asha (browser)
    participant UI as app.example.com
    participant K as auth.example.com (Kratos)
    participant M as Mailpit
    A->>UI: GET /registration
    UI-->>A: 303 to K /self-service/registration/browser
    K-->>A: 303 to UI /registration?flow=id, Set-Cookie csrf_token_...
    A->>K: POST /self-service/registration?flow=id (email, then password)
    K->>M: verification code
    K-->>A: 303 to UI /verification?flow=id, Set-Cookie ory_kratos_session (aal1)
    A->>K: POST /self-service/verification (code)
    A->>K: POST /self-service/settings (TOTP code): session becomes aal2
    A->>K: GET /self-service/logout?token=...
    A->>K: POST /self-service/login (password), then aal2 login (TOTP)
    A->>K: POST /self-service/recovery (email), code from Mailpit
    K-->>A: 303 to settings, then to login?aal=aal2: TOTP required first
    A->>K: POST /self-service/settings (new password)
```

### Configuration decisions

| Setting | Value here | Default in v26.2.0 | Why | Chapter |
|---|---|---|---|---|
| `cookies.domain` | `example.com` | unset (host-only cookie for `auth.example.com`) | UI and Kratos are on different hosts of one site and must share the session cookie | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `session.whoami.required_aal` | `highest_available` | `highest_available` | A user who has a second factor gets `403 session_aal2_required` from `/sessions/whoami` until they use it | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| `selfservice.flows.settings.required_aal` | `highest_available` | `highest_available` | Changing a password or removing a factor needs the second factor too; this is what keeps recovery from bypassing TOTP (step 7) | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| `selfservice.flows.settings.privileged_session_max_age` | `15m` | `1h` | Sensitive settings changes need a login (or recovery) no older than this | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `methods.password` | enabled, breach check left at its default | `haveibeenpwned_enabled: true`, `max_breaches: 0`, `ignore_network_errors: true` | Refuse passwords that appear in breach corpora, by k-anonymity range query | [[04 - Registration and Login]] |
| `methods.code` | enabled, `lifespan: 15m` | `1h` | Six-digit codes by email for verification and recovery | [[06 - Recovery and Verification]] |
| `methods.totp` | enabled, issuer `Example Auth` | disabled | Authenticator app as second factor | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| `methods.lookup_secret` | enabled | disabled | Backup codes, so losing the phone is not losing the account (extension exercise 2) | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| Registration `after.password.hooks` | `web_hook`, `session`, `show_verification_ui` | none | Tell the CRM, log the new user in at once, and show the verification screen | [[09 - Hooks, Webhooks and Customization]] |
| Recovery `after.hooks` | `revoke_active_sessions` | none | Whoever was using the old password loses their session when Asha recovers | [[06 - Recovery and Verification]] |
| `session.lifespan` | not set | `24h` | Absolute session lifetime; Kratos has no idle timeout | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `hashers` | not set | bcrypt, cost 12 | The hash the admin API shows in step 11 | [[05 - Passwords Done Right]] |

## Step 1: read the configuration

`kratos.yml`:

```yaml
version: v26.2.0

dsn: sqlite://./kratos.sqlite?_fk=true&mode=rwc

serve:
  public:
    base_url: http://auth.example.com:23820/
    host: 127.0.0.1
    port: 23820
  admin:
    base_url: http://127.0.0.1:23821/
    host: 127.0.0.1
    port: 23821

cookies:
  domain: example.com

session:
  whoami:
    required_aal: highest_available

identity:
  default_schema_id: person
  schemas:
    - id: person
      url: file://./identity.schema.json

selfservice:
  default_browser_return_url: http://app.example.com:23822/
  allowed_return_urls:
    - http://app.example.com:23822/
  methods:
    password:
      enabled: true
    code:
      enabled: true
      config:
        lifespan: 15m
    totp:
      enabled: true
      config:
        issuer: Example Auth
    lookup_secret:
      enabled: true
  flows:
    registration:
      ui_url: http://app.example.com:23822/registration
      after:
        password:
          hooks:
            - hook: web_hook
              config:
                url: http://127.0.0.1:23827/registered
                method: POST
                body: file://./hooks/registered.jsonnet
                auth:
                  type: api_key
                  config: { name: X-Hook-Key, value: lab07-hook-key, in: header }
                response: { ignore: true }
            - hook: session
            - hook: show_verification_ui
    login:
      ui_url: http://app.example.com:23822/login
    verification:
      enabled: true
      use: code
      ui_url: http://app.example.com:23822/verification
    recovery:
      enabled: true
      use: code
      ui_url: http://app.example.com:23822/recovery
      after:
        hooks:
          - hook: revoke_active_sessions
    settings:
      ui_url: http://app.example.com:23822/settings
      required_aal: highest_available
      privileged_session_max_age: 15m
    logout:
      after:
        default_browser_return_url: http://app.example.com:23822/login
    error:
      ui_url: http://app.example.com:23822/error

courier:
  smtp:
    connection_uri: smtp://127.0.0.1:23825/?disable_starttls=true
    from_address: no-reply@auth.example.com
    from_name: Example Auth

secrets:
  cookie:
    - lab07-cookie-secret-change-me-0123
  cipher:
    - lab07-cipher-secret-32-chars-xyz

log:
  level: info
  format: json
```

`identity.schema.json`: one identity type with an email (the login identifier, the account name in the authenticator app, and the address for verification and recovery) and an optional display name:

```json
{
  "$id": "https://auth.example.com/schemas/person.schema.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Person",
  "type": "object",
  "properties": {
    "traits": {
      "type": "object",
      "properties": {
        "email": {
          "type": "string",
          "format": "email",
          "title": "Email",
          "maxLength": 320,
          "ory.sh/kratos": {
            "credentials": {
              "password": { "identifier": true },
              "totp": { "account_name": true }
            },
            "verification": { "via": "email" },
            "recovery": { "via": "email" }
          }
        },
        "name": {
          "type": "string",
          "title": "Display name",
          "maxLength": 100
        }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

`hooks/registered.jsonnet`: the body of the registration web hook. Jsonnet is a small data templating language; Kratos calls the function with a context object (`ctx`) holding the identity and the flow:

```text
function(ctx) {
  identity_id: ctx.identity.id,
  email: ctx.identity.traits.email,
  schema: ctx.identity.schema_id,
  flow_type: ctx.flow.type,
}
```

`receiver.py`: a stand-in for a CRM that prints each call and checks the API key:

```python
#!/usr/bin/env python3
"""Stands in for a CRM: prints every web hook call Kratos makes. Usage: receiver.py PORT"""
import http.server, json, sys

class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        key = self.headers.get("X-Hook-Key")
        print(f"[hook] POST {self.path} X-Hook-Key={'ok' if key == 'lab07-hook-key' else repr(key)} body={json.dumps(body, sort_keys=True)}", flush=True)
        self.send_response(204 if key == "lab07-hook-key" else 401)
        self.end_headers()

    def log_message(self, *a):
        pass

http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
```

Before running anything, answer these from the configuration alone:

1. Where does the browser land right after registration, and is Asha logged in at that moment? (The `show_verification_ui` hook sends her to `/verification?flow=…`; the `session` hook before it has already created a session, so yes, at `aal1`.)
2. What does Kratos send to `127.0.0.1:23827`, and what happens to the registration if the receiver is down? (The Jsonnet body with an `X-Hook-Key` header. `response.ignore: true` makes Kratos send it in a background goroutine with a 30-second timeout and only log a failure, so a slow or dead receiver does not block registration; see `makeRequest` in `selfservice/hook/web_hook.go`.)
3. After adding TOTP, what will `/sessions/whoami` answer for a session that used only the password? (`403` with `session_aal2_required`, because of `session.whoami.required_aal: highest_available`.)

## Step 2: read the browser driver and the run script

`browser.mjs` drives Chrome through the DevTools protocol, the same protocol DevTools itself uses. It prints every document request with its status code (so you see each redirect), fills form fields and clicks the submit buttons like a user, reads verification and recovery codes from Mailpit's REST API, computes TOTP codes from the secret shown on the settings page (RFC 6238, the same arithmetic as an authenticator app), and asks Kratos's `/sessions/whoami` what the current session is after each step:

```javascript
// Test driver for Lab 07: controls headless Chrome over the DevTools protocol (Node's built-in WebSocket and fetch).
// Usage: node browser.mjs DEBUG_PORT APP_URL KRATOS_URL KRATOS_DIRECT_URL MAILPIT_URL OUT_DIR
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";

const [, , debugPort, app, kratos, direct, mailpit, outDir] = process.argv;
const EMAIL = "asha@example.com";
const PW1 = "violet-harbour-lantern-42", PW2 = "quiet-meadow-copper-kettle-7";
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const clean = (s) => String(s).replace(uuid, "<id>").replace(/token=[A-Za-z0-9_-]+/g, "token=<token>")
  .replace(/code=[0-9]{6}/g, "code=<code>");

const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok) => ws.addEventListener("open", ok, { once: true }));
let seq = 0;
const pending = new Map(), waiters = [], docs = new Map();
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === "Network.requestWillBeSent" && m.params.type === "Document") {
    const p = m.params;
    if (p.redirectResponse) {
      const prev = docs.get(p.requestId);
      console.log(`  ${prev.method.padEnd(4)} ${clean(prev.url)} -> ${p.redirectResponse.status}`);
    }
    docs.set(p.requestId, { method: p.request.method, url: p.request.url });
  }
  if (m.method === "Network.responseReceived" && m.params.type === "Document") {
    const d = docs.get(m.params.requestId);
    console.log(`  ${d.method.padEnd(4)} ${clean(d.url)} -> ${m.params.response.status}`);
  }
  for (const w of [...waiters]) if (w.method === m.method) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m.params); }
});
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params }));
});
const once = (method) => new Promise((resolve) => waiters.push({ method, resolve }));
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true })).result.result.value;
const settle = () => new Promise((r) => setTimeout(r, 400));
const step = (s) => console.log(`\n== ${s}`);

async function go(url) {
  const loaded = once("Page.loadEventFired");
  await send("Page.navigate", { url });
  await loaded; await settle();
}
// Fills the named inputs, then clicks the submit button with name=method and the given value, as a user would.
async function submit(fields, method) {
  for (const [name, value] of Object.entries(fields)) {
    await evaluate(`(() => { const e = document.querySelector('input[name="${name}"]:not([type=hidden])'); if (e) e.value = ${JSON.stringify(value)}; })()`);
  }
  const what = await evaluate(`(() => { const b = document.querySelector('button[name="method"][value="${method}"]'); if (!b) return ""; const d = new FormData(b.form, b); return [...new Set(d.keys())].join(", ") + " -> " + new URL(b.form.action).host; })()`);
  if (!what) { console.log(`  (no ${method} button on this page)`); return false; }
  console.log(`  (browser submits the form fields ${what})`);
  const loaded = once("Page.loadEventFired");
  await evaluate(`document.querySelector('button[name="method"][value="${method}"]').click()`);
  await loaded; await settle();
  return true;
}
const has = (sel) => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`);
const where = async () => clean(await evaluate("location.href"));
const shows = async () => clean(await evaluate(`[...document.querySelectorAll('[data-testid^="ui/message/"]')].map(e => e.dataset.testid.slice(11) + " " + e.textContent.trim()).join(" | ")`));
const sessionCookie = async () => {
  const { cookies } = (await send("Network.getCookies", { urls: [kratos + "/"] })).result;
  return cookies.find((c) => c.name === "ory_kratos_session");
};
async function whoami() {
  const c = await sessionCookie();
  if (!c) return "no ory_kratos_session cookie";
  const r = await fetch(`${direct}/sessions/whoami`, { headers: { Cookie: `ory_kratos_session=${c.value}`, Accept: "application/json" } });
  const s = await r.json();
  if (r.status !== 200) return `${r.status} ${s.error?.id ?? ""} ${s.error?.reason ?? s.error?.message ?? ""}`.trim();
  const methods = s.authentication_methods.map((m) => m.method).join("+");
  return `200 aal=${s.authenticator_assurance_level} methods=${methods} verified=${s.identity.verifiable_addresses[0].verified} expires_in=${Math.round((Date.parse(s.expires_at) - Date.now()) / 3600e3)}h`;
}
async function mailCode(subjectHint) {
  for (let i = 0; i < 40; i++) {
    const { messages } = await (await fetch(`${mailpit}/api/v1/messages`)).json();
    const m = messages.find((x) => x.Subject.toLowerCase().includes(subjectHint) && !seenMail.has(x.ID));
    if (m) {
      seenMail.add(m.ID);
      const full = await (await fetch(`${mailpit}/api/v1/message/${m.ID}`)).json();
      const code = full.Text.match(/\b([0-9]{6})\b/)[1];
      console.log(`  mailpit: "${m.Subject.replace(code, "<code>")}" to ${m.To[0].Address}, code found in the text body`);
      return code;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("no email");
}
const seenMail = new Set();
function base32(s) {
  const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of s.replace(/=+$/, "").toUpperCase()) bits += a.indexOf(ch).toString(2).padStart(5, "0");
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
}
function totp(secret, t = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(t / 30000)));
  const h = createHmac("sha1", base32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}
async function freshTotp(secret) { // never reuse a code inside the same 30 s window
  while (Math.floor(Date.now() / 30000) === lastTotpWindow || Date.now() % 30000 > 27000) await new Promise((r) => setTimeout(r, 500));
  lastTotpWindow = Math.floor(Date.now() / 30000);
  return totp(secret);
}
let lastTotpWindow = -1;

await send("Page.enable");
await send("Network.enable");

step("1. Registration: email first, then a password that is in a public breach corpus");
await go(`${app}/registration`);
await submit({ "traits.email": EMAIL, "traits.name": "Asha" }, "profile");
await submit({ password: "password123456" }, "password");
console.log(`  page shows: ${await shows()}`);
step("2. The same form with a passphrase that is not in the corpus");
await submit({ password: PW1 }, "password");
console.log(`  landed on ${await where()}`);
console.log(`  page shows: ${await shows()}`);
console.log(`  whoami: ${await whoami()}`);

step("3. Verification: the six-digit code from the email");
const vcode = await mailCode("verify");
await submit({ code: vcode }, "code");
console.log(`  page shows: ${await shows()}`);
console.log(`  whoami: ${await whoami()}`);
{
  const { cookies } = (await send("Network.getCookies", { urls: [app + "/", kratos + "/"] })).result;
  for (const c of cookies.sort((a, b) => a.name.localeCompare(b.name))) {
    console.log(`  cookie ${c.name.slice(0, 26).padEnd(26)} domain=${c.domain.padEnd(16)} httpOnly=${c.httpOnly} secure=${c.secure} sameSite=${c.sameSite ?? "-"} ${c.session ? "session" : "expires in " + Math.round((c.expires * 1000 - Date.now()) / 3600e3) + "h"}`);
  }
}

step("4. Settings: add an authenticator app (TOTP)");
await go(`${app}/settings`);
const secret = await evaluate(`document.querySelector('[data-testid="node/text/totp_secret_key/text"]')?.textContent.trim() ?? ""`);
console.log(`  page shows a QR code: ${await has('img[data-testid="node/image/totp_qr"], img[src^="data:image/png"]')}, and the secret as text (${secret.length} characters, base32)`);
await submit({ totp_code: await freshTotp(secret) }, "totp");
console.log(`  page shows: ${await shows()}`);
console.log(`  whoami: ${await whoami()}`);

step("5. Log out");
const before = await sessionCookie();
const logoutHref = await evaluate(`document.querySelector('a[href*="self-service/logout"]')?.href ?? ""`);
await go(logoutHref);
console.log(`  landed on ${await where()}`);
console.log(`  whoami: ${await whoami()}`);

step("6. Log in: password first, then Kratos asks for the second factor");
await go(`${app}/login`);
await submit({ identifier: EMAIL, password: PW1 }, "password");
console.log(`  landed on ${await where()}`);
console.log(`  page shows: ${await shows()}`);
await submit({ totp_code: await freshTotp(secret) }, "totp");
console.log(`  landed on ${await where()}`);
console.log(`  whoami: ${await whoami()}`);
const aal2Session = await sessionCookie();
writeFileSync(`${outDir}/session-before-recovery`, aal2Session.value);

step("7. Recovery in a second browser profile (Asha forgot her password; she still has her phone)");
await send("Network.clearBrowserCookies");
await go(`${app}/recovery`);
await submit({ email: EMAIL }, "code");
console.log(`  page shows: ${await shows()}`);
const rcode = await mailCode("recover");
await submit({ code: rcode }, "code");
console.log(`  landed on ${await where()}`);
console.log(`  page shows: ${await shows()}`);
console.log(`  whoami: ${await whoami()}`);
if (await has('input[name="totp_code"]')) {
  await submit({ totp_code: await freshTotp(secret) }, "totp");
  console.log(`  landed on ${await where()}`);
}
step("8. Settings: set a new password inside the privileged window");
await submit({ password: PW2 }, "password");
console.log(`  page shows: ${await shows()}`);
console.log(`  whoami: ${await whoami()}`);
writeFileSync(`${outDir}/session-after-recovery`, (await sessionCookie()).value);

step("9. The old password no longer works, the new one does");
await send("Network.clearBrowserCookies");
await go(`${app}/login`);
await submit({ identifier: EMAIL, password: PW1 }, "password");
console.log(`  page shows: ${await shows()}`);
await submit({ identifier: EMAIL, password: PW2 }, "password");
await submit({ totp_code: await freshTotp(secret) }, "totp");
console.log(`  landed on ${await where()}`);
console.log(`  whoami: ${await whoami()}`);
writeFileSync(`${outDir}/session-final`, (await sessionCookie()).value);
ws.close();
```

Node is used only as a test driver here; it is not part of the system under test.

`run.sh` starts everything, runs the browser driver (steps 1 to 9), then plays Ravi with curl (steps 10 to 15):

```bash
#!/usr/bin/env bash
# Lab 07: Kratos end to end. Native Kratos binary, Mailpit and the Ory reference UI in containers,
# headless Chrome as Asha's browser, curl as Ravi with the admin API.
# Podman users: export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock first.
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
export SQA_OPT_OUT=true
PUB=http://127.0.0.1:23820 ADM=http://127.0.0.1:23821 MAIL=http://127.0.0.1:23826
APP=http://app.example.com:23822 AUTH=http://auth.example.com:23820
UI_IMAGE=docker.io/oryd/kratos-selfservice-ui-node:v26.2.0 MAIL_IMAGE=docker.io/axllent/mailpit:v1.33.1
RUN=$(mktemp -d -p . tmp.XXXX)
PIDS=()
cleanup() {
  kill "${PIDS[@]}" 2>/dev/null; wait 2>/dev/null
  docker rm -f u33-lab07-ui u33-lab07-mailpit >/dev/null 2>&1
  rm -rf "$RUN" kratos.sqlite kratos.sqlite-*
}
trap cleanup EXIT
wait_http() { for _ in $(seq 1 120); do curl -sf -o /dev/null "$1" && return; sleep 0.5; done; echo "timeout waiting for $1"; exit 1; }
j() { python3 -c "import sys,json; d=json.load(sys.stdin); $1"; }

echo "== 0. Start Kratos (native), the hook receiver, Mailpit and the reference UI (containers)"
rm -f kratos.sqlite kratos.sqlite-*
"$KRATOS" migrate sql up -e --yes -c kratos.yml > "$RUN/migrate.log" 2>&1 || { cat "$RUN/migrate.log"; exit 1; }
"$KRATOS" serve --dev --watch-courier -c kratos.yml > "$RUN/kratos.log" 2>&1 & PIDS+=($!)
python3 -u receiver.py 23827 > "$RUN/hook.log" 2>&1 & PIDS+=($!)
docker rm -f u33-lab07-ui u33-lab07-mailpit >/dev/null 2>&1
docker run -d --name u33-lab07-mailpit -p 127.0.0.1:23825:1025 -p 127.0.0.1:23826:8025 $MAIL_IMAGE >/dev/null
# The UI container must reach Kratos on the host's 127.0.0.1:23820. Podman: pasta forwards that one port into the
# container (-T). Docker: host networking (the UI then listens on all interfaces; keep the machine's firewall on).
if docker version 2>/dev/null | grep -qi podman; then NET=(--network "pasta:-T,23820" -p 127.0.0.1:23822:23822); else NET=(--network host); fi
docker run -d --name u33-lab07-ui "${NET[@]}" -e PORT=23822 \
  -e KRATOS_PUBLIC_URL=$PUB -e KRATOS_BROWSER_URL=$AUTH \
  -e COOKIE_SECRET=lab07-ui-cookie-secret-0123 -e CSRF_COOKIE_NAME=lab07_ui_csrf \
  -e CSRF_COOKIE_SECRET=lab07-ui-csrf-secret-0123 -e DANGEROUSLY_DISABLE_SECURE_CSRF_COOKIES=true $UI_IMAGE >/dev/null
wait_http $ADM/health/ready; wait_http $MAIL/api/v1/info; wait_http http://127.0.0.1:23822/health/alive
echo "  kratos: GET /version on the admin port says $(curl -s $ADM/version), $(grep -o 'Successfully applied migrations' "$RUN/migrate.log")"
echo "  mailpit $(curl -s $MAIL/api/v1/info | j 'print(d["Version"])'), reference UI image $UI_IMAGE (package $(docker exec u33-lab07-ui node -p 'require("./package.json").version'))"
mkdir -p "$RUN/chrome"
google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PWD/$RUN/chrome" \
  --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP auth.example.com 127.0.0.1" \
  --remote-debugging-port=23824 about:blank > /dev/null 2>&1 & PIDS+=($!)
wait_http http://127.0.0.1:23824/json/version
echo "  $(google-chrome --version), node $(node --version) as the test driver"

node browser.mjs 23824 $APP $AUTH $PUB $MAIL "$RUN" || exit 1

whoami() { curl -s -H "Cookie: ory_kratos_session=$(cat "$RUN/$1")" -H 'Accept: application/json' $PUB/sessions/whoami |
  j 'e=d.get("error"); print(f"{e["code"]} {e.get("status")}: {e.get("reason") or e.get("message")}" if e else f"200 active={d["active"]} aal={d["authenticator_assurance_level"]}")'; }
echo
echo "######## Ravi's view: curl against the public and admin APIs"
echo
echo "== 10. Replay the session cookie from step 6 (before recovery)"
echo "  whoami: $(whoami session-before-recovery)"
echo "  whoami with the recovery session: $(whoami session-after-recovery)"
echo
echo "== 11. The identity as the admin API sees it"
ID=$(curl -s "$ADM/admin/identities?credentials_identifier=asha@example.com" | j 'print(d[0]["id"])')
curl -s "$ADM/admin/identities/$ID" | j '
print("  id", d["id"][:8] + "...", "state", d["state"], "schema", d["schema_id"], "traits", json.dumps(d["traits"], sort_keys=True))
print("  verifiable_addresses", [(a["value"], a["status"], a["verified"]) for a in d["verifiable_addresses"]])
print("  recovery_addresses", [a["value"] for a in d["recovery_addresses"]])
print("  credentials", {k: [i if "@" in i else i[:8] + "... (the identity ID)" for i in v["identifiers"]] for k, v in sorted(d["credentials"].items())})
print("  credential config included by default:", any("config" in v for v in d["credentials"].values()))'
curl -s "$ADM/admin/identities/$ID?include_credential=password&include_credential=totp" | j '
p = d["credentials"]["password"]["config"]["hashed_password"]
print("  with include_credential=password: hashed_password", p[:7] + "... (" + str(len(p)) + " characters, bcrypt cost " + p[4:6] + ")")
print("  with include_credential=totp: config keys", sorted(d["credentials"]["totp"]["config"]))'
echo
echo "== 12. Asha's sessions"
curl -s "$ADM/admin/identities/$ID/sessions" | j '
for s in sorted(d, key=lambda s: s["authenticated_at"]):
    print("  session", s["id"][:8] + "...", "active", s["active"], "aal", s["authenticator_assurance_level"],
          "methods", "+".join(m["method"] for m in s["authentication_methods"]), "devices", len(s.get("devices") or []))'
echo
echo "== 13. What the courier sent, and what the web hook received"
curl -s "$ADM/admin/courier/messages" | j '
for m in sorted(d, key=lambda m: m["created_at"]):
    print("  courier:", m["status"], m["template_type"], "to", m["recipient"], "send_count", m["send_count"])'
curl -s "$MAIL/api/v1/messages" | j '
import re
for m in reversed(d["messages"]):
    print("  mailpit:", re.sub(r"[0-9]{6}", "<code>", m["Subject"]), "| from", m["From"]["Address"])'
sed -E 's/"identity_id": "([0-9a-f]{8})[0-9a-f-]+"/"identity_id": "\1..."/; s/^/  /' "$RUN/hook.log"
echo
echo "== 14. Log Asha out everywhere: DELETE /admin/identities/{id}/sessions"
curl -s -o /dev/null -w "  DELETE: HTTP %{http_code}\n" -X DELETE "$ADM/admin/identities/$ID/sessions"
echo "  whoami with the browser's current session: $(whoami session-final)"
echo "  active sessions left: $(curl -s "$ADM/admin/identities/$ID/sessions?active=true" | j 'print(len(d))')"
echo
echo "== 15. What Kratos logged about the hook and the courier"
python3 - "$RUN/kratos.log" <<'EOF'
import json, sys, re
seen = set()
for line in open(sys.argv[1]):
    try:
        d = json.loads(line)
    except ValueError:
        continue
    m = d.get("msg", "")
    if any(k in m.lower() for k in ("web hook", "webhook", "courier sent", "dispatch")) and m not in seen:
        seen.add(m)
        print(f"  level={d.get('level')} msg={m!r}")
EOF
```

The one non-obvious part is networking for the UI container. The container must call Kratos's public API at `127.0.0.1:23820` on the host, but inside a container `127.0.0.1` is the container itself. With Podman, `--network pasta:-T,23820` forwards that one host port into the container. With Docker, host networking does the same, at the price that the UI listens on all interfaces.

## Step 3: run it

```bash
cd demos/06-labs/lab-07-kratos
./run.sh
```

Output (Kratos v26.2.0 built from source, Mailpit v1.33.1, reference UI image `v26.2.0` (package 0.23.10), Podman 5.4.2, Google Chrome 148.0.7778.178, Node v26.2.0, captured 2026-11-29):

```text
== 0. Start Kratos (native), the hook receiver, Mailpit and the reference UI (containers)
  kratos: GET /version on the admin port says {"version":"master"}, Successfully applied migrations
  mailpit v1.33.1, reference UI image docker.io/oryd/kratos-selfservice-ui-node:v26.2.0 (package 0.23.10)
  Google Chrome 148.0.7778.178 , node v26.2.0 as the test driver

== 1. Registration: email first, then a password that is in a public breach corpus
  GET  http://app.example.com:23822/registration -> 303
  GET  http://auth.example.com:23820/self-service/registration/browser? -> 303
  GET  http://app.example.com:23822/registration?flow=<id> -> 200
  (browser submits the form fields csrf_token, traits.email, traits.name, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/registration?flow=<id> -> 303
  GET  http://app.example.com:23822/registration?flow=<id> -> 200
  (browser submits the form fields csrf_token, traits.email, traits.name, password, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/registration?flow=<id> -> 302
  GET  http://app.example.com:23822/registration?flow=<id> -> 200
  page shows: 4000034 The password has been found in data breaches and must no longer be used.

== 2. The same form with a passphrase that is not in the corpus
  (browser submits the form fields csrf_token, traits.email, traits.name, password, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/registration?flow=<id> -> 303
  GET  http://app.example.com:23822/verification?flow=<id> -> 200
  landed on http://app.example.com:23822/verification?flow=<id>
  page shows: 1080003 An email containing a verification code has been sent to the email address you provided. If you have not received an email, check the spelling of the address and make sure to use the address you registered with.
  whoami: 200 aal=aal1 methods=password verified=false expires_in=24h

== 3. Verification: the six-digit code from the email
  mailpit: "Use code <code> to verify your account" to asha@example.com, code found in the text body
  (browser submits the form fields csrf_token, method, code -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/verification?flow=<id> -> 303
  GET  http://app.example.com:23822/verification?flow=<id> -> 200
  page shows: 1080002 You successfully verified your email address.
  whoami: 200 aal=aal1 methods=password verified=true expires_in=24h
  cookie csrf_token_bdd1b9ba47a253c domain=.example.com     httpOnly=true secure=false sameSite=Lax expires in 8760h
  cookie ory_kratos_session         domain=.example.com     httpOnly=true secure=false sameSite=Lax expires in 24h

== 4. Settings: add an authenticator app (TOTP)
  GET  http://app.example.com:23822/settings -> 303
  GET  http://auth.example.com:23820/self-service/settings/browser?return_to= -> 303
  GET  http://app.example.com:23822/settings?flow=<id> -> 200
  page shows a QR code: true, and the secret as text (32 characters, base32)
  (browser submits the form fields csrf_token, totp_code, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/settings?flow=<id> -> 303
  GET  http://app.example.com:23822/settings?flow=<id> -> 200
  page shows: 1050001 Your changes have been saved!
  whoami: 200 aal=aal2 methods=password+totp verified=true expires_in=24h

== 5. Log out
  GET  http://auth.example.com:23820/self-service/logout?token=<token> -> 303
  GET  http://app.example.com:23822/login -> 303
  GET  http://auth.example.com:23820/self-service/login/browser?aal=&refresh=&return_to=&organization=&via= -> 303
  GET  http://app.example.com:23822/login?flow=<id> -> 200
  landed on http://app.example.com:23822/login?flow=<id>
  whoami: no ory_kratos_session cookie

== 6. Log in: password first, then Kratos asks for the second factor
  GET  http://app.example.com:23822/login -> 303
  GET  http://auth.example.com:23820/self-service/login/browser?aal=&refresh=&return_to=&organization=&via= -> 303
  GET  http://app.example.com:23822/login?flow=<id> -> 200
  (browser submits the form fields csrf_token, identifier, password, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/login?flow=<id> -> 303
  GET  http://auth.example.com:23820/self-service/login/browser?aal=aal2 -> 303
  GET  http://app.example.com:23822/login?flow=<id> -> 200
  landed on http://app.example.com:23822/login?flow=<id>
  page shows: 1010004 Please complete the second authentication challenge.
  (browser submits the form fields csrf_token, totp_code, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/login?flow=<id> -> 303
  GET  http://app.example.com:23822/ -> 303
  GET  http://app.example.com:23822/welcome -> 200
  landed on http://app.example.com:23822/welcome
  whoami: 200 aal=aal2 methods=password+totp verified=true expires_in=24h

== 7. Recovery in a second browser profile (Asha forgot her password; she still has her phone)
  GET  http://app.example.com:23822/recovery -> 303
  GET  http://auth.example.com:23820/self-service/recovery/browser?return_to= -> 303
  GET  http://app.example.com:23822/recovery?flow=<id> -> 200
  (browser submits the form fields csrf_token, email, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/recovery?flow=<id> -> 303
  GET  http://app.example.com:23822/recovery?flow=<id> -> 200
  page shows: 1060003 An email containing a recovery code has been sent to the email address you provided. If you have not received an email, check the spelling of the address and make sure to use the address you registered with.
  mailpit: "Use code <code> to recover access to your account" to asha@example.com, code found in the text body
  (browser submits the form fields csrf_token, method, code -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/recovery?flow=<id> -> 303
  GET  http://app.example.com:23822/settings?flow=<id> -> 302
  GET  http://auth.example.com:23820/self-service/login/browser?aal=aal2&return_to=http%3A%2F%2Fapp.example.com%3A23822%2Fsettings%3Fflow%3D<id> -> 303
  GET  http://app.example.com:23822/login?flow=<id> -> 200
  landed on http://app.example.com:23822/login?flow=<id>
  page shows: 1010004 Please complete the second authentication challenge.
  whoami: 403 session_aal2_required An active session was found but it does not fulfill the requested Authenticator Assurance Level. Please verify yourself with a second factor to resolve this issue.
  (browser submits the form fields csrf_token, totp_code, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/login?flow=<id> -> 303
  GET  http://app.example.com:23822/settings?flow=<id> -> 200
  landed on http://app.example.com:23822/settings?flow=<id>

== 8. Settings: set a new password inside the privileged window
  (browser submits the form fields csrf_token, password, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/settings?flow=<id> -> 303
  GET  http://app.example.com:23822/settings?flow=<id> -> 200
  page shows: 1050001 Your changes have been saved!
  whoami: 200 aal=aal2 methods=code_recovery+totp verified=true expires_in=24h

== 9. The old password no longer works, the new one does
  GET  http://app.example.com:23822/login -> 303
  GET  http://auth.example.com:23820/self-service/login/browser?aal=&refresh=&return_to=&organization=&via= -> 303
  GET  http://app.example.com:23822/login?flow=<id> -> 200
  (browser submits the form fields csrf_token, identifier, password, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/login?flow=<id> -> 303
  GET  http://app.example.com:23822/login?flow=<id> -> 200
  page shows: 4000006 The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.
  (browser submits the form fields csrf_token, identifier, password, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/login?flow=<id> -> 303
  GET  http://auth.example.com:23820/self-service/login/browser?aal=aal2 -> 303
  GET  http://app.example.com:23822/login?flow=<id> -> 200
  (browser submits the form fields csrf_token, totp_code, method -> auth.example.com:23820)
  POST http://auth.example.com:23820/self-service/login?flow=<id> -> 303
  GET  http://app.example.com:23822/ -> 303
  GET  http://app.example.com:23822/welcome -> 200
  landed on http://app.example.com:23822/welcome
  whoami: 200 aal=aal2 methods=password+totp verified=true expires_in=24h

######## Ravi's view: curl against the public and admin APIs

== 10. Replay the session cookie from step 6 (before recovery)
  whoami: 401 Unauthorized: No valid session credentials found in the request.
  whoami with the recovery session: 200 active=True aal=aal2

== 11. The identity as the admin API sees it
  id 4e291781... state active schema person traits {"email": "asha@example.com", "name": "Asha"}
  verifiable_addresses [('asha@example.com', 'completed', True)]
  recovery_addresses ['asha@example.com']
  credentials {'password': ['asha@example.com'], 'totp': ['4e291781... (the identity ID)']}
  credential config included by default: False
  with include_credential=password: hashed_password $2a$12$... (60 characters, bcrypt cost 12)
  with include_credential=totp: config keys ['totp_url']

== 12. Asha's sessions
  session c69dd766... active False aal aal2 methods password+totp devices 1
  session b196b6e9... active False aal aal2 methods password+totp devices 1
  session bd768ef4... active True aal aal2 methods code_recovery+totp devices 1
  session ec731e18... active True aal aal2 methods password+totp devices 1

== 13. What the courier sent, and what the web hook received
  courier: sent verification_code_valid to asha@example.com send_count 1
  courier: sent recovery_code_valid to asha@example.com send_count 1
  mailpit: Use code <code> to verify your account | from no-reply@auth.example.com
  mailpit: Use code <code> to recover access to your account | from no-reply@auth.example.com
  [hook] POST /registered X-Hook-Key=ok body={"email": "asha@example.com", "flow_type": "browser", "identity_id": "4e291781...", "schema": "person"}

== 14. Log Asha out everywhere: DELETE /admin/identities/{id}/sessions
  DELETE: HTTP 204
  whoami with the browser's current session: 401 Unauthorized: No valid session credentials found in the request.
  active sessions left: 0

== 15. What Kratos logged about the hook and the courier
  level=info msg='Dispatching webhook'
  level=info msg='Webhook request succeeded'
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

A second run produced the same steps, redirects, status codes, messages and counts. Only the random values differ (flow and identity IDs, which the driver replaces with `<id>`, codes, session IDs and the totp credential identifier).

## Reading the output

### Step 0: versions

Kratos answers `{"version":"master"}` on `/version` because the binary used for this capture was built from the `v26.2.0` tag without setting the version string at link time; the code is v26.2.0, and `demos/build-ory.sh` now sets it. The container images and the reference UI report their own versions.

### Steps 1 and 2: registration

- The UI first redirects the browser to Kratos (`/self-service/registration/browser`), which creates a flow and redirects back with `?flow=<id>`. The form posts go to Kratos directly (`-> auth.example.com:23820`), never through the UI.
- The reference UI asks for the email first (`method=profile`) and the password on a second screen (`method=password`): two posts to the same flow.
- `password123456` was refused with message `4000034`, "The password has been found in data breaches and must no longer be used." Kratos sent the first five hex characters of the password's SHA-1 to the Have I Been Pwned range API and found the rest of the hash in the reply ([[05 - Passwords Done Right]]). The browser is sent back to the UI with the same flow ID, and the UI re-renders the form with the message. Note the status: Kratos's registration error handler redirects with `302` (`WriteFlowError` in `selfservice/flow/registration/error.go`), while the login error handler uses `303` (step 9). For a `POST` both make the browser follow with a `GET`, so the difference is cosmetic, but do not write tests that expect one specific code for every flow.
- The second password passed. Kratos ran the three hooks in order: the web hook (seen in step 13), `session` (Asha is logged in at `aal1`, `whoami` says `verified=false`), and `show_verification_ui` (the browser lands on `/verification`, message `1080003`).

### Step 3: verification

The code arrived in Mailpit as "Use code <code> to verify your account". Posting it marked the address verified (`1080002`, and `whoami` now says `verified=true`). The cookies are `ory_kratos_session`, `HttpOnly`, `SameSite=Lax`, for `.example.com`, expiring in 24 hours (persistent, because `session.cookie.persistent` defaults to true), and `csrf_token_<hash>`, Kratos's anti-CSRF cookie, expiring in a year ([[06 - CSRF]]). Neither is `Secure` here only because of `--dev`.

### Step 4: adding TOTP

The settings page showed a QR code and the same secret as 32 base32 characters. The driver computed the current six-digit code from it, exactly as a phone app would, and Kratos accepted it (`1050001`). The same session is now `aal=aal2` with methods `password+totp`: enrolling a factor counts as using it.

### Steps 5 and 6: logout and two-step login

- Logout is a `GET` of `/self-service/logout?token=…`. The token is a logout token the UI fetched from Kratos for this session, which is what protects the link against logout CSRF ([[03 - Self-Service Flows Explained]]). The session cookie is gone afterwards.
- The password login answered `303` to `/self-service/login/browser?aal=aal2`: Kratos noticed Asha has a second factor and opened a second login flow asking for it (`1010004`, "Please complete the second authentication challenge"). After the TOTP code, the session is `aal2` again with `password+totp`.

### Steps 7 and 8: recovery cannot skip the second factor

- In a fresh profile (cookies cleared), Asha asked for recovery and got a code by email ("Use code <code> to recover access to your account"). Posting it logged her in with method `code_recovery` and sent her to settings.
- Settings requires `highest_available` AAL, so she was bounced at once to `login?aal=aal2&return_to=…settings…`: when the UI fetched the settings flow, Kratos refused it for this `aal1` session and named the `aal2` login URL to go to, and the UI redirected there (the `302` from `app.example.com`), and `whoami` at that moment answered `403 session_aal2_required`. Only after the TOTP code did she reach the settings page.
- This is the important property: someone who controls Asha's mailbox but not her phone gets a session that cannot do anything (`whoami` refuses it) and cannot change the password. With `required_aal: aal1` on settings, email access alone would have been enough to take the account over.
- The new password was saved; the session is `aal2` with methods `code_recovery+totp`.

### Step 9: old password refused

The old password produced the generic `4000006` message, which does not reveal whether the account exists ([[01 - Threat Model - Password Authentication]] covers the timing side, where Kratos v26.2.0 does leak it). The new password plus TOTP logged her in.

### Step 10: recovery revoked the old session

The session cookie saved in step 6, before recovery, now gets `401` from `whoami`. That is the `revoke_active_sessions` hook: whoever had Asha's old session (Mallory, in the scenario that made Asha recover) lost it. The recovery session itself survives.

### Steps 11 and 12: the identity and its sessions

- The identity has `state active`, both traits, a verified address with status `completed`, a recovery address, and two credentials: `password` (identifier: the email) and `totp` (identifier: the identity ID).
- Credential secrets are not included by default. With `include_credential=password`, the admin API returns the bcrypt hash (`$2a$12$…`, cost 12, 60 characters); with `include_credential=totp`, the TOTP configuration, whose `totp_url` contains the shared secret. Anyone who can reach the admin API can export every hash and every TOTP secret.
- Four sessions exist: the registration session (logged out in step 5), the step 6 session (revoked by recovery), the recovery session (still active: clearing cookies in the browser does not end a session on the server) and the final login (active).

### Steps 13 to 15: courier, hook, log out everywhere

- The courier sent two messages, `verification_code_valid` and `recovery_code_valid`, both `sent` on the first attempt; Mailpit shows the same two.
- The receiver got one call, `POST /registered` with the correct key and the Jsonnet body. It was called once, for the password registration only, because the hook is under `after.password`.
- `DELETE /admin/identities/{id}/sessions` revoked every session at once. The browser's current session cookie got `401` immediately afterwards, and the count of active sessions is zero. Unlike a JWT access token ([[Lab 06 - Decoding and Validating Tokens]], case C9), a Kratos session dies the moment the server says so.
- Kratos's own log shows the web hook dispatch and its success.

## Expected browser behaviour

Run the stack and use a visible browser instead of the driver. Start everything with `run.sh` minus the last part, or by hand with the same commands, then:

```bash
google-chrome --user-data-dir="$(mktemp -d)" \
  --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP auth.example.com 127.0.0.1" http://app.example.com:23822/
```

- **Address bar.** Every page is on `app.example.com:23822` with `?flow=<id>`; the brief hops to `auth.example.com:23820` happen during redirects and form posts and are visible only in DevTools (Network tab, "Preserve log").
- **Network tab.** Each form submission is a `POST` to `auth.example.com:23820/self-service/<flow>?flow=<id>` with form fields including `csrf_token`, followed by a `303` (or `302` for registration errors) back to the UI.
- **Application tab, Cookies.** `ory_kratos_session` and `csrf_token_<hash>` for `.example.com`, both `HttpOnly`; the UI's own `lab07_ui_csrf` cookie for `app.example.com`.
- **Mailpit.** `http://127.0.0.1:23826/` shows the verification and recovery emails as Asha would see them.
- **Authenticator app.** Scan the QR code on the settings page with a real authenticator app; the codes it shows are accepted, because the driver computes the same RFC 6238 values.
- **Recovery.** After entering the recovery code you land on the second-factor login page, not on settings, exactly as step 7 printed.

[[01 - Browser DevTools for Identity]] covers these panels.

## How to verify success

- [ ] `./run.sh` ends with step 15 and matches the captured output apart from IDs and codes.
- [ ] Step 7 shows the bounce to `login?aal=aal2` and `whoami: 403 … session_aal2_required` before the TOTP code.
- [ ] Step 10 shows `401` for the pre-recovery session and `200` for the recovery session.
- [ ] Step 14 shows `401` for the final session after the admin `DELETE`.
- [ ] You can name, for each hook and each `required_aal` setting, which step of the output depends on it.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `timeout waiting for http://127.0.0.1:23822/health/alive` | The UI container cannot start or cannot bind the port | `docker logs u33-lab07-ui`; with Podman check `DOCKER_HOST`; free port 23822 |
| The UI shows a 500 page with `ECONNREFUSED 127.0.0.1:23820` | The container cannot reach Kratos on the host | Podman: keep `--network pasta:-T,23820`; Docker: `--network host` |
| The browser loops between UI and Kratos, or every form says the CSRF token is invalid | The cookie domain does not cover both hosts, or you browsed to `127.0.0.1` instead of the `example.com` names | Keep `cookies.domain: example.com` and always use `app.example.com` and `auth.example.com` with `--host-resolver-rules` |
| `return_to` or redirect errors mentioning "not allowed" | The URL is not under `selfservice.allowed_return_urls` | Add it. Remember the match is scheme plus exact host plus a plain string prefix on the path, with no path normalisation ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) |
| No email in Mailpit | Kratos started without `--watch-courier`, or SMTP points elsewhere | Run `serve --watch-courier` (or a separate `kratos courier watch`); check `courier.smtp.connection_uri`; `GET /admin/courier/messages` shows the status |
| TOTP code rejected | Clock skew, or a code typed after its window (one 30-second step either side) has passed. Reuse is not the cause: Kratos v26.2.0 accepts the same code again ([[06 - MFA, TOTP and Recovery]]) | Sync the clock (NTP); wait for the next code |
| Step 1 accepts `password123456` | No network access to the breach API, and `ignore_network_errors` defaults to true | Expected offline; set `ignore_network_errors: false` to fail closed instead |
| Kratos refuses to start: cipher secret | `secrets.cipher` must be exactly 32 characters | Use a 32-character value |
| `docker: Error ... name is already in use` | You started the containers by hand (for example for the browser section) and an earlier container with that name still exists; `run.sh` itself removes them before starting | `docker rm -f u33-lab07-ui u33-lab07-mailpit` |

## Cleanup

`run.sh` stops Kratos, the receiver and Chrome, removes both containers, and deletes the SQLite database and its temporary directory on exit. If a run was interrupted:

```bash
docker rm -f u33-lab07-ui u33-lab07-mailpit
rm -rf tmp.* kratos.sqlite*
```

The two images stay in your local image store for later labs; `docker rmi` them if you need the space.

## Extension exercises

1. **Native app flows.** Repeat registration, login and the aal2 step with the API flows (`/self-service/login/api`) using curl only. Compare the `ory_st_…` session token with the browser cookie, and confirm `whoami` accepts it in the `X-Session-Token` header ([[05 - Sessions, Cookies and Tokens in Kratos]]).
2. **Backup codes.** In settings, generate lookup secrets (backup codes), then log in using one instead of TOTP. Use the same code twice and record what Kratos answers.
3. **Recovery without the second factor.** Change `settings.required_aal` to `aal1` and rerun. Show that step 7 now lands directly on settings with an `aal1` session, and write one paragraph on what that means for an attacker who controls Asha's mailbox.
4. **A blocking web hook.** Change the hook to `response: { parse: true }` and make `receiver.py` return `400` with a Kratos error body for emails ending in `@test.example`. Register such an address and capture the message the UI shows ([[09 - Hooks, Webhooks and Customization]]).
5. **Postgres.** Replace SQLite with the Compose Postgres from [[14 - Running and Debugging Kratos]] and run the lab unchanged; then inspect the `identities`, `identity_credentials` and `sessions` tables ([[12 - Kratos Persistence and Database Model]]).
6. **HTTPS.** Put a TLS-terminating proxy in front of Kratos and the UI, drop `--dev`, and confirm the cookies become `Secure`.
7. **Your own UI.** Swap the reference UI for the Go UI from [[13 - Building a Frontend for Kratos]] and make the driver pass against it.

## Key takeaways

- Kratos owns credentials, sessions and flows; your UI only renders flow JSON and lets the browser post to Kratos. The UI never sees a password hash or a session secret.
- One configuration file decides the behaviour: hooks after registration and recovery, which methods exist, and which AAL each place requires.
- `required_aal: highest_available` on settings and `whoami` is what makes a second factor real. With it, recovery by email gets a session that can do nothing until the second factor is used.
- Recovery should end other sessions (`revoke_active_sessions`), and the admin API can end all of them at once; a Kratos session stops working immediately when revoked.
- The admin API is fully privileged and unauthenticated: it exports bcrypt hashes and TOTP secrets on request. It belongs on a private network only.
- Validation errors on browser flows come back as redirects to the same flow with message IDs; your UI renders them and never needs to interpret raw errors.
- Closing a browser or clearing cookies does not end a server session; logout or revocation does.

## Common misconceptions

- **"The UI handles the login."** The UI renders the form; the browser posts it to Kratos, and Kratos sets the cookie (steps 1 to 9).
- **"Password recovery is a way around MFA."** Only if you configure it so. Step 7 shows the default (`highest_available`) forcing the second factor.
- **"Logging out in one browser logs out everywhere."** Step 12 shows the recovery session still active after the browser cleared its cookies; step 14's admin call is what ends everything.
- **"The admin API is fine on the cluster network because it only reads."** It writes, deletes and exports secrets (step 11), with no authentication.
- **"A breached-password check needs to send the password."** It sends five hex characters of a SHA-1 hash (step 1).
- **"Kratos sessions expire when the user is idle."** Kratos has only an absolute lifetime (24 hours by default); there is no idle timeout.

## Self-check questions

1. Which three hooks ran after Asha's password registration, in which order, and what visible effect did each have in the output?
2. Why did the password login in step 6 redirect to `/self-service/login/browser?aal=aal2` instead of to the welcome page?
3. In step 7, Asha's recovery code logged her in. Why could she not change the password straight away, and which setting causes that?
4. Which output line proves that recovery revoked the old session, and which proves that it did not revoke the recovery session itself?
5. What two pieces of secret material did the admin API return in step 11, and what could an attacker on the admin port do with each?
6. Why does the driver wait for a new 30-second window before submitting each TOTP code?

> [!success]- Answers
> 1. `web_hook` (the receiver's `POST /registered` line in step 13), `session` (step 2's `whoami: 200 aal=aal1`) and `show_verification_ui` (step 2 landed on `/verification?flow=<id>` with message `1080003`).
> 2. Asha has a TOTP credential, so a password-only login reaches `aal1` while `highest_available` is `aal2`. Kratos starts a second login flow at `aal2` to collect the second factor.
> 3. Settings requires `highest_available` AAL (`selfservice.flows.settings.required_aal`), and a recovery session is `aal1`. Kratos redirected to the `aal2` login first; `whoami` also refused the session with `session_aal2_required` because of `session.whoami.required_aal`.
> 4. Step 10: `whoami: 401 …` for the cookie saved in step 6, and `whoami with the recovery session: 200 active=True aal=aal2`.
> 5. The bcrypt password hash (crack it offline, or import it elsewhere) and the TOTP configuration including the shared secret (generate valid second-factor codes forever). Combined, they defeat both factors without touching the user.
> 6. A TOTP code belongs to one 30-second window. Submitting a code from a window that has not been used yet, and not in the last 3 seconds of a window, keeps the run independent of clock edges and of whether the server accepts a code a second time (the lab does not test that; exercise 2 of the extension list tests the equivalent for backup codes).

## Exercises

1. Draw the session table (ID prefix, AAL, methods, active) after steps 2, 4, 6, 8 and 14 from the output.
2. Make `receiver.py` sleep for 10 seconds and register a second user. Does registration slow down? Explain with `response.ignore`.
3. Change `privileged_session_max_age` to `10s`, log in, wait 15 seconds and try to change the password. Capture what Kratos asks for.
4. Write the Kratos configuration change and the operational runbook entry for "Asha lost her phone and her backup codes": who may remove her TOTP credential, through which API, and what must be verified first.

## What changed in your mental model?

Before: an identity system is a login page and a user table. After: it is a set of flows with explicit states, each one a short-lived object that the browser, the UI and Kratos pass around by ID, with policy (hooks and assurance levels) applied at the transitions. The session is a server-side record whose assurance level changes as factors are used, and the most important security properties (recovery cannot bypass MFA, a recovered account sheds old sessions, revocation is immediate) come from a few lines of configuration that are easy to get wrong. The admin API is the master key to all of it.

## Can you explain this to a teammate?

A teammate asks: "If someone steals Asha's email password, can they take over her account through 'forgot password'?" In two minutes, using steps 7, 8 and 10 of the output, explain what they can and cannot do with this configuration, and which single setting would change the answer.

## Red-team this design

> A startup deploys Kratos with password and TOTP enabled, `selfservice.flows.settings.required_aal: aal1` "so that users who lose their phone can still recover", no `revoke_active_sessions` hook, `session.lifespan: 720h`, and the admin API published on the same ingress as the public API under `/admin` so the support team's dashboard can reach it. The UI is on `app.example.com`, Kratos on `auth.example.com`, cookie domain `example.com`, and the marketing site on `www.example.com` runs a third-party analytics script.

What can go wrong?

> [!success]- Discussion
> - **Settings at `aal1`:** anyone with Asha's mailbox recovers, lands in settings at `aal1`, removes TOTP and sets a new password. MFA is decorative. Keep `highest_available` and handle lost phones with backup codes and a verified support process.
> - **No `revoke_active_sessions`:** an attacker's existing session survives Asha's recovery, for up to 720 hours. Add the hook, and shorten the lifespan.
> - **Admin API on the public ingress:** anyone on the internet can list identities, export bcrypt hashes and TOTP secrets, create sessions and delete users. Keep it on a private network behind an authenticating proxy for the dashboard ([[10 - Admin APIs and Identity Management]]).
> - **Cookie domain `example.com` with a third-party script on `www`:** the session cookie is `HttpOnly`, so the script cannot read it, but any XSS or compromised script on any `example.com` host can make credentialed requests to `auth.example.com` within the `SameSite=Lax` rules, and a compromised subdomain can set cookies for the whole domain (cookie tossing). Put identity on hosts you fully control, or use a dedicated registrable domain ([[03 - Cookies in Depth]]).
> - **720-hour sessions without an idle timeout:** a stolen session cookie is good for a month. Use a short `session.lifespan` and re-authentication for sensitive actions.

## Common interview and system-design question

*"Design account recovery for a consumer app that supports MFA."* A strong answer separates verification of the recovery channel (a short-lived, single-use code to a verified address, rate-limited, with a response that does not reveal whether the account exists) from regaining full access (the recovered session must still satisfy the highest available assurance level before changing credentials or factors). It covers backup codes for lost devices, a human support path with strong identity verification and a waiting period, notification to all verified channels when credentials change, revoking all other sessions after recovery, logging and alerting on recovery events, and keeping the admin tooling that can bypass all of this on a private, audited path. Strong candidates mention that email is often the weakest link, why SMS is discouraged, and how Kratos expresses each piece (`code` method, `revoke_active_sessions`, `required_aal`, lookup secrets, the admin API) ([[06 - Recovery and Verification]], [[08 - MFA, Passkeys and Step-Up in Kratos]]).

## What to build next

Do [[Lab 08 - Hydra Authorization Code with PKCE]], which adds the other half of the Ory stack: Hydra issuing OAuth 2.0 and OpenID Connect tokens. [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] then joins the two, so that this lab's Kratos login becomes the login for every OAuth client. For production concerns, read [[14 - Running and Debugging Kratos]] and [[10 - Databases, Migrations and Backups]].

**Next:** [[Lab 08 - Hydra Authorization Code with PKCE]]
