#iam-ory #ory-stack #kratos

# Recovery and verification

> [!abstract] What you will learn
> - Why "prove you own this address" (verification) and "get back into your account" (recovery) are different problems, and why recovery is the most dangerous flow in any identity system.
> - How Kratos's two methods work, one-time codes and magic links, and what each one is bound to: the browser that started the flow, or nobody.
> - How the courier queues and delivers messages over SMTP (the email delivery protocol) or HTTP, and how to replace its email templates without opening a host-header hole.
> - What a recovered session is allowed to do, why other sessions survive recovery unless you add a hook, and how to fix that.
> - How Kratos resists account enumeration and code guessing, measured against a real v26.2.0 instance, and where its protections stop (no per-account rate limit, no "your password was reset" email).
> - How Kratos's defaults line up with NIST SP 800-63B-4 (the US guideline for authentication) and the OWASP Forgot Password Cheat Sheet.

## The problem

Every account system has a back door, and it is called "Forgot password?". Whoever controls that link controls the account, no matter how strong the password, so recovery is the flow attackers look at first. It has to let Asha back in after she has lost every credential, while refusing Mallory, who knows Asha's email address and can request as many resets as she likes.

Verification is the gentler cousin. When Asha types `asha@example.com` into a sign-up form, the system has no idea whether she owns that mailbox. Until she proves it, the address is a claim. Sending a password reset to an unverified address, or trusting an unverified email for account linking ([[07 - Social Sign-In and Account Linking]]), hands the account to whoever typed it first.

Both flows answer the same question, "does this person control this address right now?", in the same way: send a secret to the address and ask for it back. They differ in what happens next. Verification flips a flag on the address. Recovery hands out a session.

## Concepts

### Verification versus recovery

| | Verification | Recovery |
|---|---|---|
| Purpose | Prove an address in the identity's traits belongs to the user | Regain access without any working credential |
| Result | `verifiable_addresses[].verified = true`, `status = completed` | A new session plus a settings flow to set a new password or other credential |
| Who starts it | Kratos, automatically after registration or after an address change in settings; or the user, from a "resend" page | The user, from a "Forgot password?" page; or an administrator through the admin API |
| What an attacker gains by abusing it | A verified flag on an address they control, which matters only if something trusts that flag | The whole account |
| Kratos config | `selfservice.flows.verification`, schema key `verification.via` | `selfservice.flows.recovery`, schema key `recovery.via` |

The identity schema decides which traits are addresses. In the demo below the `email` trait is marked as the password identifier, a verifiable address and a recovery address ([[02 - Identity Schemas and Traits]]):

```json
"ory.sh/kratos": {
  "credentials": { "password": { "identifier": true } },
  "verification": { "via": "email" },
  "recovery": { "via": "email" }
}
```

`via` can also be `sms`, in which case the courier needs an SMS channel (below).

### Codes versus links

Kratos offers two strategies for both flows, chosen per flow with `use: code` or `use: link`. In v26.2.0 `code` is the default for both (`selfservice.flows.recovery.use` and `selfservice.flows.verification.use` in `embedx/config.schema.json`).

**One-time code.** Kratos emails a six-digit number (`CodeLength = 6` and `GenerateCode` in `selfservice/strategy/code/strategy.go`) and the user types it into the same flow, in the same browser, that asked for it. A code belongs to one flow (`useOneTimeCode` in `persistence/sql/persister_code.go` looks codes up by flow ID), and a browser flow is tied to its browser by the anti-CSRF cookie ([[03 - Self-Service Flows Explained]]). A code that leaks on its own is useless to anyone who did not start that flow.

**Magic link.** Kratos emails a URL containing a 32-character random token (`NewSelfServiceRecoveryToken` in `selfservice/strategy/link/token_recovery.go`). Whoever opens the URL completes the flow, in whatever browser they use. The link is a bearer credential: forwarding the email, a mail scanner following the link, or a proxy logging the URL all count as "the user clicked it".

| Property | Code | Link |
|---|---|---|
| Secret | 6 digits, about 20 bits | 32 alphanumeric characters, about 190 bits |
| Bound to the browser that started the flow | Yes (flow ID plus anti-CSRF cookie) | No |
| Guessing defence | Per-flow submission limit (`max_submissions`, default 5) | Size of the secret |
| Survives "open on phone, continue on laptop" | No: type the code where you started | Yes |
| Damage if the email leaks | None without the original browser, unless the attacker started the flow (phishing for the code) | Full account takeover until the link expires or is used |
| Works for native apps (API flows) | Yes | No: it ends in a browser redirect |
| Default lifespan | `selfservice.methods.code.config.lifespan`, 1h | `selfservice.methods.link.config.lifespan`, 1h |

Kratos stores neither secret in plain text. Codes and link tokens are stored as HMAC-SHA-512/256 values (HMAC is a keyed hash that cannot be recomputed without the key), with the first entry of `secrets.cookie` as the key (`hmacValueWithSecret` in `persistence/sql/persister_hmac.go`), and verification tries every configured secret so that rotation does not break codes already sent. A database dump therefore does not reveal live codes.

> [!info] Standard versus implementation
> NIST SP 800-63B-4 calls Kratos's recovery code an *issued recovery code*: it "SHALL include at least six decimal digits (or equivalent) from an approved random bit generator", may be sent as a number or as "a secure (e.g., https) link with a representation of the recovery code", and when sent by email "SHALL be valid for at most … 24 hours" ([SP 800-63B-4, Issued Recovery Codes](https://pages.nist.gov/800-63-4/sp800-63b.html#issuedrecovery), §4.2.1.2). Its verification "SHALL be subject to the throttling requirements in Sec. 3.2.2". Kratos's six digits, one-hour default and five tries per flow satisfy the letter of this. Whether your whole deployment satisfies the throttling requirement depends on what sits in front of Kratos (see "Where the protection stops").

### The actors and what each trusts

