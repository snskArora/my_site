#iam-ory #ory-stack #kratos

# Registration and login

> [!abstract] What you will learn
> - Every HTTP request and response in a Kratos browser registration, logout and login, with status codes, `Location` headers and cookies, captured from Kratos v26.2.0.
> - Why registration takes two steps by default in v26.2.0 (`profile_first`), and what the `session` hook after registration does.
> - How Kratos enforces its password policy at registration (length, similarity to the identifier, breach check) and what the messages look like.
> - How `return_to` decides where the browser lands after login, and how logout is protected with a logout token.
> - Where Kratos resists account enumeration (uniform login errors) and where it does not (registration messages, and a measured timing difference at login), with a configuration mitigation.
> - How the native (API) variants of the same flows differ.

## The problem

[[03 - Self-Service Flows Explained]] described the flow machinery. This chapter uses it for the two flows every user meets first. The goal is to know them well enough to read a HAR file (an export of DevTools' network log) and say, for every line, why it is there. That matters because registration and login are where a broken UI, a missing hook or a lax redirect rule turns into a support ticket or a vulnerability: users who register but are not logged in, logins that land on the wrong page, error messages that tell Mallory which emails have accounts.

## The actors

| Actor | Role in these flows | Trusts |
|---|---|---|
| Asha's browser | Follows redirects, stores cookies, submits forms to Kratos | TLS, the address bar |
| Your UI (`app.example.com/registration`, `/login`) | Fetches the flow with Asha's cookies and renders it | Kratos's flow JSON |
| Kratos public API (`auth.example.com`) | Creates flows, validates submissions, creates identities and sessions, sets cookies | Its configuration: allowed return URLs, hooks, password policy |
| Your app (`app.example.com/dashboard`) | Receives the browser after login and calls `whoami` | Kratos's `whoami` answer |
| Mallory | Wants to learn which emails have accounts, or to send Asha somewhere after login | Nothing |

## Registration, request by request

```mermaid
sequenceDiagram
    participant B as Browser
    participant UI as UI
    participant K as Kratos
    B->>K: GET /self-service/registration/browser
    K-->>B: 303 to UI ?flow=ID, Set-Cookie csrf_token_...
    B->>UI: GET /registration?flow=ID
    UI->>K: GET /self-service/registration/flows?id=ID (forwarded cookies)
    UI-->>B: form: traits.email, traits.name, method=profile
    B->>K: POST method=profile, traits, csrf_token
    K-->>B: 303 back to UI, same flow (now asks for a credential)
    B->>K: POST method=password, password, traits, csrf_token
    alt policy violation
        K-->>B: 302 back to UI, same flow, message on the password node
    else success with session hook
        K-->>B: 303 to return URL, Set-Cookie ory_kratos_session
    end
```

**Two steps by default.** In v26.2.0, `selfservice.flows.registration.style` defaults to `profile_first`, with `unified` as the alternative, and `enable_legacy_one_step` defaults to `false` (configuration schema). With `profile_first`, the first form contains only the traits and a `method=profile` button; once the traits validate, Kratos re-renders the same flow with the credential methods (password, passkey, social sign-in) and a "previous" button. The steps are a UI arrangement: the native-flow demo in [[01 - The Ory Ecosystem Map]] submitted `method=password` with traits in one request and Kratos accepted it.

**The `session` hook.** Registration creates the identity. Whether it also logs the user in is a hook you configure per method under `selfservice.flows.registration.after.<method>.hooks`. Without `- hook: session`, the browser is redirected to the return URL with no session cookie, and a native client gets an identity but no `session_token` (which is why the demo in [[01 - The Ory Ecosystem Map]] configures this hook). Other hooks commonly placed here send the user to verification or call a web hook ([[09 - Hooks, Webhooks and Customization]]).

**Password policy.** At registration (and in settings), the password strategy checks the minimum length (`min_password_length`, default 8), the similarity to the identifier (`identifier_similarity_check_enabled`, default `true`) and the Have I Been Pwned breach database (`haveibeenpwned_enabled`, default `true`, `max_breaches` default 0). The demo turns the breach check off because it needs internet access; [[05 - Passwords Done Right]] showed what it adds.

## Login and logout, request by request

**Login** is one step for passwords: create the flow, render it, submit `method=password`, `identifier`, `password` and `csrf_token`. On success Kratos issues a new session and redirects to the return URL. On failure it redirects back to the same flow with message `4000006`.

**Where the browser lands.** The return URL is the first of these that applies: the `return_to` query parameter given when the flow was created, if it matches `selfservice.allowed_return_urls`; the method-specific `after.<method>.default_browser_return_url`; the flow's `after.default_browser_return_url`; and finally `selfservice.default_browser_return_url`. Kratos's matching of `return_to` against the allow list has sharp edges, which [[08 - Open Redirects, Fixation, Hijacking and Replay]] measured: path matching is a string prefix, so `/dashboard` also admits `/dashboard-evil`, and `/dashboard/../admin` passes unchanged and is resolved to `/admin` by the browser. End path entries with `/` (which stops the first case but not the second), allow only hosts you trust entirely, and keep the list short.

**Logout** for browsers is deliberately two requests. `GET /self-service/logout/browser` (with the session cookie) returns a `logout_url` containing the session's `ory_lo_…` logout token (each session gets its own random logout token when it is created, `NewInactiveSession` in `session/session.go`). Visiting that URL ends the session, clears the cookie and redirects to `selfservice.flows.logout.after.default_browser_return_url`. The token is there so that a third-party page cannot log Asha out by embedding a plain logout link (logout CSRF, [[06 - CSRF]]). Native clients log out with `DELETE /self-service/logout/api` and the session token in the body ([[05 - Sessions, Cookies and Tokens in Kratos]]).

## Seeing it: the browser flows

The demo plays the browser with curl (a cookie jar, form posts, no `Accept: application/json`) and the UI server with a helper that fetches the flow with the browser's cookies and prints what it would render. Asha registers, is logged in, logs out, logs in again with a `return_to`, and finally someone tries to register her email again.

`kratos.yml`:

```yaml
dsn: memory
serve:
  public: { base_url: "http://127.0.0.1:20950/", host: 127.0.0.1, port: 20950 }
  admin: { host: 127.0.0.1, port: 20951 }
identity:
  default_schema_id: person
  schemas: [{ id: person, url: "file://./identity.schema.json" }]
selfservice:
  default_browser_return_url: http://127.0.0.1:20952/
  allowed_return_urls: ["http://127.0.0.1:20952/dashboard"]
  flows:
    registration:
      ui_url: http://127.0.0.1:20952/registration
      after:
        password: { hooks: [{ hook: session }] }
    login: { ui_url: "http://127.0.0.1:20952/login" }
    error: { ui_url: "http://127.0.0.1:20952/error" }
    logout:
      after: { default_browser_return_url: "http://127.0.0.1:20952/goodbye" }
  methods:
    password: { enabled: true, config: { haveibeenpwned_enabled: false } }
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log: { level: warning, format: json }
```

The identity schema is the one from [[01 - What Kratos Is]] with `title` fields and an optional `name` trait.

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
export TZ=UTC
PUB=http://127.0.0.1:20950
$KRATOS serve -c kratos.yml --dev > kratos.log 2>&1 &
PID=$!
JAR=$(mktemp -p .)
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null; rm -f "$JAR"' EXIT
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
ID=""
show() { tr -d '\r' | grep -iE '^(HTTP|location|set-cookie)' \
  | sed -E 's/(csrf_token_[0-9a-f]{8})[0-9a-f]+=[^;]+/\1...=<token>/; s/(ory_kratos_session=)[^;]+/\1<encrypted>/; s/Expires=[^;]+; //' \
  | sed -E "s/flow=$ID/flow=<flow id>/; s/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/<id>/g" | sed 's/^/   /'; }
# What a server-rendered UI does: fetch the flow with the browser's cookies and render its nodes.
ui() {
  curl -s -b "$JAR" "$PUB/self-service/$1/flows?id=$ID" | j '"   UI renders: state=%s nodes=%s messages=%s" % (d["state"], ["%s(%s)" % (n["attributes"].get("name"), n["attributes"].get("value") if n["attributes"].get("type") in ("submit", "hidden") and n["attributes"].get("name") != "csrf_token" else n["attributes"].get("type")) for n in d["ui"]["nodes"]], [m["id"] for m in d["ui"].get("messages", [])] + [m["id"] for n in d["ui"]["nodes"] for m in n["messages"]])'
}
csrf() { curl -s -b "$JAR" "$PUB/self-service/$1/flows?id=$ID" | j '[n["attributes"]["value"] for n in d["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0]'; }
start() { # flow-type [query]
  local loc; loc=$(curl -s -o /dev/null -D - -b "$JAR" -c "$JAR" "$PUB/self-service/$1/browser${2:-}" | tee hdr.tmp | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
  ID=${loc##*flow=}
  echo "-> GET /self-service/$1/browser${2:-}"; show < hdr.tmp; rm -f hdr.tmp
}
post() { # flow-type label form-fields...
  local t=$1 label=$2; shift 2
  echo "-> POST /self-service/$t?flow=<flow id>  ($label)"
  curl -s -o /dev/null -D - -b "$JAR" -c "$JAR" --data-urlencode "csrf_token=$(csrf "$t")" "$@" "$PUB/self-service/$t?flow=$ID" | show
}

echo "===== Registration (browser flow, profile_first style) ====="
start registration
ui registration
post registration "step 1: profile" -d method=profile --data-urlencode traits.email=asha@example.com -d traits.name=Asha
ui registration
post registration "step 2: password too similar to the email" -d method=password --data-urlencode traits.email=asha@example.com -d traits.name=Asha -d password=asha-example
ui registration
post registration "step 2: good password" -d method=password --data-urlencode traits.email=asha@example.com -d traits.name=Asha -d password=correct-horse-battery-9
echo "-> GET /sessions/whoami"
curl -s -b "$JAR" $PUB/sessions/whoami | j '"   200: %s, methods=%s, aal=%s" % (d["identity"]["traits"]["email"], [m["method"] for m in d["authentication_methods"]], d["authenticator_assurance_level"])'

echo
echo "===== Logout ====="
echo "-> GET /self-service/logout/browser (Accept: application/json)"
LOGOUT=$(curl -s -b "$JAR" -H 'Accept: application/json' $PUB/self-service/logout/browser)
echo "$LOGOUT" | j '"   200: logout_url=%s" % d["logout_url"].split("token=")[0] + "token=ory_lo_..."'
echo "-> GET <logout_url>"
curl -s -o /dev/null -D - -b "$JAR" -c "$JAR" "$(echo "$LOGOUT" | j 'd["logout_url"]')" | show
echo "-> GET /sessions/whoami: $(curl -s -b "$JAR" $PUB/sessions/whoami | j 'd["error"]["code"]')"

echo
echo "===== Login (browser flow), with return_to ====="
start login "?return_to=http%3A%2F%2F127.0.0.1%3A20952%2Fdashboard%3Ftab%3Dbilling"
ui login
post login "unknown email" -d method=password -d identifier=nobody@example.com -d password=correct-horse-battery-9
ui login
post login "wrong password" -d method=password -d identifier=asha@example.com -d password=wrong-pass-123
ui login
post login "right password" -d method=password -d identifier=asha@example.com -d password=correct-horse-battery-9

echo
echo "===== Registering the same email again (new browser) ====="
rm -f "$JAR"
start registration
post registration "step 1: profile" -d method=profile --data-urlencode traits.email=asha@example.com
post registration "step 2: password" -d method=password --data-urlencode traits.email=asha@example.com -d password=another-long-pass-42
ui registration
```

Output (Kratos built from the v26.2.0 tag, captured 2026-11-29; two consecutive runs were byte-for-byte identical, because flow IDs, tokens and cookie values are masked):

```text
===== Registration (browser flow, profile_first style) =====
-> GET /self-service/registration/browser
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/registration?flow=<flow id>
   Set-Cookie: csrf_token_d72ff783...=<token>; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax
   UI renders: state=choose_method nodes=['csrf_token(hidden)', 'traits.email(email)', 'traits.name(text)', 'method(profile)'] messages=[]
-> POST /self-service/registration?flow=<flow id>  (step 1: profile)
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/registration?flow=<flow id>
   UI renders: state=choose_method nodes=['csrf_token(hidden)', 'traits.email(asha@example.com)', 'password(password)', 'traits.name(Asha)', 'method(password)', 'screen(previous)'] messages=[1040009]
-> POST /self-service/registration?flow=<flow id>  (step 2: password too similar to the email)
   HTTP/1.1 302 Found
   Location: http://127.0.0.1:20952/registration?flow=<flow id>
   UI renders: state=choose_method nodes=['csrf_token(hidden)', 'traits.email(asha@example.com)', 'password(password)', 'traits.name(Asha)', 'method(password)', 'screen(previous)'] messages=[4000031]
-> POST /self-service/registration?flow=<flow id>  (step 2: good password)
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/
   Set-Cookie: csrf_token_d72ff783...=<token>; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax
   Set-Cookie: ory_kratos_session=<encrypted>; Path=/; Max-Age=86399; HttpOnly; SameSite=Lax
-> GET /sessions/whoami
   200: asha@example.com, methods=['password'], aal=aal1

===== Logout =====
-> GET /self-service/logout/browser (Accept: application/json)
   200: logout_url=http://127.0.0.1:20950/self-service/logout?token=ory_lo_...
-> GET <logout_url>
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/goodbye
   Set-Cookie: ory_kratos_session=<encrypted>; Path=/; Max-Age=0; HttpOnly; SameSite=Lax
   Set-Cookie: csrf_token_d72ff783...=<token>; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax
-> GET /sessions/whoami: 401

===== Login (browser flow), with return_to =====
-> GET /self-service/login/browser?return_to=http%3A%2F%2F127.0.0.1%3A20952%2Fdashboard%3Ftab%3Dbilling
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/login?flow=<flow id>
   UI renders: state=choose_method nodes=['csrf_token(hidden)', 'identifier(text)', 'password(password)', 'method(password)'] messages=[]
-> POST /self-service/login?flow=<flow id>  (unknown email)
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/login?flow=<flow id>
   UI renders: state=choose_method nodes=['csrf_token(hidden)', 'identifier(text)', 'password(password)', 'method(password)'] messages=[4000006]
-> POST /self-service/login?flow=<flow id>  (wrong password)
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/login?flow=<flow id>
   UI renders: state=choose_method nodes=['csrf_token(hidden)', 'identifier(text)', 'password(password)', 'method(password)'] messages=[4000006]
-> POST /self-service/login?flow=<flow id>  (right password)
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/dashboard?tab=billing
   Set-Cookie: csrf_token_d72ff783...=<token>; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax
   Set-Cookie: ory_kratos_session=<encrypted>; Path=/; Max-Age=86399; HttpOnly; SameSite=Lax

===== Registering the same email again (new browser) =====
-> GET /self-service/registration/browser
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/registration?flow=<flow id>
   Set-Cookie: csrf_token_d72ff783...=<token>; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax
-> POST /self-service/registration?flow=<flow id>  (step 1: profile)
   HTTP/1.1 303 See Other
   Location: http://127.0.0.1:20952/registration?flow=<flow id>
-> POST /self-service/registration?flow=<flow id>  (step 2: password)
   HTTP/1.1 302 Found
   Location: http://127.0.0.1:20952/registration?flow=<flow id>
   UI renders: state=choose_method nodes=['csrf_token(hidden)', 'traits.email(asha@example.com)', 'password(password)', 'traits.name(None)', 'method(password)', 'screen(previous)'] messages=[4000007]
```

### Reading the output

**Registration step 1.** The flow starts with `303` and the anti-CSRF cookie. The UI renders `csrf_token`, `traits.email`, `traits.name` and one submit button, `method(profile)`: no password field yet. Submitting the profile redirected back to the same flow, which now renders the traits as hidden fields, a `password` input, a `method(password)` button, a `screen(previous)` button, and message `1040009` ("Please choose a credential to authenticate yourself with").

**Registration step 2, rejected.** `asha-example` was refused with `4000031` ("too similar to the identifier"). Note the status: `302 Found`, not `303`. The registration error handler redirects with `http.StatusFound` (`selfservice/flow/registration/error.go`), while the login error handler uses `303`. For a `POST`, browsers turn both into a `GET` of the new location (the Fetch standard rewrites `POST` to `GET` on 301, 302 and 303), so users see no difference; it only matters if you write a client that follows redirects literally.

**Registration step 2, accepted.** A good password produced `303` to `default_browser_return_url`, a rotated CSRF cookie and the session cookie: `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Max-Age=86399`, which is the default 24-hour session lifespan expressed as a persistent cookie. There is no `Secure` attribute because the demo runs Kratos with `--dev` over plain HTTP; in production Kratos sets it ([[03 - Cookies in Depth]]). `whoami` confirms the session: method `password`, `aal1`.

**Logout.** The logout URL carried an `ory_lo_` token. Following it returned `303` to the configured logout return URL and a `Set-Cookie` with `Max-Age=0`, which deletes the session cookie; `whoami` then answered `401`.

**Login.** The flow was created with `return_to=http://127.0.0.1:20952/dashboard?tab=billing`. An unknown email and a wrong password produced the same redirect and the same message, `4000006`. The right password redirected to exactly the requested `return_to`, query string included, because it matches the allowed URL `http://127.0.0.1:20952/dashboard`.

**Registering an existing email.** A fresh browser got through the profile step, then the password step returned `4000007` ("An account with the same identifier ... exists already"). Registration tells anyone who asks whether an email is taken.

## Account enumeration: messages and timing

The OWASP Authentication Cheat Sheet asks for "a generic error message regardless of whether: The user ID or password was incorrect. The account does not exist. The account is locked or disabled", says the "account registration feature should also be taken into consideration", and warns that "the processing time can be significantly different according to the case (success vs failure) allowing an attacker to mount a time-based attack" ([OWASP Authentication Cheat Sheet, Authentication and Error Messages](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#authentication-and-error-messages)).

Kratos meets the first requirement at login (`4000006` for both cases, as captured above) and not the second at registration (`4000007`). What about time? When the identifier is unknown, the password strategy sleeps for a random delay instead of hashing (`time.Sleep(x.RandomDelay(...HasherArgon2(ctx).ExpectedDuration, ...ExpectedDeviation))` in `selfservice/strategy/password/login.go`). Two details make that delay a poor imitation of a real password check:

- It uses the **Argon2** settings `hashers.argon2.expected_duration` and `expected_deviation` (both default `500ms`) even when the hasher is bcrypt, the default.
- `RandomDelay` in `x/time.go` computes `rnd.NormFloat64() * (stddev + base)`, a normal distribution centred on **zero**, then clamps it to `[base - deviation, base + deviation]`, which with the defaults is `[0, 1s]`. About half of all samples are negative and become a zero delay.

A measurement makes the consequence concrete. `timing.sh` times 40 failed logins for an existing account (wrong password) and 40 for an unknown account, each with a fresh native flow:

```bash
#!/usr/bin/env bash
# Measures login response times for an existing account (wrong password) versus an unknown account.
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
export TZ=UTC
PUB=http://127.0.0.1:20950 ADM=http://127.0.0.1:20951 N=${N:-40}
echo "extra config: ${EXTRA:-none}"
$KRATOS serve -c kratos.yml ${EXTRA:+-c "$EXTRA"} --dev > kratos.log 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null' EXIT
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
curl -s -o /dev/null -X POST $ADM/admin/identities -H 'Content-Type: application/json' \
  -d '{"schema_id":"person","traits":{"email":"asha@example.com"},"credentials":{"password":{"config":{"password":"correct-horse-battery-9"}}}}'
attempt() {
  local flow; flow=$(curl -s $PUB/self-service/login/api | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
  curl -s -o /dev/null -w '%{time_total}\n' -H 'Content-Type: application/json' \
    -d "{\"method\":\"password\",\"identifier\":\"$1\",\"password\":\"wrong-pass-123\"}" "$PUB/self-service/login?flow=$flow"
}
for who in asha@example.com nobody@example.com; do
  for i in $(seq 1 "$N"); do attempt "$who"; done | python3 -c '
import sys, statistics
t = sorted(float(x) * 1000 for x in sys.stdin)
print("%-20s n=%d min=%6.1fms median=%6.1fms max=%7.1fms  under 20ms: %2d  between 150 and 250ms: %2d" % (
    sys.argv[1], len(t), t[0], statistics.median(t), t[-1], sum(x < 20 for x in t), sum(150 <= x <= 250 for x in t)))' "$who"
done
```

`timing-fix.yml`, a candidate mitigation that sets the Argon2 delay parameters to roughly what bcrypt cost 12 takes on this machine, with a small deviation:

```yaml
hashers:
  argon2:
    expected_duration: 180ms
    expected_deviation: 10ms
```

Output (measured on an AMD Ryzen 7 7445HS, 12 CPUs, Kratos built from the v26.2.0 tag with the default bcrypt hasher, 2026-11-29; the script ran once without and once with `EXTRA=timing-fix.yml`):

```text
extra config: none
asha@example.com     n=40 min= 177.8ms median= 185.8ms max=  267.3ms  under 20ms:  0  between 150 and 250ms: 38
nobody@example.com   n=40 min=   1.8ms median=  74.9ms max= 1007.1ms  under 20ms: 19  between 150 and 250ms:  2
extra config: timing-fix.yml
asha@example.com     n=40 min= 178.3ms median= 205.5ms max=  271.8ms  under 20ms:  0  between 150 and 250ms: 37
nobody@example.com   n=40 min= 172.9ms median= 173.9ms max=  194.6ms  under 20ms:  0  between 150 and 250ms: 40
```

**Reading the measurement.** For Asha's real account, every failed login took at least 177 ms, because Kratos ran bcrypt to compare the password. For the unknown account, about half the responses (19 of 40) came back in under 20 ms. A single response under 20 ms proves the account does not exist; a cluster of responses around 180 ms indicates that it does. A second run gave 23 of 40 under 20 ms: the split is random, the leak is not. With `timing-fix.yml`, unknown accounts answered in 173 to 195 ms, inside the range of real checks. The medians still differ (174 ms versus 186 to 205 ms across runs), so a patient attacker with many samples can still tell them apart, but the one-request oracle is gone.

> [!danger] Login timing reveals which accounts exist (Kratos v26.2.0, default configuration)
> With the default bcrypt hasher and default Argon2 delay settings, about half of failed logins for unknown identifiers return in a few milliseconds, while failed logins for real accounts take the full bcrypt time. Mitigate in layers: set `hashers.argon2.expected_duration` to your measured password-check time and `expected_deviation` small (re-measure after every hardware or cost change); rate-limit login attempts per IP and per identifier at the edge; and treat registration's `4000007` as an equal leak: either accept it as a product decision, or put registration behind the same rate limits and monitoring as login. The `RandomDelay` formula looks unintended (a zero-centred distribution); check whether a later release changes it before relying on the configuration workaround.

### The `security.account_enumeration.mitigate` setting

Kratos v26.2.0 has one switch named for this problem: `security.account_enumeration.mitigate`, default `false` (`driver/config/config.go`; its description in `embedx/config.schema.json` says it makes it "harder to figure out if an identifier (email, phone number) exists or not", that it "degrades user experience" and that it "does not mitigate all possible attack vectors yet"). Its reach is narrow. In the source it is read only where Kratos decides which login methods to offer for an identifier (the identifier-first login style, `selfservice/strategy/idfirst/` and each strategy's `PopulateLoginMethodIdentifierFirstCredentials`) and in the two-step registration form of the `profile` strategy. It does not touch the unknown-identifier delay of the unified password login measured above, and it does not touch the duplicate-identifier error at registration.

`enumeration.sh` shows both sides. It starts the demo's Kratos twice with `selfservice.flows.login.style: identifier_first`, once with the setting off and once on, submits the first login step for a real and an unknown email, and registers Asha's email again:

```bash
#!/usr/bin/env bash
# What security.account_enumeration.mitigate changes: identifier-first login and duplicate registration, with the setting off and on.
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
export TZ=UTC
PUB=http://127.0.0.1:20950 ADM=http://127.0.0.1:20951
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
msgs='([m["id"] for m in d["ui"].get("messages", [])] + [m["id"] for n in d["ui"]["nodes"] for m in n["messages"]])'
for mitigate in false true; do
  EXTRA=$(mktemp -p . tmp.XXXX.yml)
  printf 'selfservice:\n  flows:\n    login: { style: identifier_first }\nsecurity:\n  account_enumeration:\n    mitigate: %s\n' "$mitigate" > "$EXTRA"
  $KRATOS serve -c kratos.yml -c "$EXTRA" --dev > kratos.log 2>&1 &
  PID=$!
  for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
  curl -s -o /dev/null -X POST $ADM/admin/identities -H 'Content-Type: application/json' \
    -d '{"schema_id":"person","traits":{"email":"asha@example.com"},"credentials":{"password":{"config":{"password":"correct-horse-battery-9"}}}}'
  echo "== security.account_enumeration.mitigate: $mitigate (login style identifier_first)"
  for who in asha@example.com nobody@example.com; do
    flow=$(curl -s $PUB/self-service/login/api | j 'd["id"]')
    curl -s -H 'Content-Type: application/json' -d "{\"method\":\"identifier_first\",\"identifier\":\"$who\"}" "$PUB/self-service/login?flow=$flow" \
      | j '"login, step 1, %-19s messages=%s nodes=%s" % ("'"$who"':", '"$msgs"', [n["attributes"].get("name") for n in d["ui"]["nodes"]])'
  done
  flow=$(curl -s $PUB/self-service/registration/api | j 'd["id"]')
  curl -s -H 'Content-Type: application/json' -d '{"method":"password","traits":{"email":"asha@example.com"},"password":"another-long-pass-42"}' "$PUB/self-service/registration?flow=$flow" \
    | j '"registration with asha@example.com again: messages=%s" % '"$msgs"
  kill $PID; wait $PID 2>/dev/null; rm -f "$EXTRA"
done
```

Output (Kratos built from the v26.2.0 tag, captured 2026-12-04; a second run was identical):

```text
== security.account_enumeration.mitigate: false (login style identifier_first)
login, step 1, asha@example.com:   messages=[] nodes=['identifier', 'csrf_token', 'password', 'method']
login, step 1, nobody@example.com: messages=[4000037] nodes=['identifier', 'method', 'csrf_token']
registration with asha@example.com again: messages=[4000007]
== security.account_enumeration.mitigate: true (login style identifier_first)
login, step 1, asha@example.com:   messages=[] nodes=['identifier', 'csrf_token', 'password', 'method']
login, step 1, nobody@example.com: messages=[] nodes=['identifier', 'csrf_token', 'password', 'method']
registration with asha@example.com again: messages=[4000007]
```

**Reading the output.** With the default `false`, identifier-first login is a one-request oracle: a real account gets a password field, an unknown one gets message `4000037` ("This account does not exist or has no login method configured.") and no password field. With `true`, both get the same form, and the unknown account only fails at the password step with the usual `4000006`. Registration answers `4000007` either way. So turn the setting on if you use identifier-first login (accepting that users with only social sign-in or passkeys are also shown a password field); with the default unified password login it changes nothing this chapter measured.

## The native variants

The same flows exist for native apps under `/self-service/registration/api` and `/self-service/login/api`. Differences, all visible in earlier demos:

- Every response is JSON. A successful registration (with the `session` hook) or login returns `session_token`, `session` and `identity` in the body, and a `continue_with` list that includes `set_ory_session_token`.
- A validation error returns HTTP 400 with the updated flow, nodes and messages, instead of a redirect.
- There is no CSRF token, and requests carrying an `Origin` or `Cookie` header are refused.
- Logging in while already holding a session needs the session token on the request plus `?refresh=true`, otherwise Kratos answers `session_already_available`.

## How it looks in Ory

| Setting (v26.2.0) | Default | Effect |
|---|---|---|
| `selfservice.flows.registration.enabled` | `true` | Turn self-service registration off for invite-only systems (create identities with the admin API instead, [[10 - Admin APIs and Identity Management]]) |
| `selfservice.flows.registration.style` | `profile_first` | Two-step registration; `unified` shows traits and credentials together |
| `selfservice.flows.registration.after.<method>.hooks` | none | Add `session` to log users in after registration |
| `selfservice.flows.login.style` | `unified` | `identifier_first` asks for the identifier, then shows the methods available; with enumeration mitigation off (the default) that step reveals whether the account exists |
| `selfservice.flows.<flow>.lifespan` | `1h` | How long a flow can be completed |
| `selfservice.allowed_return_urls` | none | Allow list for `return_to` |
| `selfservice.methods.password.config.*` | see above | Password policy |
| `hashers.argon2.expected_duration`, `expected_deviation` | `500ms`, `500ms` | Also drive the unknown-identifier delay at password login |
| `security.account_enumeration.mitigate` | `false` | Identifier-first login and two-step registration stop revealing whether an identifier exists; no effect on the password delay or on `4000007` |

> [!info] Standard versus implementation
> The redirect semantics (`303 See Other` after a `POST`) are standard HTTP ([RFC 9110 §15.4.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.4.4)). The flows, the two-step registration, message IDs and the logout token are Kratos's design.

## In the homelab

The capstone will turn self-service registration off or restrict it: the homelab has a handful of known users, and GitHub sign-in is the planned entry point ([[07 - Federating GitHub]]). If registration stays open, the enumeration findings here apply to a public site (`airflow.sanskararora.in` is reachable from the internet today), so the edge rate limiting and the timing configuration belong in the capstone's security review ([[11 - Capstone Security Review and Threat Model]]). Both are decisions for you.

## Failure modes

| Symptom | Likely cause |
|---|---|
| New users land on the app but are not logged in | No `session` hook after registration for that method |
| UI shows a password field that never works at registration | UI hard-codes a one-step form; with `profile_first` the first submission must be `method=profile` |
| Login lands on the default page instead of the requested one | `return_to` not in `allowed_return_urls`, or passed when completing the flow instead of when creating it |
| Logout link does nothing or shows an error | The UI links to `/self-service/logout` without a fresh `token` from `/self-service/logout/browser` |
| Users report "my password is too similar" for unrelated passwords | The similarity check compares against the identifier (email); choose a password unrelated to the email |
| Registration fails silently in a corporate network | Breach check cannot reach `api.pwnedpasswords.com`; with `ignore_network_errors: true` (default) it is skipped, otherwise registration fails |
| Mallory enumerates accounts | Registration's `4000007`, login timing, identifier-first login with `security.account_enumeration.mitigate: false` (`4000037`), or recovery responses; see above and [[06 - Recovery and Verification]] |

## Debugging

- **Export a HAR from DevTools** and line it up with the diagrams above: every flow should show the `303` to the UI, the UI's own page load, and the `POST` to Kratos. A `POST` that goes to your UI instead of Kratos means the form's `action` is not `ui.action`.
- **Read the flow after a failed submission**: the messages on the nodes say which check failed (`4000031`, `4000032`, `4000007`, `4000006`).
- **Check the session after "successful" registration** with `whoami`; if it is 401, look at the registration hooks.
- **For `return_to` problems**, print the flow's `return_to` field right after creation; if it is empty, the URL was rejected or not passed.
- **Measure, do not guess, timing behaviour** with a script like `timing.sh` against a disposable instance.

## When to use which registration setup

| Situation | Setup |
|---|---|
| Consumer product, password plus social sign-in | `profile_first` (default) or `unified`, `session` hook, breach check on, edge rate limiting |
| Invite-only or internal tool | Registration disabled; admin API creates identities; recovery link or code as the "set your password" invitation |
| Enumeration must be as hard as possible | Registration closed or invite-only, timing settings tuned, strict rate limiting per IP and per identifier, monitoring for spikes of `4000007` and `4000006` |
| Mobile app | Native flows; same hooks; store the session token securely ([[14 - Threat Model - Token Storage in Browsers and Mobile]]) |

## Key takeaways

- A browser registration in v26.2.0 is two submissions by default (`profile_first`): traits first, then a credential. The UI must render whatever the flow asks for.
- Registration only logs the user in if a `session` hook is configured for the method.
- Kratos enforces length, identifier similarity and (by default) breach checks on new passwords; errors are node messages with stable IDs.
- Login answers `4000006` for unknown accounts and wrong passwords alike, redirects to an allowed `return_to`, and issues a fresh session cookie.
- Browser logout needs a logout token from `/self-service/logout/browser`; native logout is a `DELETE` with the session token.
- Registration reveals existing accounts (`4000007`), and with default settings login timing does too: about half of unknown-account failures return in milliseconds. Tune the Argon2 delay settings and rate-limit at the edge.

## Common misconceptions

- **"Registration logs the user in."** Only with the `session` hook.
- **"Kratos login errors leak nothing because the message is generic."** The message is generic; the response time is not, with default settings.
- **"`return_to` can be any URL on my domain."** It must match `allowed_return_urls`, and the match is a prefix match with surprises.
- **"Logout is just a link."** A plain link would let any page log users out; Kratos requires a token.
- **"302 and 303 are interchangeable after a form post."** Browsers treat them the same for `POST`, but `307` and `308` would re-send the form, so the distinction matters when you write your own handlers ([[01 - HTTP for Identity Engineers]]).

## Self-check questions

1. Why does the first registration form in v26.2.0 have no password field, and what must the UI submit first?
2. What did Kratos return when the password was too similar to the email, and how should the UI react?
3. Asha logs in with `return_to=https://app.example.com/dashboard?tab=billing`. What has to be true for her to land there?
4. Why does browser logout take two requests?
5. In the timing measurement, what single observation lets Mallory conclude that `nobody@example.com` has no account?
6. Which two settings change the timing of failed logins for unknown accounts, and why do they affect a bcrypt deployment?

> [!success]- Answers
> 1. The default registration style is `profile_first`: the traits are collected and validated first. The UI must submit `method=profile` with the traits; Kratos then re-renders the flow with the credential methods.
> 2. A redirect (302) back to the same flow, whose password node now carries message `4000031`. The UI fetches the flow again and shows the message next to the field.
> 3. The `return_to` must be passed when the login flow is created, and it must match an entry in `selfservice.allowed_return_urls` (here `https://app.example.com/dashboard`). Then Kratos redirects there after a successful login, query string included.
> 4. The first request returns a logout URL with the session's logout token; only that URL ends the session. A third-party page cannot know the token, so it cannot log Asha out with a link or image.
> 5. Any response that comes back in a few milliseconds. Real accounts always take the full bcrypt comparison time (about 178 ms or more on that machine), so a fast failure can only mean the identifier was not found.
> 6. `hashers.argon2.expected_duration` and `hashers.argon2.expected_deviation`. The unknown-identifier path sleeps for a random delay computed from these Argon2 settings regardless of which hasher is configured, so they decide how closely the fake delay resembles a real bcrypt check.

## Exercises

1. Change the demo to `style: unified` and capture the registration again. How many submissions are needed now, and which nodes does the first form contain?
2. Remove the `session` hook from the demo and capture what the final registration step returns. Then add `- hook: show_verification_ui` with verification enabled and compare.
3. Run `timing.sh` with `N=200` with and without `timing-fix.yml`, plot both distributions with Python, and estimate how many samples an attacker would need to distinguish the cases after the fix.
4. Set `hashers.algorithm: argon2` and rerun `timing.sh` without the fix. Does the leak remain? Explain from the `RandomDelay` formula.
5. Add `http://127.0.0.1:20952/dashboard` to the allow list and try `return_to` values `http://127.0.0.1:20952/dashboard-evil` and `http://127.0.0.1:20952/dashboard/../admin`. Record where Kratos sends the browser.

## What changed in your mental model?

Before: registration is "create user, set cookie" and login is "check password, set cookie". After: each is a short sequence of redirects and submissions around one flow, shaped by configuration (registration style, hooks, allowed return URLs, password policy) that decides whether the user ends up logged in, where they land, and what an attacker can learn on the way. Generic error messages are not the same as no information leak; timing counts too, and it can be measured.

## Can you explain this to a teammate?

A teammate says "users register but then have to log in again, and our login page leaks nothing because the error is generic". In two minutes, explain the `session` hook, the two-step registration, and the two enumeration channels this chapter found (registration's `4000007` and login timing), with the measured numbers and the mitigations.

## Red-team this design

> A SaaS app uses Kratos v26.2.0 with default settings. Its custom registration page posts email and password in one form with `method=password`. After registration, users are sent to `/welcome` and asked to log in. `allowed_return_urls` contains `https://app.example.com` so that "any page works". The logout button is a plain link to `https://auth.example.com/self-service/logout`. The login page is public, with no rate limiting at the gateway, and the registration form shows Kratos's messages verbatim.

What can go wrong?

> [!success]- Discussion
> - **One-step form against `profile_first`:** it may work for passwords (Kratos accepts a direct `method=password` submission with traits) but the UI will not show other methods, the "previous" step, or messages attached to nodes it does not render. Render nodes generically.
> - **No `session` hook:** users must log in right after registering; fix with `- hook: session`.
> - **`allowed_return_urls: https://app.example.com`:** the host must match exactly, but the path is a prefix match, so every path on the host is a valid return target; if `app.example.com` is also the default return host, this `https` root entry even admits a host-less `return_to=https:evil.example`; combine with any open redirect on the app and logins can end on Mallory's page ([[08 - Open Redirects, Fixation, Hijacking and Replay]]). List exact paths.
> - **Plain logout link:** without a logout token it does not work; the "fix" people reach for, a custom logout endpoint that deletes sessions on `GET`, would be logout CSRF.
> - **No rate limiting and default timing settings:** Mallory can enumerate accounts by response time at login, and by `4000007` at registration, at whatever speed the server allows. Add edge rate limits and tune the Argon2 delay settings.
> - **Verbatim messages at registration:** `4000007` confirms which emails are customers, useful for phishing.

## Common interview and system-design question

*"Walk me through what happens, at the HTTP level, when a user signs up and then logs in with email and password."* A strong answer describes the flow creation and its CSRF cookie, the redirect to the UI, the UI fetching the flow server-side with forwarded cookies, the form post directly to the identity server, validation and policy checks, identity creation, session creation and the `Set-Cookie` attributes (and why `Secure`, `HttpOnly`, `SameSite`), the `303` to an allow-listed return URL, and logout protected by a token. It then covers abuse: enumeration via messages and timing, brute force and rate limiting, breached passwords, open redirects through `return_to`, and login CSRF.

## What to build next

Run `demos/04-ory/01-04-registration-login/run.sh`, then replay the same flows in a real browser against the demo's Kratos with DevTools open and compare with the output. Run `timing.sh` on your own hardware. Then read [[05 - Sessions, Cookies and Tokens in Kratos]] to see what the session you just created is made of.

**Next:** [[05 - Sessions, Cookies and Tokens in Kratos]]
