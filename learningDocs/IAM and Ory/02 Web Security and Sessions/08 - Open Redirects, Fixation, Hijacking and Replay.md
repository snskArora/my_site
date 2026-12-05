#iam-ory #web-security #kratos

# Open redirects, fixation, hijacking and replay

> [!abstract] What you will learn
> - Four attack families that keep coming back in identity flows: open redirects, session fixation, session hijacking and replay.
> - Why every login system needs a "where do I send you afterwards" parameter, and how attackers turn it into a phishing link or a code-stealing redirect.
> - How Kratos validates `return_to` and Hydra validates `redirect_uri`, tested against real servers, including two places where Kratos's prefix matching lets more through than you might expect.
> - Why regenerating the session at login defeats fixation, and what Kratos does at login, on `refresh` and on step-up.
> - How stolen sessions and tokens get replayed, and the controls that limit it: short lifetimes, single-use codes, binding and sender-constrained tokens.

## The problem

Identity flows are chains of redirects ([[01 - HTTP for Identity Engineers]]), and every link in the chain carries something valuable: a destination, an authorization code, a session cookie, a token. Each of the four families in this chapter attacks one of those:

| Family | What the attacker abuses | What they get |
|---|---|---|
| Open redirect | A parameter that says where to send the browser next (`return_to`, `redirect_uri`, `next`) | A trusted-looking link that lands on their site; sometimes the authorization code or token that was travelling with the redirect |
| Session fixation | A session identifier the attacker can choose or plant before the victim logs in | The victim's authenticated session, because the attacker already knew its identifier |
| Session hijacking | A session identifier that leaks after login (logs, URLs, malware, network) | The victim's session, used from the attacker's machine |
| Replay | Any credential or message that remains valid when sent again (bearer tokens, codes, signed requests) | Repeated or later use of something captured once |

## Open redirects

Every login page needs to know where to send the user afterwards. Asha clicks "Reports" on `app.example.com`, is not logged in, goes to `auth.example.com/login?return_to=https://app.example.com/reports`, logs in, and lands on the reports page. If the login service redirects to *any* `return_to` value, Mallory can send Asha `https://auth.example.com/login?return_to=https://evil.example/login`. The link is on the real domain with a real certificate, Asha logs in for real, and then she lands on Mallory's copy of the login page saying "session expired, please log in again".

OWASP (the Open Worldwide Application Security Project): "By modifying untrusted URL input to a malicious site, an attacker may successfully launch a phishing scam and steal user credentials. Because the server name in the modified link is identical to the original site, phishing attempts may have a more trustworthy appearance" ([OWASP Unvalidated Redirects and Forwards Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html)).

In OAuth the stakes are higher. The authorization server redirects to the client's `redirect_uri` with the authorization code in the URL. If that redirect can be pointed at Mallory, or at a page on the client that forwards anywhere, the code goes to her. RFC 9700 makes two rules out of this ([§2.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1)):

- "When comparing client redirection URIs against pre-registered URIs, authorization servers MUST utilize exact string matching except for port numbers in localhost redirection URIs of native apps."
- "Clients and authorization servers MUST NOT expose URLs that forward the user's browser to arbitrary URIs obtained from a query parameter (open redirectors) … Open redirectors can enable exfiltration of authorization codes and access tokens."

It also notes that an authorization server can become an open redirector through *registered* URIs: with dynamic client registration, Mallory registers a client whose redirect URI is her phishing site, then sends Asha a deliberately broken authorization request, and the server's error redirect takes Asha to Mallory ([§4.11.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.11.2)).

### How redirect validation goes wrong

Validating a URL with string operations fails in predictable ways:

| Naive check | Bypass |
|---|---|
| "starts with `https://app.example.com`" | `https://app.example.com.evil.example/`, `https://app.example.com@evil.example/` |
| "ends with `example.com`" | `https://evilexample.com/` |
| "contains `example.com`" | `https://evil.example/?example.com` |
| "starts with `/`" (local only) | `//evil.example/` (scheme-relative), `/\evil.example` (browsers treat `\` as `/` in special URLs) |
| Path prefix "starts with `/dashboard`" | `/dashboard-evil`, `/dashboard/../logout` |
| Checking the string, redirecting the browser | Parsers disagree: what your validator calls a path, the browser may call a host (the `https:evil.example` case below) |

OWASP's validation advice addresses exactly this: "Use a maintained URL parser compatible with the redirect API and browser URL interpretation. Compare the parsed scheme, canonical host, and effective port against an explicit allowlist; constrain the path when only specific endpoints are permitted. Reject userinfo and ambiguous input, and redirect using the validated URL rather than transforming it afterward. Do not use raw prefix or suffix matching … A server-side mapping from an approved destination ID remains preferable to accepting arbitrary URLs."

## Session fixation

In a fixation attack Mallory does not steal Asha's session identifier. She *chooses* it. She obtains a session identifier (or makes one up, if the server accepts made-up ones), gets it into Asha's browser (a URL parameter, a cookie tossed from a sibling subdomain as in [[03 - Cookies in Depth]], or a network attacker injecting `Set-Cookie` over plain HTTP), and waits. If Asha logs in and the server upgrades *that same* session to authenticated, Mallory's copy of the identifier is now logged in as Asha.

OWASP distinguishes "permissive" session managers, which accept any identifier the client presents and create a session for it, from "strict" ones that "only accept session ID values that have been previously generated by the web application". The fix is the same in both cases: "The session ID must be renewed or regenerated by the web application after any privilege level change within the associated user session. The most common scenario where the session ID regeneration is mandatory is during the authentication process … Common scenarios to consider include; password changes, permission changes, or switching from a regular user role to an administrator role" ([OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)).

A close relative is **session donation** (a form of login cross-site request forgery, CSRF, [[06 - CSRF]]): Mallory plants *her own valid, logged-in* session in Asha's browser. Nothing is fixed; Asha is simply using Mallory's account without noticing. Regenerating the session at login does not help if Asha never logs in. Host-only `__Host-` cookies, which a sibling subdomain cannot overwrite, do.

## Session hijacking

Hijacking means a session identifier that was issued properly leaks afterwards and is used by someone else. The leak paths in practice:

- **Infostealer malware** on the user's machine copying cookie databases and tokens from disk. No web-layer control prevents it; only binding the session to the device makes the copy useless.
- **Tokens in URLs**, which end up in browser history, server and proxy logs, analytics and the `Referer` header ([[01 - HTTP for Identity Engineers]]).
- **Logs and error reports** that include `Cookie` or `Authorization` headers (Kratos's CSRF failure log, [[06 - CSRF]]).
- **Cross-site scripting (XSS)** reading anything not `HttpOnly` ([[07 - XSS, Clickjacking and CSP]]).
- **Plain HTTP** anywhere in the path, including internal hops and missing HTTP Strict Transport Security (HSTS) ([[01 - HTTP for Identity Engineers]]).

Controls fall into three groups. **Reduce the value of a stolen session**: short idle and absolute lifetimes, reauthentication for sensitive actions ([[05 - Session Lifetimes, Reauthentication and Step-Up]]). **Detect use from elsewhere**: OWASP recommends binding "the session ID to other user or client properties, such as the client IP address, User-Agent, or client-based digital certificate", treating changes as signals rather than hard rules, because mobile users change IP addresses constantly and User-Agent strings are trivially copied. **Bind the session to the device**: cryptographic binding means a copied cookie alone is useless.

> [!question] Verify against current documentation
> Device Bound Session Credentials (DBSC) is a browser proposal in which the browser holds a private key, ideally in hardware, and periodically proves possession of it to refresh short-lived session cookies, so a stolen cookie expires quickly and cannot be refreshed elsewhere. Its standardisation and browser support are changing; check current status before designing around it.

## Replay

Replay is using a captured credential or message again. Anything that works for whoever presents it, called a **bearer** credential, can be replayed: session cookies, Kratos session tokens, OAuth access and refresh tokens, API keys. RFC 6750 defines bearer tokens in exactly those terms: "Any party in possession of a bearer token (a 'bearer') can use it to get access to the associated resources (without demonstrating possession of a cryptographic key)" ([RFC 6750, Abstract](https://www.rfc-editor.org/rfc/rfc6750)).

Controls against replay:

- **Single use.** Authorization codes must be used once. When fosite, the OAuth engine inside Hydra, sees a code used a second time, it revokes "all refresh and access tokens associated with this request" (`fosite/handler/oauth2/flow_authorize_code_token.go`, v26.2.0), because a second use means one of the two users was an attacker.
- **Short lifetimes**, so a replayed token works only briefly.
- **Refresh token rotation**, so a replayed refresh token is detected when the legitimate client and the attacker both use it ([[05 - Refresh Tokens and Rotation]]).
- **Nonces and timestamps** in signed messages, such as the OpenID Connect (OIDC) `nonce`, SAML (Security Assertion Markup Language) assertion IDs and `jti` claims, checked against a replay cache.
- **Sender-constrained tokens**: the token is only accepted alongside proof of a private key held by the legitimate client. RFC 9700: "Authorization and resource servers SHOULD use mechanisms for sender-constraining access tokens, such as mutual TLS for OAuth 2.0 [RFC8705] or OAuth 2.0 Demonstrating Proof of Possession (DPoP) [RFC9449] … to prevent misuse of stolen and leaked access tokens", and refresh tokens for public clients "MUST be sender-constrained or use refresh token rotation" ([§2.2](https://www.rfc-editor.org/rfc/rfc9700#section-2.2)). See [[04 - Sender-Constrained Tokens - DPoP and mTLS]].

## Seeing it: Kratos and Hydra under test

The demo runs Kratos and Hydra, both built from the v26.2.0 tag, with in-memory databases, and asks four questions:

1. **Fixation.** If Mallory plants a cookie value of her choosing in Asha's browser and Asha then logs in, does the planted value survive?
2. **Session renewal.** Does every login produce a new session token, and what happens on a `refresh=true` login?
3. **`return_to`.** Which destinations does Kratos accept with the allow-list `https://app.example.com/dashboard` and `https://*.example.com/`, and what exactly does it put in the `Location` header?
4. **`redirect_uri`.** Which redirect URIs does Hydra accept for a client registered with `https://app.example.com/callback` and `http://127.0.0.1/callback`?

For the accepted `Location` values that look surprising, a small page in headless Chrome resolves them with the browser's own URL parser, against an HTTPS and an HTTP base. The Fetch standard specifies that the browser handles a redirect by "parsing location with response's URL" ([Fetch: location URL](https://fetch.spec.whatwg.org/#concept-response-location-url)), so the parser in `new URL(location, base)` gives the same destination a real redirect would.

`kratos.yml`:

```yaml
dsn: memory
serve:
  public:
    base_url: https://auth.example.com/
    host: 127.0.0.1
    port: 9420
  admin:
    host: 127.0.0.1
    port: 9421
identity:
  default_schema_id: default
  schemas:
    - id: default
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: https://app.example.com/
  allowed_return_urls:
    - https://app.example.com/dashboard
    - https://*.example.com/
  flows:
    login:
      ui_url: https://auth.example.com/login
    error:
      ui_url: https://auth.example.com/error
  methods:
    password:
      enabled: true
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log:
  level: error
```

`run.sh` (Kratos: fixation, session renewal and `return_to`), reading the values to test from `return_to.txt`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
BIN=${ORY_BIN:-../../bin}
PUB=http://127.0.0.1:9420
$BIN/kratos serve --dev -c kratos.yml > kratos.log 2>&1 &
KPID=$!
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
curl -s -o /dev/null -X POST http://127.0.0.1:9421/admin/identities -H 'Content-Type: application/json' \
  -d '{"schema_id":"default","traits":{"email":"asha@example.com"},"credentials":{"password":{"config":{"password":"correct-horse-battery-9"}}}}'
jget() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
CSRF_EXPR='[n["attributes"]["value"] for n in d["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0]'

echo "== 1. Fixation: Mallory plants a cookie value of her choosing, then Asha logs in"
JAR=$(mktemp -p .)
printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tory_kratos_session\tMALLORY-CHOSEN-VALUE\n' > "$JAR"
echo "whoami with the planted value: HTTP $(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" $PUB/sessions/whoami)"
FLOW=$(curl -s -c "$JAR" -b "$JAR" -H 'Accept: application/json' "$PUB/self-service/login/browser")
curl -s -o /dev/null -c "$JAR" -b "$JAR" -H 'Accept: application/json' --data-urlencode "csrf_token=$(echo "$FLOW" | jget "$CSRF_EXPR")" \
  -d method=password -d identifier=asha@example.com -d password=correct-horse-battery-9 "$PUB/self-service/login?flow=$(echo "$FLOW" | jget 'd["id"]')"