| Actor | Does | Trusts |
|---|---|---|
| Asha's browser | Starts the flow, holds the anti-CSRF cookie, submits the code | Kratos's pages and the email it receives |
| Asha's mailbox | Receives the code or link | The mail provider; anything that can read it can recover the account |
| Kratos | Creates flows, generates and HMACs secrets, queues messages, checks submissions, issues the session | That control of the address equals control of the account. **This is the assumption the whole flow rests on** |
| Courier | Pulls queued messages from the database and hands them to SMTP or an HTTP API | The SMTP relay or HTTP endpoint it is configured with |
| SMTP relay or email API | Delivers mail | Its own sender authentication (SPF and DKIM, the DNS records and signatures that let receiving servers check a sender's domain) |
| Mallory | Knows Asha's address, can start flows, can send phishing mail | That some step leaks, is guessable, or is not rate-limited |

### The recovery flow, request by request

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant K as Kratos (auth.example.com)
    participant Q as Courier queue
    participant M as Asha's mailbox
    B->>K: GET /self-service/recovery/browser
    K-->>B: flow (state choose_method) + csrf_token cookie
    B->>K: POST /self-service/recovery?flow=F (email, csrf_token)
    K->>Q: store "recovery_code" message (code HMAC in DB)
    K-->>B: flow (state sent_email), same message for any address
    Q->>M: SMTP: "Use code 123456 to recover access"
    B->>K: POST /self-service/recovery?flow=F (code, csrf_token)
    K-->>B: 303 to settings UI (or 422 browser_location_change_required) + Set-Cookie ory_kratos_session
    B->>K: POST /self-service/settings?flow=S (new password)
    K-->>B: settings flow, state success
```

After a correct code, Kratos does four things (`recoveryIssueSession` in `selfservice/strategy/code/strategy_recovery.go`): marks the flow `passed_challenge`, creates a session at authentication assurance level 1 (AAL1, one factor; [[08 - MFA, Passkeys and Step-Up in Kratos]]) whose authentication method is `code_recovery`, runs the after-recovery hooks, and creates a settings flow carrying the message "Please change your password … within the next 60.00 minutes". The 60 minutes is `selfservice.flows.settings.privileged_session_max_age` (default 1h): for that long the new session counts as freshly authenticated, so the settings flow will accept a new password without asking for the old one.

Recovery does **not** reset the password by itself. The user is logged in and invited to change it. If they close the tab, they keep a working session and their old password still works.

### The courier

Kratos never sends mail inside the HTTP request. The flow handler writes a message row (`courier_messages` table) and returns; a courier worker pulls queued messages and delivers them. You run the worker either inside the server with `kratos serve --watch-courier` (`cmd/serve/root.go`), which suits a single instance, or as its own process with `kratos courier watch`, which suits several Kratos replicas.

| Key | Default (v26.2.0 schema) | Meaning |
|---|---|---|
| `courier.delivery_strategy` | `smtp` | `smtp`, or `http` to POST each email to an API |
| `courier.smtp.connection_uri` | none | `smtps://` for implicit TLS, `smtp://` for STARTTLS. Certificate checks are on by default; `?disable_starttls=true` allows cleartext and `?skip_ssl_verify=true` turns verification off, both marked "NOT RECOMMENDED" in the schema |
| `courier.smtp.from_address` | `no-reply@ory.kratos.sh` | Change it, or your mail is sent "from" Ory's domain and fails SPF/DKIM checks |
| `courier.message_retries` | 5 | After this many failed sends the message is abandoned |
| `courier.worker.pull_wait` | `1s` | How often the worker polls the queue |
| `courier.channels` | none | Extra channels; in v26.2.0 only `id: sms` with `type: http` is allowed |

Queued and sent messages are visible through the admin API at `GET /admin/courier/messages` (`courier/handler.go`), which is the first place to look when "the email never arrived".

### Email templates

The built-in templates live in `courier/template/courier/builtin/templates/<name>/<valid|invalid>/` as Go templates: `email.subject.gotmpl`, `email.body.gotmpl` (HTML) and `email.body.plaintext.gotmpl`. The names that matter here are `recovery_code`, `verification_code`, `recovery` and `verification` (the last two are the link variants). `valid` is the message for a known address; `invalid` is the "someone tried to recover an account with this address" message for unknown ones.

You replace them in either of two ways:

- `courier.template_override_path`: a directory with the same layout, for example `/conf/courier-templates/recovery_code/valid/email.body.gotmpl`.
- `courier.templates.<name>.<valid|invalid>.email.{subject,body.html,body.plaintext}`: one URL per template, with `file://`, `https://` or `base64://` schemes.

Templates receive a model (`RecoveryCodeValidModel` in `courier/template/email/recovery_code_valid.go`): `To`, `RecoveryCode`, `Identity` (the identity as a map, so `{{ .Identity.traits.email }}` works), `RequestURL`, `TransientPayload` and `ExpiresInMinutes`. The verification model adds `VerificationURL`, and the link models carry `RecoveryURL` or `VerificationURL`. Built-in templates get the full `sprig` function library; templates loaded from overrides or URLs get sprig's "hermetic" subset, without functions that read the environment or the clock (`courier/template/load_template.go`).

> [!danger] Never build a link from `RequestURL`
> Kratos builds `RecoveryURL` and `VerificationURL` from `serve.public.base_url` (`SelfServiceLinkMethodBaseURL` in `driver/config/config.go`), not from the request. `RequestURL` is different: it records the `Host` and `X-Forwarded-Host` the request arrived with. Step 9 of the demo shows a flow whose `request_url` is `https://evil.example/...` because Mallory forged those headers. A custom template that writes `<a href="{{ .RequestURL }}...">` sends Asha a link to Mallory's site. This is the host-header injection the OWASP Forgot Password Cheat Sheet warns about: "Don't rely on the Host header while creating the reset URLs" ([OWASP Forgot Password Cheat Sheet, URL Tokens](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html#url-tokens)).

> [!warning] Trap: the default subject line contains the code
> The built-in subjects are "Use code {{ .RecoveryCode }} to recover access to your account" and "Use code {{ .VerificationCode }} to verify your account". Subjects show up in lock-screen notifications and mail previews, so anyone glancing at Asha's phone sees a live recovery code. That only helps someone holding the browser that started the flow, but that includes Mallory if she started it. Override the subject if this matters to you.

## Seeing it: recovery and verification against real Kratos

The demo runs Kratos v26.2.0 with an in-memory database, a code-based configuration and a tiny SMTP server that saves every message as a file. A Python script plays several browsers (one cookie jar each, JSON requests, redirects not followed) and walks through registration, verification, recovery, enumeration, code guessing, an admin-issued code, the link method and a forged-host request.

> [!info] Why not Mailpit?
> Mailpit is the usual development mail catcher ([axllent/mailpit](https://github.com/axllent/mailpit); `docker run -p 127.0.0.1:8025:8025 -p 127.0.0.1:1025:1025 axllent/mailpit:v1.33.1`, a release from 2026-11-07 whose image tag exists on Docker Hub) and it is the better choice when you want a web inbox. The captured run below uses a 90-line Go SMTP sink (`mailsink/main.go` in the demo folder) so the demo has no container dependency and the script can read each message from disk. To use Mailpit instead, point `courier.smtp.connection_uri` at its SMTP port and read messages from its REST API.

`kratos.yml`:

```yaml
dsn: memory
serve:
  public:
    base_url: http://127.0.0.1:21000/
    host: 127.0.0.1
    port: 21000
  admin:
    host: 127.0.0.1
    port: 21001
identity:
  default_schema_id: person
  schemas:
    - id: person
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: http://127.0.0.1:21009/
  allowed_return_urls: [http://127.0.0.1:21009/]
  methods:
    password:
      enabled: true
    code:
      enabled: true
      config:
        lifespan: 15m
    link:
      enabled: true
  flows:
    registration:
      ui_url: http://127.0.0.1:21009/registration
      after:
        password:
          hooks:
            - hook: session
            - hook: show_verification_ui
    login:
      ui_url: http://127.0.0.1:21009/login
    settings:
      ui_url: http://127.0.0.1:21009/settings
    verification:
      enabled: true
      use: code
      ui_url: http://127.0.0.1:21009/verification
    recovery:
      enabled: true
      use: code
      ui_url: http://127.0.0.1:21009/recovery
      after:
        hooks:
          - hook: revoke_active_sessions
courier:
  smtp:
    connection_uri: smtp://127.0.0.1:21002/?disable_starttls=true
    from_address: no-reply@auth.example.com
    from_name: Example Auth
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log:
  level: info
  format: json
  leak_sensitive_values: false
```

Nothing listens on port 21009: the UI URLs only need to exist as redirect targets, because the script asks Kratos for JSON. `disable_starttls=true` is acceptable here only because the SMTP server is on loopback.

`run.sh` starts the mail sink and Kratos, runs the code scenarios, then restarts Kratos with two settings overridden through environment variables (Kratos maps `SELFSERVICE_FLOWS_RECOVERY_USE` to `selfservice.flows.recovery.use`) and runs the link scenarios:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
RUN=$(mktemp -d -p . tmp.XXXX)
trap 'kill $(jobs -p) 2>/dev/null; wait 2>/dev/null; rm -rf "$RUN"' EXIT
(cd mailsink && go build -o "../$RUN/mailsink" .) || exit 1
"$RUN/mailsink" -addr 127.0.0.1:21002 -dir "$RUN/mail" > "$RUN/mailsink.log" 2>&1 &
start_kratos() {
  "$KRATOS" serve --dev --watch-courier -c kratos.yml > "$RUN/kratos.log" 2>&1 &
  KPID=$!
  for i in $(seq 1 60); do curl -sf http://127.0.0.1:21000/health/ready >/dev/null && return; sleep 0.5; done
  echo "kratos did not start"; cat "$RUN/kratos.log"; exit 1
}
start_kratos
python3 demo.py "$RUN/mail" code
kill $KPID; wait $KPID 2>/dev/null
export SELFSERVICE_FLOWS_RECOVERY_USE=link SELFSERVICE_FLOWS_RECOVERY_NOTIFY_UNKNOWN_RECIPIENTS=true
start_kratos
python3 demo.py "$RUN/mail" link
```

The core of `demo.py`, abridged (printing and error handling removed, so the lines are not verbatim; the `Browser` helper in `kratos_browser.py` is a cookie jar plus JSON; `csrf()` pulls the hidden `csrf_token` node out of a flow; the full script is in the demo folder):

```python
# 3. recovery by code, in a fresh browser
b = Browser(PUBLIC)
_, _, rf = b.call("GET", "/self-service/recovery/browser")
st, _, rf = b.call("POST", f"/self-service/recovery?flow={rf['id']}",
                   {"method": "code", "email": "asha@example.com", "csrf_token": csrf(rf)})
code = mailbox.six_digits(show_mail(2))
# a second browser that knows the flow id and the code, but has none of b's cookies
other = Browser(PUBLIC)
ost, _, of = other.call("GET", f"/self-service/recovery/flows?id={rf['id']}")
other.call("POST", f"/self-service/recovery?flow={rf['id']}", {"method": "code", "code": code, "csrf_token": ""})
# the real browser submits the code
st, h, out = b.call("POST", f"/self-service/recovery?flow={rf['id']}",
                    {"method": "code", "code": code, "csrf_token": csrf(rf)})

# 6. Mallory starts a flow for Asha's address and guesses
for guess in ["000000", "111111", "222222", "333333", "444444", "555555"]:
    st, h, out = m.call("POST", f"/self-service/recovery?flow={rf['id']}",
                        {"method": "code", "code": guess, "csrf_token": csrf(rf)})

# 9. forged Host and X-Forwarded-Host
forged = {"Host": "evil.example", "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https"}
_, _, rf = m.call("GET", "/self-service/recovery/browser", headers=forged)
m.call("POST", f"/self-service/recovery?flow={rf['id']}",
       {"method": "link", "email": "asha@example.com", "csrf_token": csrf(rf)}, headers=forged)
```

Output (Kratos built from the v26.2.0 tag with `go build -tags sqlite`, Go 1.27.4, Python 3.13, captured 2026-11-29):

```text
== 1. Asha registers with a password (browser flow, JSON)
   200 identity verifiable_addresses: [('asha@example.com', 'sent', False)]
   continue_with: [('redirect_browser_to', None), ('show_verification_ui', 'asha@example.com')]
   mail #1 to=asha@example.com subject="Use code 468923 to verify your account"
   | Verify your account with the following code:
   | 468923
   | or clicking the following link:
   | http://127.0.0.1:21000/self-service/verification?code=468923&flow=f19ef1cb-1f36-465f-a1a7-ad099429f9a8
   | If this was not you, do nothing. This code / link expires in 15 minutes.
== 2. Asha submits the verification code
   flow state before: sent_email
   200 flow state after: passed_challenge ['1080002 You successfully verified your email address.']
   admin view: asha@example.com status completed verified True verified_at set: True
   recovery_addresses: [('asha@example.com', 'email')]
== 3. Asha forgot her password: recovery by code (new browser, not logged in)
   flow state choose_method active method code expires_at set: True
   200 state sent_email ['1060003 An email containing a recovery code has been sent to the email address you provided. If you have not received an email, check the spelling of the address and make sure to use the address you registered with.']
   mail #2 to=asha@example.com subject="Use code 104914 to recover access to your account"
   | Recover access to your account by entering the following code:
   | 104914
   | If this was not you, do nothing. This code expires in 15 minutes.
   another browser with the flow id and the right code: GET flow 403 | submit 403 security_csrf_violation
   422 {"error": {"id": "browser_location_change_required", "code": 422, "status": "Unprocessable Entity", "reason": "In order to complete this flow please redirect the browser to: http://127.0.0.1:21009/settings?flow=f9e50b05-3f86-4035-8e47-e1edcc2eebe9", "message": "browser location change required"}, "redirect_browser_to": "http://127.0.0.1:21009/settings?flow=f9e50b05-3f86-4035-8e47-e1edcc2eebe9"}
   cookies now: ['csrf_token_be5f58b3322ff5b3fd66d0ab12f729d4dc02a362e489262566f73d8d70a7abc6', 'ory_kratos_session']
   redirect_browser_to: http://127.0.0.1:21009/settings?flow=f9e50b05-3f86-4035-8e47-e1edcc2eebe9
== 4. Asha sets a new password in the settings flow Kratos created
   settings flow messages: ['1060001 You successfully recovered your account. Please change your password or set up an alternative login method (e.g. social sign in) within the next 60.00 minutes.']
   200 state success ['1050001 Your changes have been saved!']
   whoami: aal aal1 methods ['code_recovery']
   the session from step 1 (another device), after recovery: 401
== 5. Someone requests recovery for an address that has no account
   200 state sent_email ['1060003 An email containing a recovery code has been sent to the email address you provided. If you have not received an email, check the spelling of the address and make sure to use the address you registered with.']
   new mails: 0
== 6. Mallory guesses codes for Asha's recovery flow
   guess 000000: 200 ['4060006 The recovery code is invalid or has already been used. Please try again.']
   guess 111111: 200 ['4060006 The recovery code is invalid or has already been used. Please try again.']
   guess 222222: 200 ['4060006 The recovery code is invalid or has already been used. Please try again.']
   guess 333333: 200 ['4060006 The recovery code is invalid or has already been used. Please try again.']
   guess 444444: 200 ['4060006 The recovery code is invalid or has already been used. Please try again.']
   guess 555555: 303 Location: /self-service/recovery/flows?id=6cf61ba3-0288-4676-9e9d-8a33264a9546
     new flow: True state choose_method ['4000001 The request was submitted too often. Please request another code.']
   mail #3 to=asha@example.com subject="Use code 146489 to recover access to your account"
   | Recover access to your account by entering the following code:
   | 146489
   | If this was not you, do nothing. This code expires in 15 minutes.
   the real code, sent to the old flow: 303 Location: /self-service/recovery/flows?id=87776902-a4fb-496c-9d98-1cde6ee507f0
     ['4000001 The request was submitted too often. Please request another code.']
== 7. Ravi (admin) creates a recovery code for Asha
   201 {'recovery_link': 'http://127.0.0.1:21009/recovery?flow=...', 'recovery_code': '466462', 'expires_at': '2026-12-03T22:45:13.860899481Z'}
== 8. Same recovery, now with use: link and notify_unknown_recipients: true
   flow active method: link nodes: ['csrf_token', 'email', 'method']
   200 state sent_email ['1060002 An email containing a recovery link has been sent to the email address you provided. If you have not received an email, check the spelling of the address and make sure to use the address you registered with.']
   mail #4 to=asha@example.com subject="Recover access to your account"
   | Recover access to your account by clicking the following link:
   | http://127.0.0.1:21000/self-service/recovery?flow=ee5da6db-0834-4b4c-9712-472ba0777928&token=EJCL5LBYafSJavE5OS8fmrYCbiWzfv07
   | If this was not you, do nothing. This link expires in 60 minutes.
   a different browser opens the link: 303 Location: http://127.0.0.1:21009/settings?flow=6952b689-dc5d-4610-8191-19f177f7f841
   cookies in that browser: ['csrf_token_be5f58b3322ff5b3fd66d0ab12f729d4dc02a362e489262566f73d8d70a7abc6', 'ory_kratos_session']
   the same link again: 303 Location: http://127.0.0.1:21009/recovery?flow=1d182997-efff-440e-ac49-b1122d711ea4
     ['4060004 The recovery token is invalid or has already been used. Please retry the flow.']
   unknown address: 200 state sent_email
   mail #5 to=nobody@example.com subject="Account access attempted"
   | Hi,
   | you (or someone else) entered this email address when trying to recover access to an account.
   | However, this email address is not on our database of registered users and therefore the attempt has failed.
   | If this was you, check if you signed up using a different address.
   | If this was not you, please ignore this email.
== 9. Mallory asks for Asha's link with forged Host and X-Forwarded-Host headers
   200 state sent_email | flow request_url: https://evil.example/self-service/recovery/browser
   mail #6 to=asha@example.com subject="Recover access to your account"
   | Recover access to your account by clicking the following link:
   | http://127.0.0.1:21000/self-service/recovery?flow=184e9ea4-b386-452e-888f-3f4d5142110f&token=zNcNLmThciO3G7XQch91CE0xRWNvAHAg
   | If this was not you, do nothing. This link expires in 60 minutes.
```

Two consecutive runs produced the same output apart from random values: flow IDs, codes, link tokens and the admin code's `expires_at`.

### Reading the output

**Verification (steps 1 and 2).** Registration put the address in state `sent`, unverified, and Kratos emailed a code without being asked. When verification is enabled, Kratos inserts its verification hook in front of every other after-registration hook (`driver/registry_default_registration.go`, next to the comment "If you remove this, no verification emails / sms will be sent post-registration"). The `show_verification_ui` hook only adds the `continue_with` entry that tells the UI which verification flow to show. After Asha typed the code, the admin API showed the address as `completed`, `verified: true`, with a `verified_at` timestamp. The verification email also carries a link that submits the same code, so the user can click instead of typing.

**The code is bound to the browser (step 3).** A second browser that knew the flow ID and the correct code got 403 twice: it could not even read the flow, and its submission failed the CSRF check (`security_csrf_violation`). Only the browser holding the flow's anti-CSRF cookie could use the code. The CSRF rejection happened before the code was checked, so it did not use up one of the five attempts: Asha's own submission still succeeded.

**What a successful recovery returns (step 3).** Because the script sent JSON, Kratos answered `422 browser_location_change_required` with `redirect_browser_to` pointing at the settings UI. A plain HTML form submission gets a `303` to the same URL instead. Either way the browser now holds `ory_kratos_session`.

**The recovered session (step 4).** The settings flow accepted a new password without asking for the old one, because the session was minutes old. `whoami` reports AAL1 and the method `code_recovery`, so an application can tell a recovered session from a password login. The step-1 session, standing in for Asha's laptop, returned 401 after recovery only because of the `revoke_active_sessions` hook in the config. With the hook removed from `kratos.yml` (exercise 1), the same check returns 200 (re-run on 2026-12-04): a stolen session survives Asha's recovery.

**Enumeration (step 5).** Recovery for `nobody@example.com` returned the same status, state and message as for Asha, and no email was sent (`notify_unknown_recipients` defaults to false). Mallory cannot learn from the response whether an account exists. The demo did not measure response times, and the unknown-address path does less work (`SendRecoveryCode` in `selfservice/strategy/code/code_sender.go` returns early), so a timing difference may exist. Treat it as unverified. None of this depends on `security.account_enumeration.mitigate` (default `false`, `driver/config/config.go`): in v26.2.0 that setting is not read anywhere in the recovery or verification code (it affects only identifier-first login and the two-step registration form, [[04 - Registration and Login]]), so recovery answers known and unknown addresses alike whatever it is set to. Verification works the same way: `SendVerificationCode` also returns early for an unknown address and sends the `invalid` template only if `selfservice.flows.verification.notify_unknown_recipients` (default `false`) is set.

**Guessing (step 6).** Five wrong guesses each returned `200` with "invalid or has already been used". The sixth submission returned `303` to a brand-new flow with "The request was submitted too often". The counter is incremented before the code is compared (`incrementOTPCodeSubmitCount` in `persistence/sql/persister_code.go`), so the sixth guess was not even checked. Asha's real code, sent to the old flow afterwards, met the same refusal: the flow is dead once the limit is passed.

**Admin recovery (step 7).** `POST /admin/recovery/code` returned a code and a link to the recovery UI. Ravi passes both to Asha out of band, for example after verifying her identity on a call. Admin codes do not mark the address verified, because nobody proved control of it (`recoveryUseCode` checks `RecoveryCodeTypeSelfService`).

**Links are bearer credentials (step 8).** A different browser, with none of the first browser's cookies, opened the link and was logged in: it received `ory_kratos_session` and a redirect to settings. Opening the same link again failed with "invalid or has already been used", so links are single-use. Note "expires in 60 minutes": the link lifespan comes from `selfservice.methods.link.config.lifespan`, not from the 15-minute code lifespan in the config.

**Unknown recipients (step 8).** With `notify_unknown_recipients: true`, the unknown address received the `invalid` template, "Account access attempted". That warns someone who mistyped their address, and it can also be used to send unsolicited mail to any address, which is why it is off by default. Kratos sends this notice only by email, never by SMS (the comment in `SendRecoveryCode`: "we pay per SMS sent").

**Forged host (step 9).** The flow recorded `request_url: https://evil.example/...`, so Kratos did read the forged headers. But the link in the email still pointed at `http://127.0.0.1:21000/`, the configured `serve.public.base_url`. The built-in templates are safe. Custom templates that use `RequestURL` are not.

## Where the protection stops

> [!danger] No per-account rate limit in open-source Kratos
> The five-attempt limit is per flow. Mallory can start a new flow for `asha@example.com` as often as she likes. Each one sends Asha a new code and gives Mallory five more guesses at it. Five guesses against a million possible codes is a 1 in 200,000 chance per flow, so roughly 140,000 flows give her an even chance, and every flow also lands an email in Asha's inbox. The `x-ory-ratelimit-bucket` annotations in the v26.2.0 handlers (`selfservice/flow/recovery/handler.go`) are used by Ory Network's own edge. Open-source Kratos has no rate limiting. Put a limit in front of `POST /self-service/recovery`, `POST /self-service/verification` and `POST /self-service/login`, keyed by client IP and by the submitted address (the address requires a proxy that can read the body, or a check in your own UI server). OWASP asks for exactly this: "rate-limiting on a per-account basis, requiring a CAPTCHA, or other controls" ([Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html#forgot-password-request)).

> [!warning] Trap: no "your account was recovered" notification
> NIST requires that "account recovery SHALL cause a notification to be sent to the subscriber" ([SP 800-63B-4, Account Recovery Notification](https://pages.nist.gov/800-63-4/sp800-63b.html#recoverynotification)), and OWASP says to "Send the user an email informing them that their password has been reset". Kratos v26.2.0 has no built-in template for it: the builtin templates are `login_code`, `otp`, `recovery`, `recovery_code`, `registration_code`, `verification` and `verification_code`. Add an after-recovery `web_hook` (and an after-settings `web_hook` on the password method) that sends the notice from your own service ([[09 - Hooks, Webhooks and Customization]]).

> [!warning] Trap: email-only recovery is single-factor
> Recovery by an emailed code gives an AAL1 session. If Asha has a second factor and `selfservice.flows.settings.required_aal` is `highest_available`, the settings flow will demand that factor before she can change anything, which is correct but surprises people who lost their phone. If `required_aal` is `aal1`, anyone with Asha's mailbox can remove her second factor. Decide which you want, and offer lookup secrets (printed recovery codes) so that losing a phone is not an account loss ([[08 - MFA, Passkeys and Step-Up in Kratos]]). NIST's "Recovery at AAL2" section requires two recovery codes from different methods, or one recovery code plus a single-factor authenticator, or repeated identity proofing; a mailbox alone does not meet it.

## How it looks in Ory

Everything above is Kratos. This section is the configuration and API reference for these flows in v26.2.0.

**Configuration keys** (`embedx/config.schema.json`):

| Key | Default | Notes |
|---|---|---|
| `selfservice.flows.verification.enabled` | `false` | Turns on automatic verification mail after registration and after address changes in settings |
| `selfservice.flows.verification.use` | `code` | `code` or `link` |
| `selfservice.flows.verification.lifespan` | `1h` | Lifetime of the flow (the UI interaction), separate from the code's lifetime |
| `selfservice.flows.verification.after.hooks` | none | `web_hook` only |
| `selfservice.flows.verification.notify_unknown_recipients` | `false` | Sends the verification `invalid` template to unknown addresses |
| `selfservice.flows.recovery.enabled` | `false` | |
| `selfservice.flows.recovery.use` | `code` | |
| `selfservice.flows.recovery.lifespan` | `1h` | |
| `selfservice.flows.recovery.notify_unknown_recipients` | `false` | Sends the `invalid` template to unknown email addresses |
| `selfservice.flows.recovery.after.hooks` | none | `web_hook` and `revoke_active_sessions` |
| `selfservice.methods.code.config.lifespan` | `1h` | |
| `selfservice.methods.code.config.max_submissions` | `5` | Range 1 to 255 |
| `selfservice.methods.link.config.lifespan` | `1h` | |
| `selfservice.methods.link.config.base_url` | none | Deprecated: "This option has no effect" |
| `feature_flags.choose_recovery_address` | `false` | Recovery "v2": lets the user pick which recovery address, including SMS, receives the code |

**Endpoints:**

| Endpoint | Side | Purpose |
|---|---|---|
| `GET /self-service/recovery/browser`, `/api` | public | Start a recovery flow. Refused when the request already has a session (`IsNotAuthenticated` in `selfservice/flow/recovery/handler.go`) |
| `GET /self-service/recovery/flows?id=` | public | Fetch the flow for rendering |
| `POST /self-service/recovery?flow=` | public | Submit the address, then the code; `GET` with `token=` for links |
| `GET /self-service/verification/browser`, `/api`, `/flows?id=`, `POST /self-service/verification?flow=` | public | The same for verification |
| `POST /admin/recovery/code`, `POST /admin/recovery/link` | admin | Issue a recovery code or link for an identity, with optional `expires_in` |
| `GET /admin/courier/messages`, `/admin/courier/messages/{id}` | admin | Inspect the outbox |

**Login gate.** The `require_verified_address` hook on the login flow (`selfservice/hook/require_verified_address.go`) refuses to finish a login while the identifier is unverified. In v26.2.0 it answers with a `continue_with` entry pointing at a fresh verification flow rather than a plain error, unless `feature_flags.legacy_require_verified_login_error` is set.

**Native apps.** API flows work with codes, but only with a feature flag that is off by default. `native.sh` in the demo folder runs a native (API) recovery twice, with `feature_flags.use_continue_with_transitions` off and on (captured 2026-11-29, Kratos v26.2.0):

```text
== use_continue_with_transitions=false
HTTP 422
{"error":"browser_location_change_required","redirect_browser_to":"http://127.0.0.1:21009/settings?flow=9f9ef570-079c-425a-ae96-7caf307ccf82"}
== use_continue_with_transitions=true
HTTP 200
{"state":"passed_challenge","continue_with":[{"action":"set_ory_session_token","has_token":true,"settings_flow":false},{"action":"show_settings_ui","has_token":false,"settings_flow":true}]}
```

With the flag off, the native app receives a browser redirect error and **no session token**: the token is added to the flow's `continue_with` but the flow is never written to the response (the `else` branch of `recoveryIssueSession`). With the flag on, the app gets the token (`set_ory_session_token`) and the settings flow to continue in (`show_settings_ui`). If you build native recovery, set `feature_flags.use_continue_with_transitions: true`.

## In the homelab

The homelab repository has no mail server or mail relay configured (a search of `~/github/lab` for SMTP and common mail services finds nothing). Before Kratos can send real recovery mail in the capstone, you need a sending service with SPF and DKIM for `sanskararora.in`, and you need to decide whether recovery is offered at all. For a homelab with one or two users, admin-issued recovery codes (`POST /admin/recovery/code`) and printed lookup secrets are a legitimate alternative to email. That decision belongs to [[03 - Capstone Identity Schema and Data Model]].

## Failure modes

| Symptom | Likely cause |
|---|---|
| No email arrives, nothing in the Kratos log | The courier is not running: no `--watch-courier` and no `kratos courier watch` process |
| Messages pile up in `GET /admin/courier/messages` with status `abandoned` | SMTP refused them five times (`message_retries`): wrong credentials, TLS verification failure, or a relay that rejects `from_address` |
| Mail lands in spam or is rejected | `from_address` left at `no-reply@ory.kratos.sh`, or no SPF/DKIM for your sending domain |
| Every code submission fails with a CSRF error | The UI renders the flow from a different hostname than the one the browser uses, or does not forward cookies ([[06 - CSRF]]) |
| "The request was submitted too often" for a real user | Five wrong attempts in that flow; the user must request a new code |
| The link in the email points at an internal hostname | `serve.public.base_url` is unset or set to the internal service name |
| A user recovers, but the attacker's session keeps working | No `revoke_active_sessions` hook after recovery |
| Recovery succeeds but the user never changes the password | Recovery only issues a session; nothing forces the settings step |
| A starting recovery flow redirects straight away | The browser already has a session; recovery refuses authenticated requests |

## Debugging

- **Check the outbox first.** `curl http://127.0.0.1:4434/admin/courier/messages` shows every queued, sent and abandoned message with its recipient and template type. If the message is not there, the flow never asked for it; if it is there and not sent, the problem is delivery.
- **Read the flow, not just the HTTP status.** For JSON requests, wrong codes return `200` with an error message in `ui.messages` (HTML form posts get a `303` back to the UI), so a script that checks only the status will think it succeeded. Look for message IDs: `4060006` invalid code, `4000001` submitted too often, `4060004` invalid link token, `1060001` recovery successful.
- **Codes are not in the logs by default.** The sender logs them with `WithSensitiveField`, which is redacted unless `log.leak_sensitive_values` is true. Turn it on only on a development machine.
- **For templates, render before you deploy.** A template that fails to parse makes the courier fail the message, not the HTTP request, so the user sees "email sent" and gets nothing. Check `GET /admin/courier/messages` after the first test send.

## When to use codes or links

| Situation | Choose | Why |
|---|---|---|
| Browser app, users mostly on one device | `code` (the default) | Bound to the starting browser; a leaked email alone is not enough |
| Native mobile app (API flows) | `code` | Links end in a browser redirect |
| Users open mail on their phone and finish on the laptop | `link` | A code would force them to type it, which is fine; a link works across devices. Accept that the email is now a bearer credential |
| Corporate mail with link-scanning security gateways | `code` | Scanners that follow links can consume single-use links before the user does |
| Very small user base you know personally | Admin-issued codes plus lookup secrets, recovery disabled | Removes the public recovery surface entirely |
| SMS as the recovery channel | `code` with `via: sms` and `feature_flags.choose_recovery_address` | Only codes are sent over SMS; mind SIM-swap risk and NIST's 10-minute limit for codes sent by text |

## Key takeaways

- Verification proves control of an address and flips a flag. Recovery proves control of an address and hands out a session. Recovery is the more dangerous flow.
- Kratos defaults to six-digit codes for both flows. A code is bound to the flow, and the flow to the browser through the anti-CSRF cookie, so a leaked code is useless without that browser.
- Links carry about 190 bits and work in any browser. They are bearer credentials until used or expired.
- Codes and link tokens are stored as HMAC-SHA-512/256 values keyed with `secrets.cookie`, and codes allow five submissions per flow.
- The courier sends asynchronously. Run it (`--watch-courier` or `kratos courier watch`), set a real `from_address`, and inspect `/admin/courier/messages` when mail goes missing.
- Links are built from `serve.public.base_url`, so forged `Host` headers do not reach the email, unless a custom template uses `RequestURL`.
- Recovery gives an AAL1 `code_recovery` session and a privileged settings window. It does not revoke other sessions unless you add `revoke_active_sessions`, and it sends no "your account was recovered" notice unless you add a web hook.
- Open-source Kratos has no rate limiting. Put per-IP and per-address limits in front of the recovery and verification endpoints.

## Common misconceptions

- **"Recovery resets the password."** It logs the user in and offers a settings flow. The old password stays valid until the user changes it.
- **"A six-digit code is too weak."** Six digits is what NIST requires for issued recovery codes, and it is safe because each flow allows five guesses and the code only works in the browser that started the flow. The weakness is unlimited new flows, which is a rate-limiting problem.
- **"Links and codes are equally safe."** A link works for anyone who has it. A code works only in one browser.
- **"Kratos tells attackers which emails are registered."** Not through the recovery response: known and unknown addresses get the same answer, and unknown addresses get no mail unless you enable `notify_unknown_recipients`.
- **"Changing the password logs out the attacker."** Only if a `revoke_active_sessions` hook runs, after recovery or after the settings password method.
- **"Verification is required for login."** Only if you add the `require_verified_address` hook to the login flow.

## Self-check questions

1. In step 3, a second browser held the right code and the flow ID. Why did it fail, and why did that failure not use up one of Asha's five attempts?
2. What exactly does Kratos do after a correct recovery code, and what does it not do?
3. Why was the step-1 session rejected after recovery in the captured run, and what happens without that configuration?
4. Mallory cannot guess a code within five attempts. How can she still mount a guessing attack, and how do you stop it?
5. Why did the forged `Host` header not change the link in step 9, and how could a template change make it dangerous?
6. Name two reasons to prefer codes over links and one reason to prefer links.

> [!success]- Answers
> 1. The code belongs to one flow, and a browser flow requires the anti-CSRF cookie that was set in the browser that created it. The second browser had no such cookie, so even fetching the flow returned 403 and the submission failed with `security_csrf_violation`. The CSRF check runs before the code is compared and before the submission counter is incremented, so it did not count.
> 2. It marks the flow as passed, creates an AAL1 session with method `code_recovery`, runs after-recovery hooks, issues the session cookie (or token for API flows), creates a settings flow and points the browser at it with a "change your password within 60 minutes" message. It does not change the password, does not revoke other sessions by default, and does not send a notification.
> 3. The configuration has a `revoke_active_sessions` hook under `selfservice.flows.recovery.after.hooks`. Without it (exercise 1), the old session keeps returning 200, so an attacker's stolen session would survive the user's recovery.
> 4. The limit is per flow. She starts new flows for Asha's address over and over, getting five guesses at a new code each time, while flooding Asha's inbox. Stop it with rate limits in front of Kratos keyed by IP and by target address, plus monitoring of recovery volume per address.
> 5. Kratos builds `RecoveryURL` from `serve.public.base_url`, not from the request. The flow's `request_url` did record the forged host, and a custom template that builds links from `RequestURL` would send Asha to `evil.example`.
> 6. Codes are bound to the starting browser (a leaked email is not enough) and they work in API flows; link-scanning mail gateways cannot consume them. Links work across devices, so a user who opens mail on another device can still finish.

## Exercises

1. Remove the `revoke_active_sessions` hook from `kratos.yml`, rerun the demo, and confirm that step 4 prints 200 for the old session. Then add the hook under `selfservice.flows.settings.after.password.hooks` instead and check whether a plain password change (not recovery) now revokes other sessions.
2. Override the `recovery_code/valid` subject with `courier.template_override_path` so that it no longer contains the code. Rerun and check the subject in `mail/`.
3. Set `selfservice.methods.code.config.max_submissions: 3` and rerun step 6. Count how many guesses are evaluated.
4. Write a small reverse proxy in Go in front of Kratos that allows three `POST /self-service/recovery` requests per minute per client IP, and show step 6 failing to start new flows quickly.
5. Turn on `feature_flags.choose_recovery_address`, give the schema a second recovery address, and capture the new screens' flow states.

## What changed in your mental model?

Before: "forgot password" is a utility feature, an email with a link. After: recovery is an authentication method, the weakest one the account has, and it decides the real security level of every account. What matters is what the secret is bound to (a browser, or nobody), how many guesses an attacker gets per address rather than per flow, what the recovered session can change, which old sessions survive, and who gets told afterwards.

## Can you explain this to a teammate?

A teammate wants to switch Kratos recovery from codes to links "because users hate typing codes". Using steps 3 and 8 of the output, explain in two minutes what the team gains and loses, and which two pieces of configuration should be in place either way.

## Red-team this design

> A SaaS team runs Kratos with `recovery.use: link`, `methods.link.config.lifespan: 72h` "so links in weekend emails still work", and a custom recovery template whose button is `<a href="{{ .RequestURL }}/recover?token=...">` built from a copied blog example. Kratos sits behind a proxy that forwards `X-Forwarded-Host` unchanged. There is no rate limiting. After recovery, users land on the dashboard, and the settings `required_aal` is `aal1`. Sessions last 30 days and there are no after-recovery hooks.

What can go wrong?

> [!success]- Discussion
> - **Host-header injection:** Mallory requests recovery for Asha with `X-Forwarded-Host: evil.example`. The template builds the button from `RequestURL`, so Asha's email links to Mallory's site, which captures the token and redeems it at the real Kratos. Use `{{ .RecoveryURL }}`, and strip or overwrite forwarding headers at the proxy.
> - **72-hour bearer links:** every forwarded email, mail-archive search or link-scanning gateway is an account takeover for three days. NIST caps emailed codes at 24 hours. Keep links short-lived, or use codes.
> - **No rate limiting:** Mallory can flood any user with recovery emails and, with codes, guess across unlimited flows. Limit by IP and by address.
> - **`required_aal: aal1` in settings:** whoever gets the link can remove Asha's second factor and change her password. Use `highest_available`, and give users lookup secrets.
> - **No `revoke_active_sessions`:** if Mallory already had a session, Asha's recovery does not end it, and a 30-day lifespan keeps it alive.
> - **No notification:** Asha never learns her account was recovered. Add a web hook that emails all her verified addresses.
> - **Dashboard after recovery:** users skip the password change, so the old (possibly leaked) password stays valid.

## Common interview and system-design question

*"Design a secure password-reset flow."* A strong answer separates verification from recovery and treats recovery as an authentication method. It covers: identical responses for known and unknown accounts (and similar timing); a high-entropy single-use secret, stored hashed, sent through a side channel, with a short expiry; binding the secret to the requesting browser when possible (codes in a CSRF-protected flow) and the trade-offs of links; links built from configured URLs, never the `Host` header; per-account and per-IP rate limits, not just per-attempt limits; a restricted, short-lived session after recovery that can only set new credentials; revoking other sessions and outstanding codes; notifying the user through every verified channel; and stronger recovery (lookup secrets, two independent codes) for accounts with MFA. Naming Kratos specifics (code versus link, `revoke_active_sessions`, `notify_unknown_recipients`, the courier) shows practical experience.

## What to build next

Run [[Lab 07 - Kratos End to End]], which wires these flows into the reference UI with a real inbox so you can see the screens behind each state. Then read [[07 - Social Sign-In and Account Linking]], where verified addresses decide whether a social login may be linked to an existing account.

**Next:** [[07 - Social Sign-In and Account Linking]]
