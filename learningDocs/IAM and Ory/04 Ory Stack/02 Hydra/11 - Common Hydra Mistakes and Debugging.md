#iam-ory #ory-stack #hydra

# Common Hydra mistakes and debugging

> [!abstract] What you will learn
> - A method for debugging any Hydra problem: find which leg of the flow failed, read the error where Hydra put it, then confirm in Hydra's log.
> - The 25 errors people hit most often with Hydra v26.2.0, each provoked against a live Hydra, with the exact error text and the fix.
> - Why some errors go to Hydra's own error page and never reach your application, and which ones reach the client as a redirect.
> - The mistakes Hydra does not report as errors at all: missing refresh tokens, extra granted scopes, silently skipped logouts, stale `kid` values.
> - How to read Hydra's logs (levels, stack traces, redacted values) and when to turn on debug output safely.
> - A symptom-to-cause table that collects the failure modes found across the whole Hydra sub-module.

## The problem

Hydra is strict, and its error messages are good once you know where to look. The difficulty is that an OAuth 2.0 flow crosses five parties (browser, application, Hydra's public API, your login and consent UI, Hydra's admin API), and the error surfaces in a different place depending on which leg failed. A developer who only looks at the application's log sees "login failed" while the real message sits in a query string on Hydra's error page, in a JSON body from the token endpoint, or in Hydra's log. This chapter gives you a map from symptom to leg to fix.

## A debugging method

1. **Find the leg.** Open DevTools with "Preserve log" on and repeat the flow ([[01 - Browser DevTools for Identity]], [[03 - Tracing OAuth and OIDC Redirect Chains]]). The last successful hop tells you which leg broke: the authorization request, the login UI, the consent UI, the redirect back to the application, or the back-channel token request.
2. **Read the error where Hydra put it.**

| Leg | Where the error appears |
|---|---|
| Authorization request with a bad `client_id` or `redirect_uri` | Hydra's error page (`urls.error`, default `/oauth2/fallbacks/error` on the public port), with `error` and `error_description` in the query string. Never at the client |
| Any other authorization error | A redirect to the client's `redirect_uri` with `error` and `error_description` (and `state`) |
| Login, consent and logout accept or reject calls | The admin API's JSON response to your UI |
| Returning to Hydra with a verifier | A redirect to the client with the error, or Hydra's error page |
| Token, revocation, introspection | JSON body of the HTTP response to the client |