echo "cookie after login starts with: $(grep ory_kratos_session "$JAR" | awk '{print $NF}' | cut -c1-12)... (planted value still present: $(grep -q MALLORY "$JAR" && echo yes || echo no))"
echo "whoami after login: HTTP $(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" $PUB/sessions/whoami)"

echo
echo "== 2. Session tokens: two logins vs. a refresh login (API flows)"
apilogin() {
  local f; f=$(curl -s ${1:+-H "X-Session-Token: $1"} "$PUB/self-service/login/api${2:-}")
  curl -s -H 'Content-Type: application/json' ${1:+-H "X-Session-Token: $1"} \
    -d '{"method":"password","identifier":"asha@example.com","password":"correct-horse-battery-9"}' \
    "$PUB/self-service/login?flow=$(echo "$f" | jget 'd["id"]')" | jget 'd["session_token"]'
}
T1=$(apilogin); T2=$(apilogin); T3=$(apilogin "$T1" "?refresh=true")
echo "login 1:              ${T1:0:14}..."
echo "login 2:              ${T2:0:14}... (different from login 1: $([ "$T1" != "$T2" ] && echo yes || echo no))"
echo "refresh of login 1:   ${T3:0:14}... (same as login 1: $([ "$T1" = "$T3" ] && echo yes || echo no))"