3. **Confirm in Hydra's log.** Every failed request is logged with the error's `message`, `reason` (the hint) and, at `log.level: debug`, a stack trace with the file and line in Hydra's source that rejected it.
4. **Reproduce outside the browser** for back-channel calls with `curl`, and inside a browser for anything involving cookies (curl does not send Hydra's CSRF and session cookies unless you carry them).

> [!info] Standard versus implementation
> The `error` codes (`invalid_request`, `invalid_client`, `invalid_grant`, `invalid_scope`, `unsupported_response_type` and so on) come from RFC 6749 §4.1.2.1 and §5.2, and `login_required` from OpenID Connect Core §3.1.2.6. The `error_description` text is Hydra's (from its embedded `fosite` library): a generic sentence from the RFC followed by Hydra's specific hint. It changes between versions. Match on `error` in code; read `error_description` as a human.

## Seeing it: 25 mistakes against a live Hydra

The demo in `demos/04-ory/02-11-mistakes/` runs Hydra v26.2.0 in memory in development mode (`--dev`, so the issuer can be plain HTTP on `127.0.0.1`) with a login and consent UI that accepts everything, and a Go program that makes one mistake at a time. For the authorization endpoint it follows redirects with a cookie jar and reports where the browser ended up. Most of Hydra's descriptions start with a generic sentence from RFC 6749 (for example "Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method).") followed by the specific hint; the program replaces the generic sentence with `[...]` so the hint stands out. The full program is in the demo folder; one test looks like this:

```go
show(next(), "state shorter than 8 characters",
	outcome(browse(newJar(), authURL(web, func(q url.Values) { q.Set("state", "abc") }), false)))
```

The client `web` is registered with `redirect_uris: [http://127.0.0.1:21363/callback]`, `scope: openid offline_access reports:read`, `audience: [https://api.example.com]`, and the default `token_endpoint_auth_method` (`client_secret_basic`). `hydra.yml` sets `log.level: debug`.

Output (Hydra v26.2.0, Go 1.27.4, captured 2026-11-29; a second run produced identical output):

```text
Version:    v26.2.0
== Authorization endpoint

 1. redirect_uri not registered (trailing slash added)
    -> Hydra error page (NOT the client): error=invalid_request: [...] The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.

 2. unknown client_id
    -> Hydra error page (NOT the client): error=invalid_client: [...] The requested OAuth 2.0 Client does not exist.

 3. scope the client is not allowed to request
    -> redirect to the client: error=invalid_scope: [...] The OAuth 2.0 Client is not allowed to request scope 'admin'.

 4. state shorter than 8 characters
    -> redirect to the client: error=invalid_state: The state is missing or does not have enough characters and is therefore considered too weak. Request parameter 'state' must be at least be 8 characters long to ensure sufficient entropy.

 5. code_challenge_method=plain (discovery lists plain)
    -> redirect to the client: error=invalid_request: [...] Clients must use code_challenge_method=S256, plain is not allowed.

 6. audience the client is not allowed to request
    -> redirect to the client: error=invalid_request: [...] Requested audience 'https://billing.example.com' has not been whitelisted by the OAuth 2.0 Client.

 7. prompt=none without a Hydra session
    -> redirect to the client: error=login_required: The Authorization Server requires End-User authentication. Prompt 'none' was requested, but no existing login session was found.

 8. response_type=token (implicit) for a client registered for code only
    -> redirect to the client: error=unsupported_response_type: [...] The client is not allowed to request response_type 'token'.

== Login and consent

 9. accept the same login challenge twice
    -> first HTTP 200 (redirect_to set: true); second HTTP 200 (redirect_to set: true, same URL: false)

10. follow redirect_to in a different browser (no login CSRF cookie)
    -> redirect to the client: error=request_forbidden: The request is not allowed. No CSRF value available in the session cookie.

11. accept a made-up login challenge
    -> error=Not Found: Unable to locate the requested resource

12. consent grants a scope that was not requested (scope=openid)
    -> code issued; token response scope="openid reports:read"

13. accept a login challenge without a subject
    -> error=invalid_request: [...] Field 'subject' must not be empty.

== Token endpoint

14. client secret in the POST body, client registered for client_secret_basic
    -> HTTP 401 error=invalid_client: [...] The OAuth 2.0 Client supports client authentication method 'client_secret_basic', but method 'client_secret_post' was requested. You must configure the OAuth 2.0 client's 'token_endpoint_auth_method' value to accept 'client_secret_post'.

15. wrong client secret
    -> HTTP 401 error=invalid_client: Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method).

16. redirect_uri at the token endpoint differs from the authorization request
    -> HTTP 400 error=invalid_grant: [...] The 'redirect_uri' from this request does not match the one from the authorize request.

17. wrong code_verifier
    -> HTTP 400 error=invalid_grant: [...] The PKCE code challenge did not match the code verifier.

18. scope without offline_access
    -> HTTP 200, refresh_token in response: false

19. redeem the same code twice
    -> HTTP 400 error=invalid_grant: [...] The authorization code has already been used.; first access token now active=false

20. client_credentials with a scope the client does not have
    -> HTTP 400 error=invalid_scope: [...] The OAuth 2.0 Client is not allowed to request scope 'admin'.

21. client_credentials for a public client (token_endpoint_auth_method none)
    -> HTTP 400 error=invalid_grant: [...] The OAuth 2.0 Client is marked as public and is thus not allowed to use authorization grant 'client_credentials'.

== Wrong place, wrong port

22. introspection sent to the public port
    -> HTTP 404

23. discovery on the admin port vs the public port
    -> admin HTTP 404, public HTTP 200 issuer=http://127.0.0.1:21360/

24. create a client with a 5-character secret
    -> HTTP 400 error=invalid_client_metadata: The value of one of the Client Metadata fields is invalid and the server has rejected this request. [...] Field client_secret must contain a secret that is at least 6 characters long.

25. create a client with a fragment in redirect_uri
    -> HTTP 400 error=invalid_redirect_uri: The value of one or more redirect_uris is invalid. Redirect URIs must not contain fragments (#).
```

### Reading the output, mistake by mistake

**Authorization endpoint (1 to 8).**
- **1 and 2 never reach the application.** A `redirect_uri` that is not registered character for character (a trailing slash is enough) and an unknown `client_id` end on Hydra's error page. That is required: RFC 6749 says that if the request fails because of "a missing, invalid, or mismatching redirection URI, or if the client identifier is missing or invalid, the authorization server SHOULD inform the resource owner of the error and MUST NOT automatically redirect the user-agent to the invalid redirection URI" ([§4.1.2.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1)). If users report "stuck on an error page at auth.example.com", look here first. Hydra matches redirect URIs exactly, apart from the port of loopback IP addresses ([[08 - Open Redirects, Fixation, Hijacking and Replay]]). Fix: register the exact URI, including scheme, host, port, path and trailing slash. Set `urls.error` to a page of your own so users get help instead of Hydra's fallback.
- **3, 6 and 8 are registration mismatches.** The client asked for something its registration does not allow: a scope (`scope` field), an audience (`audience` field), or a response type (`response_types` and `grant_types`). Fix the registration or the request ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]).
- **4.** Hydra rejects a `state` shorter than 8 characters (`invalid_state`). Libraries that generate a short counter or reuse a constant fail here. Use a random value of at least 128 bits ([[05 - state, nonce and PKCE - Who Protects Against What]]).
- **5.** Discovery lists `plain` in `code_challenge_methods_supported`, but Hydra v26.2.0 only accepts `S256`, and no setting changes that (`GetEnablePKCEPlainChallengeMethod` returns `false` in `fositex/config.go`). Libraries that read discovery and pick `plain` fail. Configure the library for `S256`. Note also that Hydra does not *require* PKCE by default; [[03 - Authorization Code Flow with PKCE]] covers what that means.
- **7.** `prompt=none` without a Hydra session returns `login_required` to the client, as OpenID Connect Core specifies. Silent re-authentication in single-page apps fails this way when Hydra's cookie is blocked as a third-party cookie ([[09 - Third-Party Cookies and Browser Privacy Changes]]) or when the login UI accepted with `remember: false` ([[08 - Logout in Hydra]]).

**Login and consent (9 to 13).**
- **9.** Accepting the same login challenge twice did not fail: the second call returned a different `redirect_to`. A login challenge stays usable until the browser comes back with a verifier. Do not use "accept failed" as a double-submit guard; protect your login form with its own CSRF token and idempotent handling.
- **10 is the most common real-world Hydra error.** Following `redirect_to` without the cookie Hydra set when the flow started gives `request_forbidden: No CSRF value available in the session cookie.` Hydra binds each flow to the browser with a per-client CSRF cookie (`ory_hydra_login_csrf_…`, checked in `validateCSRFCookie`, `consent/csrf.go`). In real deployments the cookie goes missing because the browser sees Hydra under two hostnames (`localhost` versus `127.0.0.1`, or an internal and an external name), because the cookie was set `SameSite=None` without `Secure` and the browser refused it (possible only with `--dev`, which stops forcing `Secure`, together with an `https` issuer; with a non-`https` issuer Hydra downgrades `None` to `Lax`, `CookieSameSiteMode` in `driver/config/provider.go`), because `serve.cookies.domain` does not cover the host, or because the user started the flow in one tab and finished it in another browser or after the cookie expired (`ttl.login_consent_request`, 30m). The two sibling messages from the same function are "CSRF session cookie could not be decoded." (usually `secrets.cookie` changed mid-flow, or two replicas with different secrets, [[10 - Hydra Configuration, Database and Deployment]]) and "The CSRF value from the token does not match the CSRF value from the data store." (a cookie from another flow).
- **11.** An unknown or expired challenge gives the admin API's generic 404 `Unable to locate the requested resource`. Usual causes: the UI talks to a different Hydra (staging versus production, a different database), or the challenge expired.
- **12 is not an error, and that is the point.** The client asked for `openid`; the consent handler granted `openid reports:read`, and Hydra issued a token with both. RFC 6749 allows the server to grant a different scope as long as it tells the client ("The authorization server MAY fully or partially ignore the scope requested by the client… the authorization server MUST include the "scope" response parameter", [§3.3](https://www.rfc-editor.org/rfc/rfc6749#section-3.3)). It means your consent handler is the scope policy: a bug there over-grants silently. Grant only from `requested_scope` (intersected with what the user approved).
- **13.** Accepting login without a `subject` is rejected. If your UI sometimes sends an empty subject, it has a bug in reading the user's ID.

**Token endpoint (14 to 21).**
- **14 has the most useful message in Hydra.** The secret was sent in the body (`client_secret_post`) but the client is registered for HTTP Basic (`client_secret_basic`, Hydra's default for new clients). The hint names both methods and the field to change. Some libraries default to `client_secret_post`; set the library or the client's `token_endpoint_auth_method`, not both at random.
- **15.** A wrong secret produces only the generic RFC sentence: Hydra does not say whether the client exists. Check for a secret with URL-unsafe characters that was not form-encoded in the Basic header, or a client created with a generated secret that was never stored (Hydra returns the plaintext secret only in the create response; it stores a hash).
- **16 and 17.** The `redirect_uri` at the token endpoint must equal the one in the authorization request, and the `code_verifier` must match the challenge. Both are `invalid_grant`, so read the hint.
- **18 is silent.** Without `offline_access` (or `offline`) in the granted scope, the token response simply has no `refresh_token`. Clients that expect one fail later with a null pointer, not an OAuth error. Request the scope, make sure the client is allowed it, and make sure consent grants it.
- **19.** Redeeming a code twice fails, and Hydra also revoked the tokens issued with the first redemption (`active=false`), as RFC 6749 §4.1.2 recommends. A client that retries the token request on a timeout logs its users out. Retry on network errors only before the first response, never after receiving tokens.
- **20 and 21.** `client_credentials` checks scopes like the authorization endpoint, and public clients (`token_endpoint_auth_method: none`) cannot use it at all.

**Wrong place (22 to 25).** Introspection, client management and login/consent APIs live only on the admin port; discovery, JWKS, authorization and token endpoints only on the public port. A 404 from Hydra is almost always the wrong port or a proxy that strips the `/admin` prefix. Client secrets need at least 6 characters, and redirect URIs must not contain fragments.

## Reading Hydra's logs

With `log.level: debug`, mistake 10 produced this log entry (captured from the demo's `hydra.log`, shortened; the stack trace is real):

```json
{"audience":"application",
 "error":{"message":"request_forbidden","reason":"No CSRF value available in the session cookie.",
  "stack_trace":"\ngithub.com/ory/hydra/v2/consent.validateCSRFCookie\n\t.../consent/csrf.go:51\ngithub.com/ory/hydra/v2/consent.(*defaultStrategy).verifyAuthentication\n\t.../consent/strategy_default.go:380\n..."},
 "http_request":{"headers":{"cookie":"Value is sensitive and has been redacted. To see the value set config key \"log.leak_sensitive_values = true\" ..."}, "method":"GET","path":"/oauth2/auth", ...},
 "level":"error", "msg":"An error occurred", ...}
```

- `error.message` is the OAuth `error`; `error.reason` is the hint, often more specific than what the client saw.
- The stack trace points at the exact check in the v26.2.0 source, which turns "why does Hydra reject this" into reading ten lines of Go.
- Cookies, query strings and authorization headers are redacted unless `log.leak_sensitive_values: true`. Turn that on only on a laptop: with it, logs contain session cookies and tokens. Also see the Kratos equivalent in [[06 - CSRF]], where cookies leak even without the flag.
- Debug level is verbose (the demo's 25 requests produced several hundred log lines). Use it to reproduce, not permanently.

More on Ory's log format and fields in [[06 - Reading Ory Logs and Errors]].

## Mistakes that produce no error at all

These were found in the earlier chapters of this sub-module; each one looks like a bug in your application rather than in Hydra.

| Symptom | Cause | Chapter |
|---|---|---|
| No refresh token in the response | `offline_access` not requested, not allowed, or not granted | This chapter, 18 |
| Tokens carry scopes the client never asked for | Consent handler grants more than `requested_scope` | This chapter, 12 |
| After a key rotation, refreshed tokens fail at every API | Refreshed tokens keep the old `kid` (hydra#3573, unfixed in OSS v26.2.0) | [[07 - Hydra JWKS and Key Rotation]] |
| After a key rotation, introspection says `active=false` for unexpired JWT access tokens | Introspection verifies with the current key only | [[07 - Hydra JWKS and Key Rotation]] |
| RP-initiated logout redirects instantly and notifies nobody | Login accepted with `remember: false`, or session already gone | [[08 - Logout in Hydra]] |
| Apps ignore Hydra's back-channel logout | Strict libraries reject a logout token without `exp` | [[08 - Logout in Hydra]] |
| Users must retype a password in an app although logged in | Hydra session gone, Kratos session alive: Kratos forces `refresh` | [[09 - Hydra and Kratos Together]] |
| Random 401s behind a load balancer | Replicas with different `secrets.system` | [[10 - Hydra Configuration, Database and Deployment]] |
| A revoked client key still authenticates for up to an hour | Hydra caches a client's `jwks_uri` for one hour | [[07 - Hydra JWKS and Key Rotation]] |

## How it looks in Ory

- **Error format.** Errors follow RFC 6749 (`error`, `error_description`). In v26.2.0 the hint is appended to `error_description`; the separate `error_hint` and `error_debug` fields of older versions are not sent, because the legacy error format is hard-wired off (`GetUseLegacyErrorFormat` returns `false` in `driver/config/provider_fosite.go`; `ToValues` and `MarshalJSON` in `fosite/errors.go`). With `oauth2.expose_internal_errors: true`, the internal debug text is appended to `error_description` as well (`GetDescription`). Keep `expose_internal_errors` off outside development; the schema warns it "might also expose database error codes and similar errors".
- **Error page.** `urls.error` points Hydra's non-redirectable errors at your page; the default is a minimal fallback on the public port.
- **CLI helpers.** `hydra get client <id> --endpoint http://hydra-admin:4445` shows the registration you are debugging against; `hydra perform authorization-code` and `hydra perform client-credentials` run flows from the terminal; `hydra introspect token` checks a token. All talk to the admin or public API given with `--endpoint`.

## In the homelab

When Grafana or Airflow fail to log in through Hydra in the capstone, the first three checks follow from this chapter: the exact redirect URI each tool sends (both are set in each tool's OIDC configuration; check the exact value each one sends) against the client registration; the client authentication method each tool uses at the token endpoint (mistake 14); and whether the browser sees Hydra under one hostname only (mistake 10), which the Envoy Gateway routes must guarantee. Keep Hydra's log level at `info` in the homelab and switch a single pod to `debug` when reproducing.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Stuck on Hydra's error page, `redirect_uri` … does not match | URI not registered exactly | Register the exact URI |
| `invalid_client` … does not exist (error page) | Wrong `client_id`, or the UI points at another Hydra | Check the client ID and environment |
| `request_forbidden` … No CSRF value | Hydra's CSRF cookie missing: two hostnames, `SameSite=None` without `Secure` (`--dev` only), other browser, expired flow | One hostname, HTTPS, correct cookie settings |
| `invalid_state` | `state` shorter than 8 characters | Random state of at least 128 bits |
| `invalid_request` … plain is not allowed | Library chose `plain` from discovery | Force `S256` |
| `invalid_client` … supports … 'client_secret_basic' | Auth method mismatch | Align library and `token_endpoint_auth_method` |
| `invalid_grant` … already been used | Token request retried | Do not retry after a response |
| `login_required` on silent login | No Hydra session in that browser context | Interactive login; check third-party cookies and `remember` |
| 404 from Hydra | Wrong port or path prefix | Admin APIs on 4445, public on 4444 |
| 500 on JWKS or token endpoint | `secrets.system` mismatch or lost | [[10 - Hydra Configuration, Database and Deployment]] |

## Debugging

- Keep a small script like the demo for your own deployment: it turns "is Hydra configured right?" into a one-minute check after every change.
- Compare the client's registration (`hydra get client`) with what the application sends, field by field: `redirect_uris`, `scope`, `audience`, `grant_types`, `response_types`, `token_endpoint_auth_method`.
- When an error mentions a cookie, look at the `Set-Cookie` and `Cookie` headers in DevTools for the Hydra hostname; when it mentions a challenge, check the UI and Hydra use the same database.
- Decode tokens locally, never in an online decoder ([[02 - Inspecting and Validating Tokens Safely]]).

## When to use which tool

| Question | Tool |
|---|---|
| Which leg failed? | DevTools network log with "Preserve log" |
| What exactly did Hydra reject? | `error_description`, then Hydra's log at debug level |
| Is the client registered as I think? | `hydra get client` or `GET /admin/clients/{id}` |
| Does the token say what I think? | Local decoding, `hydra introspect token` |
| Does the whole setup work after a change? | A scripted end-to-end check like the demo |

## Key takeaways

- Find the failing leg first; each leg reports errors in a different place.
- Bad `client_id` or `redirect_uri` errors stay on Hydra's error page by design; set `urls.error` to a helpful page.
- `request_forbidden: No CSRF value available in the session cookie.` means Hydra's flow cookie did not come back: hostnames, HTTPS, cookie settings or a different browser.
- Read the hint: Hydra's descriptions start with a generic RFC sentence and end with the specific cause.
- Hydra rejects short `state`, `plain` PKCE, unregistered scopes and audiences, auth-method mismatches and code reuse (revoking the earlier tokens).
- Some mistakes produce no error: missing refresh tokens, over-granted scopes, and the rotation, logout and secret pitfalls from earlier chapters.
- Debug logs carry stack traces into the v26.2.0 source; sensitive values stay redacted unless you leak them on purpose.

## Common misconceptions

- **"If login fails, the application log will say why."** Often the error never reached the application.
- **"A trailing slash in the redirect URI does not matter."** It does; matching is exact.
- **"Discovery tells me what Hydra accepts."** It lists `plain` PKCE, which Hydra rejects.
- **"Retrying the token request is harmless."** A second code redemption fails and revokes the first tokens.
- **"Consent can only reduce scopes."** It can grant more than requested, within the client's allowed scopes.
- **"Debug logging is safe to leave on."** It is noisy, and with `leak_sensitive_values` it writes credentials to logs.

## Self-check questions

1. Which two kinds of authorization errors does Hydra show on its own error page instead of redirecting to the client, and why?
2. A user reports `request_forbidden: No CSRF value available in the session cookie.` Give four possible causes.
3. Why did mistake 19 also make the first access token inactive, and what client behaviour triggers it in practice?
4. Mistake 12 succeeded. Why is that allowed, and what does it imply for your consent handler?
5. Your library reports `invalid_client` with a hint naming `client_secret_basic` and `client_secret_post`. What are the two ways to fix it?
6. Where would you look for the source line that rejected a request?

> [!success]- Answers
> 1. An invalid or mismatching `redirect_uri`, and a missing or unknown `client_id`. RFC 6749 §4.1.2.1 forbids redirecting to a redirection URI that could not be validated, because that would make Hydra an open redirector.
> 2. The browser reached Hydra under a different hostname at the start and end of the flow; `SameSite=None` without `Secure` (only possible with `--dev`) so the browser refused the cookie; `serve.cookies.domain` does not cover the host; the flow was finished in another browser or after `ttl.login_consent_request` expired. (Also: cookies blocked, or a proxy stripping `Set-Cookie`.)
> 3. Hydra treats a reused authorization code as a sign of theft and revokes tokens issued for it, as RFC 6749 §4.1.2 recommends. In practice, a client that retries its token request after a timeout, although the first request succeeded.
> 4. RFC 6749 §3.3 lets the server grant a different scope than requested, provided the response says so. Your consent handler is therefore the scope policy: it must grant only what was requested and approved.
> 5. Configure the library to use HTTP Basic (`client_secret_basic`), or change the client's `token_endpoint_auth_method` to `client_secret_post`.
> 6. Hydra's log at `log.level: debug`: the error entry carries a stack trace with files and line numbers in the v26.2.0 source.

## Exercises

1. Add five mistakes of your own to the demo: an expired authorization code (wait past `ttl.auth_code` with a short setting), a refresh token used by a different client, `max_age=0` with `prompt=none`, consent rejected by the UI, and a logout with an `id_token_hint` for a deleted client. Record the error text of each.
2. Point the demo at a Hydra behind your own reverse proxy and find which mistakes change behaviour.
3. Set `urls.error` to a page of your own that shows `error`, `error_description` and a support contact, and repeat mistakes 1 and 2.
4. Turn the demo into a CI smoke test that fails if any message changes, and run it against each new Hydra version before upgrading.

## What changed in your mental model?

Before: an OAuth error is something the application receives and logs. After: Hydra reports errors in five different places depending on the leg, some by design never reach the application, and some mistakes produce no error at all. Debugging Hydra is mostly locating the leg and reading the hint Hydra already wrote, with the source line one debug log away.

## Can you explain this to a teammate?

A teammate says "users are stuck on a white page at auth.example.com that says invalid_request, but our app logs nothing". Using mistakes 1 and 10 of the demo, explain in two minutes where the error lives, how to read it, and the two most likely causes.

## Red-team this design

> To "reduce support tickets", the team sets `oauth2.expose_internal_errors: true` and `log.leak_sensitive_values: true` in production, logs at debug level permanently, and makes the consent handler grant every scope the client is registered for "so apps never miss a permission". Token requests are retried three times on any error. `urls.error` is left at the default.

What can go wrong?

> [!success]- Discussion
> - **`expose_internal_errors`:** database and internal error details go to clients, including attackers probing the endpoints.
> - **`leak_sensitive_values` with debug logs:** session cookies, authorization codes and tokens end up in log storage, readable by anyone with log access, replayable.
> - **Granting every registered scope:** every client receives its maximum privilege for every user regardless of what it asked for, so least privilege is gone and a compromised client token is as powerful as possible.
> - **Retrying token requests:** a retry after a successful code redemption fails with `invalid_grant` and revokes the tokens from the first attempt, logging users out at random.
> - **Default error page:** users stranded on a minimal page with no guidance; support tickets go up, not down.

## Common interview and system-design question

*"A user says login through your OAuth server fails. How do you debug it?"* A strong answer starts with locating the failing leg (browser network trace), knows that invalid client and redirect URI errors stay at the authorization server by specification, reads the `error` and description where they appear, checks the client's registration against the request, considers cookies for flow-binding errors, and uses the server's logs with redaction on. Strong candidates mention reproducing with a script, never pasting tokens into online tools, and the silent failure classes (missing refresh tokens, over-granted scopes, key rotation and logout pitfalls).

## What to build next

Turn the demo into a smoke test for the capstone's Hydra and run it after every deployment. Then continue with the authorization side of the stack: [[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]] starts the Keto sub-module.

**Next:** [[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]