echo
echo "== 3. return_to decisions (Asha logged in; GET /self-service/login/browser?return_to=...)"
printf '%-46s %s\n' "return_to" "Kratos response (raw Location header)"
while IFS= read -r rt; do
  enc=$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$rt")
  loc=$(curl -s -o /dev/null -D - -b "$JAR" "$PUB/self-service/login/browser?return_to=$enc" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
  case "$loc" in https://auth.example.com/error*) loc="rejected (error page)";; esac
  printf '%-46s %s\n' "$rt" "$loc"
done < return_to.txt
kill $KPID; wait $KPID 2>/dev/null; rm -f "$JAR"
```

`return_to.txt`:

```text
https://app.example.com/dashboard
https://app.example.com/dashboard/reports
https://app.example.com/dashboard-evil
https://app.example.com/dashboard/../logout
https://blog.example.com/anything
https://example.com/
https://evil.example/
https://app.example.com.evil.example/
https://evilexample.com/
//evil.example/
/dashboard
https:evil.example
http://app.example.com/dashboard
https://APP.EXAMPLE.COM/dashboard
javascript:alert(1)
```

`resolve.sh` (Chrome's URL parser):

```bash
#!/usr/bin/env bash
cd "$(dirname "$0")"
PAGE=$(mktemp -p . --suffix=.html)
cat > "$PAGE" <<'HTML'
<pre id=o></pre><script>
const locs = ["https://app.example.com/dashboard/../logout", "https:evil.example", "https://APP.EXAMPLE.COM/dashboard"];
const bases = ["https://auth.example.com/self-service/login/browser", "http://127.0.0.1:4433/self-service/login/browser"];
let out = "";
for (const b of bases) for (const l of locs) out += `base ${new URL(b).protocol.padEnd(7)} Location ${l.padEnd(44)} -> ${new URL(l, b).href}\n`;
document.getElementById("o").textContent = out;
</script>
HTML
PROFILE=$(mktemp -d -p .)
google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" --dump-dom "file://$PWD/${PAGE#./}" 2>/dev/null \
  | python3 -c 'import sys,re,html; print(html.unescape(re.search(r"<pre id=\"o\">(.*?)</pre>", sys.stdin.read(), re.S).group(1)).rstrip())'
rm -rf "$PAGE" "$PROFILE"
```

`hydra.yml` and `hydra.sh` (Hydra: `redirect_uri`), reading the values from `redirect_uri.txt`:

```yaml
dsn: memory
serve:
  public:
    port: 9423
    host: 127.0.0.1
  admin:
    port: 9424
    host: 127.0.0.1
urls:
  self:
    issuer: http://127.0.0.1:9423/
  login: https://auth.example.com/login
  error: https://auth.example.com/oauth-error
secrets:
  system:
    - this-is-a-demo-secret-of-32-chars
```

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
PUB=http://127.0.0.1:9423
${ORY_BIN:-../../bin}/hydra serve all --dev -c hydra.yml > hydra.log 2>&1 &
HPID=$!
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
CID=$(curl -s -X POST http://127.0.0.1:9424/admin/clients -H 'Content-Type: application/json' \
  -d '{"client_name":"app","redirect_uris":["https://app.example.com/callback","http://127.0.0.1/callback"],"grant_types":["authorization_code"],"response_types":["code"],"scope":"openid","token_endpoint_auth_method":"none"}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["client_id"])')
echo "== Hydra redirect_uri decisions (registered: https://app.example.com/callback, http://127.0.0.1/callback)"
printf '%-46s %s\n' "redirect_uri" "Hydra response"
while IFS= read -r ru; do
  enc=$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$ru")
  loc=$(curl -s -o /dev/null -D - "$PUB/oauth2/auth?client_id=$CID&response_type=code&scope=openid&state=abcdefgh12345678&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&redirect_uri=$enc" \
    | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
  case "$loc" in
    https://auth.example.com/login*) ans="accepted (sent to the login UI)";;
    https://auth.example.com/oauth-error*) ans="rejected: $(python3 -c 'import sys,urllib.parse as u; q=u.parse_qs(u.urlsplit(sys.argv[1]).query); print(q.get("error",[""])[0])' "$loc")";;
    *) ans="$loc";;
  esac
  printf '%-46s %s\n' "$ru" "$ans"
done < redirect_uri.txt
kill $HPID; wait $HPID 2>/dev/null
```

`redirect_uri.txt`:

```text
https://app.example.com/callback
https://app.example.com/callback/
https://app.example.com/callback?next=/admin
https://app.example.com/callback/../evil
https://APP.EXAMPLE.COM/callback
https://app.example.com:443/callback
https://evil.example/callback
http://127.0.0.1:53817/callback
http://127.0.0.1:53817/other
http://localhost:53817/callback
```

Output of `all.sh`, which runs the three scripts in order (Kratos and Hydra v26.2.0 built from source, Google Chrome 148.0.7778.178, captured 2026-11-29). Two consecutive runs produced identical output apart from the random cookie and token values:

```text
== 1. Fixation: Mallory plants a cookie value of her choosing, then Asha logs in
whoami with the planted value: HTTP 401
cookie after login starts with: MTc5NTkyMDM2... (planted value still present: no)
whoami after login: HTTP 200

== 2. Session tokens: two logins vs. a refresh login (API flows)
login 1:              ory_st_FyndRtJ...
login 2:              ory_st_UjBSn2C... (different from login 1: yes)
refresh of login 1:   ory_st_FyndRtJ... (same as login 1: yes)

== 3. return_to decisions (Asha logged in; GET /self-service/login/browser?return_to=...)
return_to                                      Kratos response (raw Location header)
https://app.example.com/dashboard              https://app.example.com/dashboard
https://app.example.com/dashboard/reports      https://app.example.com/dashboard/reports
https://app.example.com/dashboard-evil         https://app.example.com/dashboard-evil
https://app.example.com/dashboard/../logout    https://app.example.com/dashboard/../logout
https://blog.example.com/anything              https://blog.example.com/anything
https://example.com/                           rejected (error page)
https://evil.example/                          rejected (error page)
https://app.example.com.evil.example/          rejected (error page)
https://evilexample.com/                       rejected (error page)
//evil.example/                                rejected (error page)
/dashboard                                     https://app.example.com/dashboard
https:evil.example                             https:evil.example
http://app.example.com/dashboard               rejected (error page)
https://APP.EXAMPLE.COM/dashboard              https://APP.EXAMPLE.COM/dashboard
javascript:alert(1)                            rejected (error page)

== 4. Where Chrome's URL parser sends the browser for three accepted Location values
base https:  Location https://app.example.com/dashboard/../logout  -> https://app.example.com/logout
base https:  Location https:evil.example                           -> https://auth.example.com/self-service/login/evil.example
base https:  Location https://APP.EXAMPLE.COM/dashboard            -> https://app.example.com/dashboard
base http:   Location https://app.example.com/dashboard/../logout  -> https://app.example.com/logout
base http:   Location https:evil.example                           -> https://evil.example/
base http:   Location https://APP.EXAMPLE.COM/dashboard            -> https://app.example.com/dashboard

== Hydra redirect_uri decisions (registered: https://app.example.com/callback, http://127.0.0.1/callback)
redirect_uri                                   Hydra response
https://app.example.com/callback               accepted (sent to the login UI)
https://app.example.com/callback/              rejected: invalid_request
https://app.example.com/callback?next=/admin   rejected: invalid_request
https://app.example.com/callback/../evil       rejected: invalid_request
https://APP.EXAMPLE.COM/callback               rejected: invalid_request
https://app.example.com:443/callback           rejected: invalid_request
https://evil.example/callback                  rejected: invalid_request
http://127.0.0.1:53817/callback                accepted (sent to the login UI)
http://127.0.0.1:53817/other                   rejected: invalid_request
http://localhost:53817/callback                rejected: invalid_request
```

### Reading the output

**Fixation (part 1).** Kratos rejected the planted value (`whoami` 401), issued a completely new session cookie at login, and the planted value was gone. Kratos is a "strict" session manager in OWASP's terms: it only accepts session tokens it generated (`NewInactiveSession` in `session/session.go` creates `ory_st_` plus 32 random characters), and login always creates a new session.

**Session renewal (part 2).** Two separate logins produced two different tokens. A `refresh=true` login (re-entering the password for an existing session) returned the *same* token. That is a deliberate design: refresh and step-up to a second factor update the existing session's authentication time and assurance level rather than issuing a new one. The consequence is worth knowing. If a session token is stolen while the session is at AAL1 (authentication assurance level 1, a single factor) and Asha later steps up to AAL2, the stolen copy is AAL2 too. OWASP's advice to renew identifiers after "any privilege level change" does not hold for Kratos step-up, so treat AAL1 session tokens as seriously as AAL2 ones.

**`return_to` (parts 3 and 4).**
- Exact host matches and the wildcard worked as intended: `blog.example.com` matched `https://*.example.com/`, while `example.com`, `evilexample.com`, `app.example.com.evil.example`, `//evil.example/`, `http://` (wrong scheme) and `javascript:` were all rejected. The relative `/dashboard` was completed with the default return URL's scheme and host.
- **The path is a string prefix.** `https://app.example.com/dashboard-evil` passed, because `"/dashboard-evil"` starts with `"/dashboard"`. So did `/dashboard/../logout`: Kratos sent it unchanged, and Chrome resolved it to `https://app.example.com/logout`. The path in an allow-list entry is not a boundary. Use a trailing slash (`/dashboard/`) to stop the first case, and do not rely on paths at all to stop the second: allow only hosts you trust entirely.
- **Host comparison is case-insensitive**, and Kratos sent `https://APP.EXAMPLE.COM/dashboard` as given. Chrome lowercases the host, so this is harmless; it is a reminder that what the validator sees and what the browser does are different steps.
- **`https:evil.example` passed, and its meaning depends on how the browser reached Kratos.** Go's URL parser sees scheme `https` with no host, so Kratos filled in the default host for its check, accepted it, and sent the original string as the `Location`. The browser's parser then decides. If the browser reached Kratos over HTTPS, the value is relative and resolves to `https://auth.example.com/self-service/login/evil.example`, which is harmless. If the browser reached Kratos over **plain HTTP**, the scheme differs from the base and the browser treats `evil.example` as the host: `https://evil.example/`. **Any Kratos public endpoint reachable over plain HTTP is an open redirector** with this value, as long as Kratos accepts it. Kratos accepts it only when `allowed_return_urls` has an entry with the scheme `https`, a root path (`/` or none) and a host that matches the host of the default return URL it fills in (exactly or through a `*` wildcard); this demo's `https://*.example.com/` matches the default `app.example.com`. A follow-up run against the same v26.2.0 build (2026-12-03) confirmed it: with only `https://app.example.com/dashboard/` allowed, or with a default return URL on a host no root entry covers (for example `https://auth.example.com/ui/`), Kratos refused `https:evil.example`; with `https://app.example.com/` or `https://*.example.com/` allowed and `app.example.com` as the default host, it accepted it. The same holds for `http:evil.example` with an `http` root entry, which becomes an open redirect when the browser reaches Kratos over HTTPS. Do not count on the allow-list shape to protect you, because one root entry for the default host is enough. The fix is to never serve Kratos over HTTP to browsers: redirect HTTP to HTTPS at the edge, and send HSTS.

**`redirect_uri` (Hydra).** Exact string matching, exactly as RFC 9700 requires: a trailing slash, an added query, a `..` segment, an uppercase host and an explicit `:443` were all rejected. The only flexibility is the RFC 8252 loopback rule: `http://127.0.0.1:<any port>/callback` matched the registered `http://127.0.0.1/callback`, with the same path and query required (`isMatchingAsLoopback` in `fosite/authorize_helper.go`). `http://localhost:…` did not match, because the rule applies to loopback IP literals only. Rejected requests went to Hydra's own error URL, never to the requested URI, as RFC 6749 requires ([§4.1.2.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1)).

## How it looks in Ory

### Kratos `return_to`

- **Configuration:** `selfservice.allowed_return_urls` (list) and `selfservice.default_browser_return_url`. Per-flow overrides exist (for example `selfservice.flows.login.after.default_browser_return_url`). Kratos's own `/self-service` URLs are always allowed.
- **Matching rules** (`SecureRedirectTo` and `SecureRedirectToIsAllowedHost` in `x/redir/secure_redirect.go`):
  - the scheme must match, case-insensitively;
  - the host must match exactly, case-insensitively, including any port;
  - an entry whose host starts with `*` matches any host ending in the rest, so `*.example.com` matches `a.b.example.com` but not `example.com`;
  - the path must **start with** the entry's path, as a plain string;
  - a relative `return_to` takes the scheme and host of the default return URL;
  - Kratos always adds its own public URL plus `/self-service` to the list, so with an empty `allowed_return_urls` every other `return_to` is refused at flow creation (an error page), not ignored (checked against v26.2.0 on 2026-12-03).
- **Where it is checked:** when a flow is created (an invalid `return_to` fails the flow, as in the demo) and again when redirecting after the flow.

> [!danger] Production-critical
> Keep `allowed_return_urls` to exact URLs or hosts you control fully. A wildcard over your registrable domain (`https://*.example.com/`) includes every subdomain: a forgotten DNS record pointing at a third-party service, or a user-content host, becomes a valid destination for redirects carrying users straight out of your login. Never let Kratos's public endpoints answer browsers over plain HTTP, because of the `https:evil.example` case above.

### Hydra `redirect_uri`

- Registered per client (`redirect_uris`). Matching is exact string comparison, with the loopback-IP port exception.
- Each client's URIs are a list of trusted destinations for codes and tokens. If dynamic client registration is enabled, anyone can register a client with any redirect URI, which is the phishing scenario in RFC 9700 §4.11.2. Keep dynamic registration off unless you need it, and review `client_name`, `logo_uri` and `redirect_uris` of registered clients.
- Hydra's own login and consent redirects go to `urls.login` and `urls.consent`, which you set. Your login app then receives `login_challenge` and must send the browser back to the `redirect_to` Hydra returns from the accept call, not to a URL taken from the request.

### Sessions, refresh and step-up in Kratos

- New session (new token, new cookie) at every login; the CSRF token is regenerated when there was no session before or the identity changed (`IssueCookie` in `session/manager_http.go`).
- The same token on `refresh=true` and on step-up to AAL2 (demo part 2 for refresh).
- Kratos session tokens are bearer credentials. Neither Kratos nor Hydra v26.2.0 implements DPoP or certificate-bound tokens (a search of both source trees for DPoP and certificate-bound token code found none), so sender constraint for Ory tokens has to come from elsewhere, such as mutual TLS (mTLS) at the gateway for machine clients.

> [!question] Verify against current documentation
> Ory may add DPoP or other sender-constraining support to Hydra in later versions. Check the release notes for the version you deploy.

## In the homelab

Kratos is not deployed yet, so the important finding is a precondition for the capstone. In [[01 - HTTP for Identity Engineers]], `http://sanskararora.in` and `http://airflow.sanskararora.in` answered with 200 over plain HTTP instead of redirecting to HTTPS, and no HSTS header was sent. If the future `auth.sanskararora.in` inherits that gateway configuration, the `https:evil.example` case turns Kratos into an open redirector for anyone who sends users a plain-HTTP link, as soon as one `https` root entry covers the default return URL's host. Fix the HTTP-to-HTTPS redirect and HSTS at Envoy Gateway before deploying Kratos. When writing `allowed_return_urls`, list the specific tools (`https://grafana.sanskararora.in/`, `https://airflow.sanskararora.in/`, and so on) rather than `https://*.sanskararora.in/`.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Users land on a phishing page right after a real login | Open redirect via `return_to`, `next` or a client page that forwards anywhere |
| Authorization codes arrive at an unknown host | Loose `redirect_uri` matching, or an open redirector on the client's registered callback host |
| "Requested return_to URL is not allowed" | The URL is not on `allowed_return_urls`; check scheme, exact host, port and path prefix |
| A user is logged into someone else's account | Session donation (login CSRF) or fixation in a permissive session manager |
| Sessions used from two countries at once | Hijacking: stolen cookie or token; look for infostealers and token leaks in logs and URLs |
| A refresh token is rejected for both the app and an attacker | Rotation detected reuse; this is the control working |
| `invalid_grant` "The authorization code has already been used" | Replay of a code, or a client retrying the token request; all tokens from that code were revoked |

## Debugging

- **Read the raw `Location` header** (`curl -s -o /dev/null -D - …`), not curl's `%{redirect_url}`, which resolves the URL for you and hides tricks like `..` and `https:evil.example`.
- **Resolve the `Location` the way the browser does**: `new URL(location, requestURL)` in the browser console.
- **For `return_to` rejections**, compare the request against each allow-list entry using Kratos's rules: scheme, host with port, path prefix.
- **For `redirect_uri` mismatches**, copy both strings into a diff. Trailing slashes, `http` versus `https`, explicit ports and percent-encoding are the usual culprits.
- **For suspected hijacking**, list the identity's sessions (`GET /admin/identities/{id}/sessions`): Kratos records devices (IP address, user agent, location) per session.

## When to use which control

| Threat | Control |
|---|---|
| Open redirect in your own app | Map destination IDs to URLs server-side; otherwise parse, compare scheme, host and port to an allow-list, and redirect to the validated URL |
| Open redirect via Kratos | Exact `allowed_return_urls` entries, trailing slashes on path entries, no broad wildcards, HTTPS only |
| Code leakage in OAuth | Exact `redirect_uri` matching (Hydra does this), PKCE (Proof Key for Code Exchange), no open redirectors on callback hosts |
| Fixation | Regenerate the session at login and privilege changes; accept only server-generated identifiers; `__Host-` cookies |
| Hijacking | Short lifetimes, reauthentication for sensitive actions, device and anomaly signals, no tokens in URLs or logs |
| Replay | Single-use codes, short-lived tokens, refresh rotation, nonces, sender-constrained tokens where available |

## Key takeaways

- Redirect destinations are attacker input. Validate them by parsing and comparing components, never by string prefix or suffix, and prefer server-side destination IDs.
- RFC 9700 requires exact `redirect_uri` matching and forbids open redirectors on clients and authorization servers. Hydra matches exactly, with the loopback port exception for IP literals only.
- Kratos's `return_to` matching is component-based for scheme and host, but the path is a string prefix: `/dashboard` admits `/dashboard-evil` and `/dashboard/../logout`.
- `return_to=https:evil.example` passes Kratos's check whenever an `https` root entry covers the default return URL's host, and then becomes an open redirect when the browser reaches Kratos over plain HTTP. Serve identity endpoints over HTTPS only.
- Fixation is defeated by issuing a new session at login. Kratos does, and ignores identifiers it did not create. Session donation needs `__Host-` cookies and login CSRF protection instead.
- Kratos keeps the same token on refresh and step-up, so a token stolen at AAL1 rises to AAL2 with the session.
- Bearer credentials can be replayed by whoever holds them. Single-use codes (fosite revokes everything on code reuse), short lifetimes, rotation and sender constraint limit the damage. Ory v26.2.0 offers no DPoP.

## Common misconceptions

- **"An open redirect is low severity."** In identity flows it carries codes and tokens, and it lends your domain to phishing.
- **"Checking that the URL starts with our domain is enough."** `https://app.example.com.evil.example/` and `https://app.example.com@evil.example/` start with it.
- **"A path in the allow-list limits redirects to that section."** In Kratos it is a string prefix, and `..` walks out of it.
- **"HTTPS everywhere is a separate concern from redirect validation."** The demo shows the same `return_to` is safe over HTTPS and an open redirect over HTTP.
- **"Session fixation is solved by `HttpOnly`."** Fixation plants an identifier; it does not read one. Regeneration at login solves it.
- **"Binding sessions to IP addresses stops hijacking."** It breaks mobile users and does little against attackers who proxy through the victim's network. Use it as a signal.

## Self-check questions

1. Why does RFC 9700 require exact string matching for `redirect_uri`, when prefix matching would be more convenient?
2. Which two accepted `return_to` values in the demo escaped the `/dashboard` path, and how would you configure Kratos to prevent the first?
3. Explain why `https:evil.example` is harmless when Kratos is reached over HTTPS but an open redirect over HTTP.
4. What does Kratos do with a session cookie value it did not issue, and why does that defeat fixation?
5. A session token is stolen at AAL1 and the user later completes a second factor. What can the attacker do now, and why?
6. What does Hydra do when an authorization code is presented twice, and why is that the right reaction?

> [!success]- Answers
> 1. Any looser rule leaves room for a URL the attacker controls, or for a page on the client that forwards elsewhere, to receive the code or token. Exact matching makes the set of possible destinations exactly the registered list.
> 2. `https://app.example.com/dashboard-evil` (string prefix) and `https://app.example.com/dashboard/../logout` (dot segments resolved by the browser). Using `https://app.example.com/dashboard/` with a trailing slash stops the first. The second can only be avoided by trusting the whole host.
> 3. The browser resolves `Location` against the URL it requested. With an `https:` base, `https:evil.example` has the same scheme and is parsed as a relative path. With an `http:` base the schemes differ, so the parser treats what follows as an authority and `evil.example` becomes the host. Kratos validated a different interpretation (scheme `https`, empty host, filled in from the default) than the one the browser used.
> 4. It treats it as no session (the demo's `whoami` returned 401) and, at login, creates a new session with a new server-generated token and overwrites the cookie. The attacker's planted value never becomes authenticated.
> 5. The attacker's copy is now an AAL2 session, because Kratos updates the existing session's assurance level on step-up instead of issuing a new token. They can perform actions that require AAL2.
> 6. It rejects the request and revokes all access and refresh tokens issued from that code. A second use means the code leaked: either the first or the second presenter is an attacker, and the server cannot tell which, so it invalidates everything.

## Exercises

1. Change the demo's allow-list entry to `https://app.example.com/dashboard/` and rerun part 3. Record which rows change.
2. Add `https://app.example.com@evil.example/`, `https://app.example.com%2F@evil.example/` and `/\evil.example` to `return_to.txt`. Predict each result from the matching rules, run, and resolve the accepted ones in `resolve.sh`.
3. Write a Go function `safeReturnTo(raw string) (string, bool)` that implements OWASP's advice (parse, reject userinfo, compare scheme, host and port to an allow-list, clean the path with `path.Clean` and require a trailing-slash prefix), and test it against both input files.
4. In [[Lab 07 - Kratos End to End]], log in, list your sessions through the admin API, log in from a second browser, and revoke the first session. Then confirm the first browser is logged out.

## What changed in your mental model?

Before: open redirects are a nuisance, fixation is a legacy PHP problem, and a session is either stolen or not. After: every "where next" parameter is a security boundary that has to be validated by the same rules the browser uses, and even a mature validator can diverge from the browser (prefix paths, dot segments, `https:evil.example` over HTTP). Fixation is solved by regenerating at login, which Kratos does, but refresh and step-up keep the same token. Every bearer credential is replayable, so the defences are about limiting where, when and how often it works.

## Can you explain this to a teammate?

A teammate proposes `allowed_return_urls: ["https://*.example.com/"]` because "all our apps are under `example.com`". In two minutes, explain what that also allows, using the demo's `blog.example.com` row, and propose a safer list.

## Red-team this design

> The login service accepts `?next=` and redirects there after login if the value starts with `/` or with `https://example.com`. OAuth clients may register redirect URIs with wildcards (`https://*.example.com/*`). Dynamic client registration is open. Session IDs are accepted from a `sid` query parameter "for the mobile web view". The session ID stays the same when the user enables two-factor authentication. Kratos is reachable at `http://auth.example.com` for "internal tools that do not do TLS".

What can go wrong?

> [!success]- Discussion
> - **`next` validation:** `//evil.example/` starts with `/`; `https://example.com.evil.example/` starts with `https://example.com`. Both are open redirects from the login page.
> - **Wildcard redirect URIs:** any subdomain, including a takeover-able one or user content, can receive authorization codes. RFC 9700 requires exact matching.
> - **Open dynamic registration:** anyone can register a client whose redirect URI is a phishing site and use your authorization server's error redirects to send users there.
> - **Session ID from a URL parameter:** enables fixation (a link with Mallory's `sid`) and leaks session IDs into logs, history and `Referer`.
> - **No renewal on enabling two-factor authentication (2FA):** a session stolen or fixed before 2FA is enabled becomes a 2FA-protected session. Regenerate on privilege changes.
> - **Kratos over HTTP:** session cookies in clear text on the network, and `return_to=https:evil.example` becomes an open redirect. Terminate TLS for internal tools too.

## Common interview and system-design question

*"How do you handle the 'return to where the user was' parameter after login, securely?"* A strong answer prefers a server-side mapping (store the intended destination in the flow or session, keyed by an ID), and otherwise validates with a real URL parser: scheme, exact host and port from an allow-list, a cleaned path with a trailing-slash prefix, no userinfo, and redirecting to the validated URL. It connects this to OAuth (exact `redirect_uri` matching, no open redirectors on callback hosts, PKCE), mentions that the login service must be HTTPS-only, and treats the destination as attacker input throughout. Strong candidates mention parser differentials between the validator and the browser and test with the browser's own resolution.

## What to build next

Do exercise 3 and keep the function: you will reuse it in the capstone's login UI. Then read [[09 - Third-Party Cookies and Browser Privacy Changes]], which explains why the redirects in this chapter are increasingly the *only* way identity can cross sites, as browsers remove third-party cookies.

**Next:** [[09 - Third-Party Cookies and Browser Privacy Changes]]
