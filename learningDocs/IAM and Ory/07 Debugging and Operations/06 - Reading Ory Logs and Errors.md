#iam-ory #ops #kratos

# Reading Ory logs and errors

> [!abstract] What you will learn
> - The shape of every Ory log line: the shared logger, its levels and formats, and the fields that matter (`msg`, `http_request`, `http_response`, `error.reason`, `error.debug`).
> - The two error formats Ory returns to clients: Kratos's and Oathkeeper's `{"error": {...}}` envelope with its `id`, and Hydra's OAuth 2.0 `error` and `error_description`.
> - Why the client sees less than the log does, where the missing piece (`debug`, the hint) goes, and when to expose it.
> - How Kratos hands browser errors to an error page through a stored error ID, and how Hydra sends errors to its fallback page instead of an unregistered redirect URI.
> - What Ory redacts by default, and the three places where secrets reach the logs anyway.
> - How to correlate one failing request across a proxy, Kratos, Hydra and Oathkeeper with `X-Request-Id`, and a small script that turns JSON logs into one readable line per event.

## The problem

Asha clicks "Sign in" and lands on a page that says "An error occurred". The application log says `401`. Kratos says something in a JSON line 900 characters long. Hydra says `invalid_request`. Each component tells part of the story, in its own vocabulary, and the most useful part is often in a field that only one side can see.

Reading Ory's output well is the single fastest debugging skill for this stack. The components share one logging library and two error formats, so once you know where each fact lives, a confusing failure usually explains itself in two or three lines. This chapter teaches that reading. The next chapter, [[07 - The Usual Suspects]], uses it on the failures that cause most identity incidents, and [[11 - Observability for Identity]] covers shipping the logs, metrics and traces somewhere durable.

## The actors and what each one reports

| Actor | Reports to the client | Reports to its log | Trusts |
|---|---|---|---|
| Kratos (identity, login, sessions) | A JSON error envelope with a stable `id`, or a redirect to your error page with an error ID; validation problems as numbered UI messages | Request lines, error lines with `reason` and `debug`, stack traces at debug level | That whoever can read the log may see request metadata, but not cookies, tokens or query strings |
| Hydra (OAuth 2.0 and OpenID Connect server) | OAuth 2.0 errors as RFC 6749 defines them: an `error` code and an `error_description` | The same error, plus `debug` and the stack trace | That clients must not learn internal details unless you opt in |
| Oathkeeper (identity and access proxy) | A JSON error envelope (or a redirect or `WWW-Authenticate`, depending on its error handlers) | A decision line per request with `granted` and the reconstructed URL | That its own startup configuration is safe to print |
| Your proxy and application | Whatever you wrote | Whatever you wrote | That a request ID it sets will appear downstream |

The gap between the second and third columns is the theme of the chapter. Clients get a deliberately reduced message, because an error description is shown to users and to whoever is probing your server. Operators get the full picture in the log. You need both views to debug, and you need to keep the log as private as the secrets it sometimes contains.

## One logger for the whole stack

Kratos, Hydra and Oathkeeper all log through `logrusx`, a thin wrapper around the Go logging library logrus, in Ory's shared `ory/x` module (`logrusx/logrus.go` and `logrusx/helper.go`, vendored as `oryx/` in both the Kratos and the Hydra v26.2.0 trees). That gives every component the same configuration keys and the same field names.

### Levels and formats

| Key | Environment variable | Values (v26.2.0) | Default |
|---|---|---|---|
| `log.level` | `LOG_LEVEL` | `trace`, `debug`, `info`, `warn` (Hydra, Keto, Oathkeeper) or `warning` (Kratos), `error`, `fatal`, `panic` | `info` |
| `log.format` | `LOG_FORMAT` | Kratos: `json`, `text`. Hydra: `json`, `json_pretty`, `text`. Keto and Oathkeeper use the library's schema: `json`, `json_pretty`, `gelf`, `text` | `text` |
| `log.leak_sensitive_values` | `LOG_LEAK_SENSITIVE_VALUES` | `true`, `false` | `false` |
| `log.redaction_text` | `LOG_REDACTION_TEXT` | Any string | A sentence explaining how to un-redact |

The enum spellings differ between products: Kratos's `embedx/config.schema.json` lists `warning`, Hydra's `spec/config.json` lists `warn`, and the library's own schema lists `warn`. Logrus's parser accepts both, but each product validates its own configuration file against its own schema at startup, so copy level names from the product you are configuring. The library schema also has `additional_redacted_headers`, but neither product's schema allows that key (`additionalProperties: false`), so you cannot use it in Kratos or Hydra v26.2.0. Keto and Oathkeeper reference the library schema itself (`ory://logging-config`), so they accept it.

What each level adds, from `logrusx`:

- `info` (default) logs every request twice ("started handling request" and "completed handling request") and every error that reaches the HTTP error writer.
- `debug` adds a `stack_trace` to every logged error (`WithError` in `helper.go`). In the demo below each stack trace is 45 to 65 lines. It also adds component-specific detail, such as each database migration at startup.
- `trace` additionally turns on logrus's caller reporting (`ReportCaller` in `logrus.go`), which adds the Go function and file to each line.

> [!tip] Use JSON everywhere except your own terminal
> The default `text` format is readable for one line and useless for a thousand. Use `format: json` in every deployed environment so that Fluent Bit, VictoriaLogs or `jq` can filter on fields. Use `text` only when you are watching one process by eye.

### The fields that matter

A request line from Kratos's JSON log looks like this, reformatted. It comes from the demo's raw `kratos.log`; the captured output below prints the same lines through `orylog.py`:

```json
{
  "http_request": {
    "headers": {"accept": "*/*", "user-agent": "curl/8.14.1"},
    "host": "127.0.0.1:22600",
    "method": "GET",
    "path": "/health/ready",
    "query": null,
    "remote": "127.0.0.1:42454",
    "scheme": "http"
  },
  "level": "info",
  "msg": "started handling request",
  "time": "2026-11-29T15:31:36.851066432+05:30"
}
```

| Field | Meaning | Watch out for |
|---|---|---|
| `msg` | What happened, in a fixed sentence per call site | The same failure is often logged twice: once where it happened ("Encountered self-service login error.") and once by the error writer ("An error occurred while handling a request") |
| `level` | The severity the developer chose for that call site | Not the severity of your incident. A wrong client secret is `error` in Hydra; a CSRF rejection is `info` in Kratos |
| `http_request.path`, `.method`, `.host` | The request as the server received it | `host` is what reached Ory, which behind a proxy may be an internal name |
| `http_request.scheme` | `https` only if the Ory process itself terminated TLS (`r.TLS != nil` in `WithRequest`) | Behind a TLS-terminating proxy every request logs as `http`. That is normal and not evidence of a downgrade |
| `http_request.remote` | The TCP peer address | Behind a proxy this is the proxy |
| `http_request.headers` | All request headers, with `authorization`, `cookie`, `set-cookie` and `x-session-token` redacted | Custom headers carrying secrets are not redacted |
| `http_response.status`, `.took` | Status code and latency, on "completed handling request" | |
| `error.message` | The error's short message. For Hydra OAuth errors it is the OAuth error code, such as `invalid_client` | |
| `error.reason` | A human explanation. For Hydra it is the OAuth "hint" | Often the single most useful field |
| `error.debug` | Internal detail the developer did not want clients to see | Never sent to clients by Kratos or Oathkeeper; sent by Hydra only if you opt in |
| `error.details` | Structured extras, such as Kratos's CSRF `reject_reason` | |
| `error.status_code` | The HTTP status that was returned | |
| `otel.trace_id`, `otel.span_id` | Present when the request carried a W3C `traceparent` header or tracing is on | The key to joining logs with traces ([[11 - Observability for Identity]]) |

The request-logging middleware (`reqlog/middleware.go`) creates a fresh log entry for the two request lines, so those lines carry no `service_name`. Error lines do (`"service_name": "Ory Kratos"`, `"Ory Hydra"`, `"ORY Oathkeeper"`), along with `service_version` and `"audience": "application"`. Filter on `msg` and `http_request.path` rather than on `service_name` if you want both kinds of line.

## Two error formats

### Kratos and Oathkeeper: the herodot envelope

Kratos and Oathkeeper write errors with Ory's `herodot` library (`json.go`, `error_default.go`; v0.10.8 in Kratos, v0.10.7 in Oathkeeper, with the same behaviour for everything below). The body is always one object under `error`:

| Field | Meaning |
|---|---|
| `id` | A stable, machine-readable error ID, such as `security_csrf_violation` or `self_service_flow_expired`. Kratos's list is in `text/message_error.go`. Also sent as the `Ory-Error-Id` response header |
| `code`, `status` | The HTTP status code and its text |
| `message` | A short message |
| `reason` | The explanation. Show it to developers, and usually to users |
| `details` | Structured extras |
| `request` | The value of the request's `X-Request-ID` header, if it had one |
| `debug` | Defined in the format but stripped from every response, because neither product sets herodot's `EnableDebug` |

Switch on `id`, never on `message` or `reason` text, which can change between releases.

Kratos's self-service flows (login, registration, settings, recovery, verification) add a second channel: problems with what the user typed do not become an `error` at all. The flow comes back with HTTP 400 and a `ui.messages` (or per-field `ui.nodes[].messages`) entry that has a numeric `id`, a `type` and a `text`. The IDs are defined in `text/id.go`: `4000006` is `ErrorValidationInvalidCredentials`, `4010001` is an expired login flow, and so on. Your UI should switch on those numbers to translate or style messages.

### Hydra: OAuth 2.0 errors

Hydra speaks OAuth 2.0, so its errors follow RFC 6749 ([§4.1.2.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1) for the authorization endpoint, [§5.2](https://www.rfc-editor.org/rfc/rfc6749#section-5.2) for the token endpoint): an `error` code from a fixed list and an `error_description`. In v26.2.0 Hydra appends the hint to the description and, only when `oauth2.expose_internal_errors` is `true`, the debug text too (`GetDescription` in `fosite/errors.go`). The extra `error_hint` and `error_debug` fields of the older "legacy" format are switched off for good (`GetUseLegacyErrorFormat` returns `false` in `driver/config/provider_fosite.go`).

Hydra's non-OAuth endpoints, such as the admin API, run their errors through an "error enhancer" (`x/error_enhancer.go`) that turns them into the same `error` and `error_description` shape. The enhancer also tries to add the request's `X-Request-Id` as `request_id`, but the field never appears: the embedded fosite error type has its own `MarshalJSON` method, which Go promotes to the wrapper and which writes only the two OAuth fields. The demo confirms it (scenario H3). Correlate Hydra admin errors through the request ID in the log line instead.

Where Hydra sends an authorization error depends on whether the redirect URI was valid. RFC 6749 §4.1.2.1 says that if the request fails because of "a missing, invalid, or mismatching redirection URI, or if the client identifier is missing or invalid, the authorization server SHOULD inform the resource owner of the error and MUST NOT automatically redirect the user-agent to the invalid redirection URI." Hydra follows that: with a bad redirect URI it redirects the browser to `urls.error` (`writeAuthorizeError` and `forwardError` in `oauth2/handler.go`), and if you have not set `urls.error`, to its own `/oauth2/fallbacks/error` page, which logs "A client requested the default error URL, environment variable URLS_ERROR is probably not set." For every other authorization error, such as an unknown scope, the error goes back to the client's registered redirect URI as `?error=...&error_description=...&state=...`.

> [!info] Standard versus implementation
> The OAuth error codes, the "do not redirect to an invalid redirect URI" rule and the 401 for `invalid_client` come from RFC 6749. The hint appended to `error_description`, `expose_internal_errors`, the fallback error page and Kratos's whole error envelope are Ory's own behaviour in v26.2.0.

## Seeing it: one script, eleven failures, two views each

The demo starts Kratos, Hydra and Oathkeeper with JSON logs at `debug` level, triggers the failures people actually hit, and prints for each one what the client received (`body>` or `query>`) next to what the component logged (`log>`). A small Python script, `orylog.py`, turns each JSON log line into one readable line. It is the tool to keep: point it at any Ory log file or at `kubectl logs` output saved to a file.

`orylog.py` (Python 3.13, standard library only):

```python
#!/usr/bin/env python3
"""Summarise Ory JSON log lines: one line per entry, the fields that matter for debugging."""
import argparse, json, sys

LEVELS = ["trace", "debug", "info", "warning", "error", "fatal", "panic"]

def short(v, n):
    s = v if isinstance(v, str) else json.dumps(v)
    return s if len(s) <= n else s[: n - 3] + "..."

def summarise(d, width):
    req, res, err = d.get("http_request") or {}, d.get("http_response") or {}, d.get("error") or {}
    parts = [f'{d.get("level", "?"):7} {d.get("service_name", "")}: {d.get("msg", "").strip()}']
    if req:
        status = res.get("status") or res.get("status_code") or ""
        parts.append(f'{req.get("method", "")} {req.get("path", "")} -> {status}'.rstrip(" ->"))
        rid = (req.get("headers") or {}).get("x-request-id")
        if rid:
            parts.append(f"x-request-id={rid}")
    if "http_url" in d:
        parts.append(f'{d.get("http_method", "")} {d["http_url"]} granted={d.get("granted")}')
    for k in ("message", "reason", "debug", "status_code", "details"):
        if k in err:
            parts.append(f"error.{k}={short(err[k], width)}")
    if "stack_trace" in err:
        parts.append(f'error.stack_trace=<{len(err["stack_trace"].splitlines())} lines>')
    for k in ("received_cookies", "flow_id", "identity_id"):
        if k in d:
            parts.append(f"{k}={short(d[k], width)}")
    return " | ".join(parts)

def main():
    p = argparse.ArgumentParser()
    p.add_argument("file")
    p.add_argument("--from-line", type=int, default=0, help="skip the first N lines")
    p.add_argument("--min-level", default="info", choices=LEVELS)
    p.add_argument("--quiet-requests", action="store_true", help="hide started/completed handling request lines")
    p.add_argument("--width", type=int, default=110)
    p.add_argument("--field", action="append", default=[], help="print this dotted field instead of a summary")
    a = p.parse_args()
    floor = LEVELS.index(a.min_level)
    with open(a.file) as f:
        for i, line in enumerate(f):
            if i < a.from_line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            lvl = d.get("level", "info")
            if lvl in LEVELS and LEVELS.index(lvl) < floor:
                continue
            if a.quiet_requests and d.get("msg") in ("started handling request", "completed handling request"):
                continue
            if a.field:
                out = []
                for path in a.field:
                    v = d
                    for k in path.split("."):
                        v = v.get(k) if isinstance(v, dict) else None
                    out.append(f"{path}={short(v, a.width)}")
                print("  ".join(out))
            else:
                print(summarise(d, a.width))

if __name__ == "__main__":
    sys.exit(main())
```

The three configurations, trimmed to what matters (full files in `demos/07-ops/06-ory-logs/`):

```yaml
# kratos.yml: in-memory database, dev mode, a login flow that expires after 2 seconds
dsn: memory
selfservice:
  allowed_return_urls: [http://127.0.0.1:22602/]
  flows:
    login: {ui_url: http://127.0.0.1:22602/login, lifespan: 2s}
    error: {ui_url: http://127.0.0.1:22602/error}
log: {level: debug, format: json}

# hydra.yml
dsn: memory
urls:
  self: {issuer: http://127.0.0.1:22603/}
  login: http://127.0.0.1:22602/login
log: {level: debug, format: json}

# oathkeeper.yml: one rule for http://api.example.com/app/<**>, bearer_token checked against
# Kratos's /sessions/whoami, and an introspection authenticator with a client secret
authenticators:
  bearer_token:
    enabled: true
    config: {check_session_url: http://127.0.0.1:22600/sessions/whoami, subject_from: identity.id}
  oauth2_introspection:
    enabled: true
    config:
      introspection_url: http://127.0.0.1:22604/admin/oauth2/introspect
      pre_authorization:
        enabled: true
        client_id: oathkeeper
        client_secret: SECRET-INTROSPECTION-CLIENT-SECRET
        token_url: http://127.0.0.1:22603/oauth2/token
log: {level: debug, format: json}
```

`run.sh` (164 lines, in the demo folder) starts the three processes from `${ORY_BIN:-../../bin}`, then runs each scenario with `curl`. For each one it records the current length of the relevant log file, makes the request, prints selected fields of the response, and prints the new log lines through `orylog.py`. Three scenarios (K2, H1 and H3) send an `X-Request-Id` header to show correlation. The last scenario restarts Hydra with `OAUTH2_EXPOSE_INTERNAL_ERRORS=true` and repeats the wrong-secret request.

Output (Kratos and Oathkeeper built from the v26.2.0 tag with `go build -tags sqlite`, which makes them report their version as `master`; Hydra v26.2.0; captured 2026-11-29). Two consecutive runs were identical except for the identity ID in `X-User-Id`, which is random. The 2-second flow lifespan makes K4's "0.02 minutes ago" depend on timing, but it was the same in both runs:

```text
Kratos master, Oathkeeper master (both built from the v26.2.0 tag), Hydra v26.2.0
log lines at startup: kratos 1394, hydra 466, oathkeeper 117
startup warnings and errors:
    log> warning Ory Kratos: YOU ARE RUNNING Ory KRATOS IN DEV MODE.
    log> SECURITY IS DISABLED.
    log> DON'T DO THIS IN PRODUCTION!
    log> warning Ory Kratos: Config version is 'v26.2.0' but kratos runs on version 'master'
    log> warning Ory Hydra: HTTPS is disabled. Please ensure that your proxy is configured to provide HTTPS, and that it redirects HTTP to HTTPS.
    log> warning Ory Hydra: HTTPS is disabled. Please ensure that your proxy is configured to provide HTTPS, and that it redirects HTTP to HTTPS.

== K1. Register Asha, then log in with the wrong password (API flow)
    registration: session token ory_st...
    HTTP 400
    body> ui.messages.0.id = 4000006
    body> ui.messages.0.text = "The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number."
    body> error = null
    log> info    : started handling request | POST /self-service/login
    log> info    Ory Kratos: Encountered self-service login error. | POST /self-service/login | error.message=I[#/] S[] the provided credentials are invalid, check for spelling mistakes in your password or username, e... | error.stack_trace=<65 lines>
    log> info    : completed handling request | POST /self-service/login -> 400

== K2. whoami without a session
    HTTP 401  Ory-Error-Id: 
    body> error.id = null
    body> error.code = 401
    body> error.reason = "No valid session credentials found in the request."
    body> error.request = "req-k2-0001"
    log> info    : started handling request | GET /sessions/whoami | x-request-id=req-k2-0001
    log> info    Ory Kratos: No valid session found. | GET /sessions/whoami | x-request-id=req-k2-0001 | error.message=request does not have a valid authentication session | error.reason=No active session was found in this request. | error.debug= | error.status_code=401 | error.stack_trace=<65 lines>
    log> info    Ory Kratos: An error occurred while handling a request | GET /sessions/whoami -> 401 | x-request-id=req-k2-0001 | error.message=The request could not be authorized | error.reason=No valid session credentials found in the request. | error.debug= | error.status_code=401 | error.stack_trace=<65 lines>
    log> info    : completed handling request | GET /sessions/whoami -> 401 | x-request-id=req-k2-0001

== K3. Browser login flow submitted with a wrong csrf_token
    HTTP 403  Ory-Error-Id: security_csrf_violation
    body> error.id = "security_csrf_violation"
    body> error.reason = "Please retry the flow and optionally clear your cookies. The request was rejected to protect you from Cross-Site-Request-Forgery (CSRF) which could c
    body> error.details.reject_reason = "The HTTP Cookie Header was set and a CSRF token was sent but they do not match. We recommend deleting all cookies for this domain and retrying the fl
    body> error.details.docs = "https://www.ory.sh/kratos/docs/debug/csrf"
    log> info    : started handling request | POST /self-service/login
    log> info    Ory Kratos: Encountered self-service login error. | POST /self-service/login | error.message=the request was rejected to protect you from Cross-Site-Request-For... | error.reason=Please retry the flow and optionally clear your cookies. The reques... | error.debug= | error.status_code=403 | error.details={"docs": "https://www.ory.sh/kratos/docs/debug/csrf", "hint": "We d... | error.stack_trace=<65 lines>
    log> info    Ory Kratos: An error occurred while handling a request | POST /self-service/login -> 403 | error.message=the request was rejected to protect you from Cross-Site-Request-For... | error.reason=Please retry the flow and optionally clear your cookies. The reques... | error.debug= | error.status_code=403 | error.details={"docs": "https://www.ory.sh/kratos/docs/debug/csrf", "hint": "We d... | error.stack_trace=<65 lines>
    log> info    : completed handling request | POST /self-service/login -> 403

== K4. Login flow submitted after its 2 s lifespan
    HTTP 410  Ory-Error-Id: self_service_flow_expired
    body> error.id = "self_service_flow_expired"
    body> error.reason = "The self-service flow expired 0.02 minutes ago, initialize a new one."
    body> error.details = null
    log> info    : started handling request | POST /self-service/login
    log> info    Ory Kratos: Encountered self-service login error. | POST /self-service/login | error.message=self-service flow expired | error.reason=The self-service flow expired 0.02 minutes ago, initialize a new one. | error.debug= | error.status_code=410 | error.stack_trace=<65 lines>
    log> info    Ory Kratos: An error occurred while handling a request | POST /self-service/login -> 410 | error.message=self-service flow expired | error.reason=The self-service flow expired 0.02 minutes ago, initialize a new one. | error.debug= | error.status_code=410 | error.stack_trace=<0 lines>
    log> info    : completed handling request | POST /self-service/login -> 410

== K5. Browser flow with a return_to that is not allowed (no Accept: application/json)
    redirected to: http://127.0.0.1:22602/error?id=<uuid>
    log> info    : started handling request | GET /self-service/login/browser
    log> error   Ory Kratos: An error occurred and is being forwarded to the error user interface. | GET /self-service/login/browser | error.message=The request was malformed or contained invalid parameters | error.reason=Requested return_to URL "https://evil.example/" is not allowed. | error.debug= | error.status_code=400 | error.stack_trace=<65 lines>
    log> info    : completed handling request | GET /self-service/login/browser -> 303
    fetching the stored error from the public API: GET /self-service/errors?id=<uuid>
    body> error.id = "self_service_flow_return_to_forbidden"
    body> error.code = 400
    body> error.reason = "Requested return_to URL \"https://evil.example/\" is not allowed."
    body> error.debug = null
    fetching it a second time: HTTP 200

== K6. What redaction hides: one request with a query string, a cookie and a session token
    log> msg=started handling request  http_request.query=Value is sensitive and has been redacted. To see the valu...  http_request.headers.cookie=Value is sensitive and has been redacted. To see the valu...  http_request.headers.x-session-token=Value is sensitive and has been redacted. To see the valu...
    log> msg=No valid session found.  http_request.query=Value is sensitive and has been redacted. To see the valu...  http_request.headers.cookie=Value is sensitive and has been redacted. To see the valu...  http_request.headers.x-session-token=Value is sensitive and has been redacted. To see the valu...
    log lines containing SECRET-: 0

== H1. Hydra: create a client, then authorize with an unregistered redirect_uri
    client: app
    redirected to: http://127.0.0.1:22603/oauth2/fallbacks/error
    query> error = invalid_request
    query> error_description = The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
    log> info    : started handling request | GET /oauth2/auth | x-request-id=req-h1-0001
    log> error   Ory Hydra: An error occurred | GET /oauth2/auth | x-request-id=req-h1-0001 | error.message=invalid_request | error.reason=The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls. | error.debug= | error.status_code=400 | error.stack_trace=<65 lines>
    log> info    : completed handling request | GET /oauth2/auth -> 302 | x-request-id=req-h1-0001

== H2. Hydra: token request with the wrong client secret
    HTTP 401  WWW-Authenticate: (none)
    body> error = "invalid_client"
    body> error_description = "Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method)."
    log> info    : started handling request | POST /oauth2/token
    log> error   Ory Hydra: An error occurred | POST /oauth2/token | error.message=invalid_client | error.reason= | error.debug=passwords do not match | error.status_code=401 | error.stack_trace=<65 lines>
    log> info    : completed handling request | POST /oauth2/token -> 401
    same request with an unknown client_id:
    log> error   Ory Hydra: An error occurred | POST /oauth2/token | error.message=invalid_client | error.reason= | error.debug=Unable to locate the resource | error.status_code=401 | error.stack_trace=<65 lines>
    the full log entry for the wrong-secret error, stack trace shortened:
    {
      "audience": "application",
      "error": {
        "debug": "passwords do not match",
        "message": "invalid_client",
        "reason": "",
        "stack_trace": "github.com/ory/x/hasherx.ComparePbkdf2 ... (64 lines)",
        "status": "Unauthorized",
        "status_code": 401
      },
      "http_request": {
        "headers": {
          "accept": "*/*",
          "authorization": "Value is sensitive and has been redacted. To see the value set config key \"log.leak_sensitive_values = true\" or environment variable \"LOG_LEAK_SENSITIVE_VALUES=true\".",
          "content-length": "29",
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": "curl/8.14.1"
        },
        "host": "127.0.0.1:22603",
        "method": "POST",
        "path": "/oauth2/token",
        "query": null,
        "remote": "127.0.0.1:<port>",
        "scheme": "http"
      },
      "level": "error",
      "msg": "An error occurred",
      "service_name": "Ory Hydra",
      "service_version": "v26.2.0",
      "time": "<timestamp>"
    }

== H3. Hydra admin API: fetch a login request with an unknown challenge
    HTTP 404
    body> error = "Not Found"
    body> error_description = "Unable to locate the requested resource"
    body> request_id = null
    log> info    : started handling request | GET /admin/oauth2/auth/requests/login | x-request-id=req-h3-0001
    log> info    Ory Hydra: An error occurred while handling a request | GET /admin/oauth2/auth/requests/login -> 404 | x-request-id=req-h3-0001 | error.message=Not Found | error.reason= | error.debug= | error.status_code=404 | error.stack_trace=<65 lines>
    log> info    : completed handling request | GET /admin/oauth2/auth/requests/login -> 404 | x-request-id=req-h3-0001

== O1. Oathkeeper decision for a URL that no rule matches
    HTTP 404
    body> error.code = 404
    body> error.message = "Requested url does not match any rules"
    body> error.reason = null
    log> warning ORY Oathkeeper: Access request denied | GET http://api.example.com/nothing/here granted=False | error.message=Requested url does not match any rules | error.reason= | error.debug= | error.status_code=404 | error.stack_trace=<45 lines>
    log> info    ORY Oathkeeper: An error occurred while handling a request | GET /nothing/here -> 404 | error.message=Requested url does not match any rules | error.reason= | error.debug= | error.status_code=404 | error.stack_trace=<45 lines>

== O2. Oathkeeper decision for /app/x without credentials, then with Asha's Kratos session token
    HTTP 401
    body> error.code = 401
    body> error.message = "Access credentials are invalid"
    body> error.reason = null
    log> warning ORY Oathkeeper: No authentication handler was responsible for handling the authentication request | GET http://api.example.com/app/x granted=False | error.message=Access credentials are invalid | error.reason= | error.debug= | error.status_code=401 | error.stack_trace=<45 lines>
    log> info    ORY Oathkeeper: Access request denied | GET http://api.example.com/app/x granted=False | error.message=Access credentials are invalid | error.reason= | error.debug= | error.status_code=401 | error.stack_trace=<45 lines>
    log> info    ORY Oathkeeper: An error occurred while handling a request | GET /app/x -> 401 | error.message=Access credentials are invalid | error.reason= | error.debug= | error.status_code=401 | error.stack_trace=<45 lines>
    HTTP 200  X-User-Id: bc957ebe...
    log> info    ORY Oathkeeper: Access request granted | GET http://api.example.com/app/x granted=True

== O3. Oathkeeper's startup log and the introspection client secret from oathkeeper.yml
    'Loaded config' lines: 104
    log> Loaded config: authenticators.oauth2_introspection.config.pre_authorization.client_secret = SECRET-INTROSPECTION-CLIENT-SECRET

== H4. Same as H2 after restarting Hydra with OAUTH2_EXPOSE_INTERNAL_ERRORS=true
    HTTP 401
    body> error = "invalid_client"
    body> error_description = "Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method). passwords do not match"
```

Version note: this output was captured with Kratos and Oathkeeper builds that did not stamp their version at link time, so they report `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so rebuilt binaries report `v26.2.0` and the "Config version is 'v26.2.0' but kratos runs on version 'master'" warning no longer appears.

### Reading the output

**Startup.** At `debug` level Kratos wrote 1,394 lines before serving its first request, nearly all of them one line per database migration (686 migrations, because `dsn: memory` migrates on every start). The only warnings were the dev-mode banner, a version mismatch caused by building without version flags, and Hydra's reminder that something in front of it must provide HTTPS. Read the warnings on every deploy: the version-mismatch line is how you would notice a configuration file written for a different release.

**K1, wrong password.** The client got HTTP 400 with no `error` object at all. The failure is a validation message, ID `4000006`. The log line is at `info` and contains no identifier: Kratos does not write the email address of a failed login to its log. The `I[#/] S[]` prefix is the JSON Schema validation format Kratos uses internally: `I` is the path in the submitted document, `S` the path in the schema. A failed login therefore looks like normal traffic at the default level. If you want failed-login alerting, build it from these lines (message and status 400 on `/self-service/login`) or from your UI, and expect no user identifier in them.

**K2, no session.** One failure, two log lines: "No valid session found." from the `whoami` handler (`session/handler.go`) and "An error occurred while handling a request" from the error writer. The `X-Request-Id: req-k2-0001` that curl sent appears in both log lines (as a request header) and in the response as `error.request`, so a proxy that sets this header gives you a join key from the browser's response to the exact log lines. Note that this 401 has no error `id`, so the `Ory-Error-Id` header is empty: switch on the status code here, not on an ID.

**K3, CSRF.** Here the `id` and `details.reject_reason` tell you exactly which of the four CSRF checks failed (`CSRFErrorReason` in `x/nosurfx/nosurf.go`): no `Cookie` header at all, the anti-CSRF cookie missing from it, the token missing from the body, or, as here, both present but not matching. That one field separates "the browser never sent the cookie" (a domain or `SameSite` problem, [[07 - The Usual Suspects]]) from "the UI rendered a stale token". It is logged at `info`, so it is easy to miss.

**K4, expired flow.** HTTP 410 with `self_service_flow_expired` and how long ago it expired. In a browser flow Kratos would instead redirect to a fresh flow; an API client must start a new flow itself. The second log line shows `<0 lines>` of stack trace: the error writer received a wrapped copy of the error whose stack could not be recovered, which is harmless.

**K5, error forwarded to the error UI.** Because curl sent `Accept: */*`, Kratos treated it as a browser (`IsJSONRequest` in `x/isjsonrequest.go` negotiates `text/html` by default) and did not return the error. It stored the error in the `selfservice_errors` table and redirected to `selfservice.flows.error.ui_url?id=<uuid>` (`Manager.Forward` in `selfservice/errorx/manager.go`). Your error page fetches the details from `GET /self-service/errors?id=...` on the public API. Three things to notice: this case is logged at `error` level although it is a user mistake; the stored error can be fetched again (the second fetch returned 200, it only gets marked as seen); and anyone holding the ID can read it, so keep error IDs out of analytics and URLs you share. In dev you can test your error page against the stub `?id=stub:500` (`fetchError` in `selfservice/errorx/handler.go`).

**K6, redaction.** The query string, the `Cookie` header and the `X-Session-Token` header were all replaced by the redaction text, and no log line contained any of the three secret values. This is `HTTPHeadersRedacted` and `WithRequest` in `logrusx/helper.go`. The `Location` header of responses is logged without its query string and fragment, which keeps authorization codes out of Hydra's redirect logs.

**H1, redirect URI mismatch.** Hydra did not redirect to the attacker-controllable URI. It sent the browser to its fallback error page with `error=invalid_request`, and the description ends with the hint "The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls." The log has the same hint as `error.reason`, at `error` level. The only difference between the registered URI and the one sent was a trailing slash. [[07 - The Usual Suspects]] covers why Hydra is that strict.

**H2, wrong client secret.** The client got the generic RFC 6749 description of `invalid_client`. The log has what the client did not get: `error.debug = passwords do not match`, and a stack trace starting in `hasherx.ComparePbkdf2`, which together say "the client exists and its secret is wrong". The same request with an unknown client ID logs `error.debug = Unable to locate the resource` instead, so `debug` alone separates the two causes. The log does not say which client tried: the `Authorization` header that carried the client ID is redacted as a whole. To tell clients apart, use the client ID your proxy or the client itself records. Every bad secret is logged at `error` level, so a misconfigured client produces a steady stream of errors; alert on rate, not on presence. One small deviation from the standard is visible too: the client authenticated with HTTP Basic, and RFC 6749 §5.2 says the server "MUST respond with an HTTP 401 (Unauthorized) status code and include the "WWW-Authenticate" response header field matching the authentication scheme used by the client". Hydra v26.2.0 sent the 401 with no `WWW-Authenticate` header. Clients that rely on that header to retry with a different scheme will not get it.

**H3, admin API error and the missing request ID.** Hydra's admin API returned `Not Found` with no `request_id`, although the request carried `X-Request-Id: req-h3-0001` and the error enhancer tries to add it. The log line has it, under `http_request.headers`. Search the log, not the response.

**O1 and O2, Oathkeeper decisions.** Oathkeeper reconstructs the URL it matches rules against from `X-Forwarded-Proto` and `X-Forwarded-Host` (here `http://api.example.com/...`) and logs it as `http_url`. That field is the first thing to check when a rule "should" match: compare it character by character with the rule's `match.url`. "No rule matched" (404) is a `warning`; "credentials invalid" (401) is `info`, preceded by a `warning` that no authenticator was responsible, which means no configured authenticator found credentials it could handle. The "granted" line carries no subject in decision mode: `api/decision.go` reads the subject from the request context before the authenticators have run. If you need "who was let in", log it in the upstream from the header Oathkeeper adds.

**O3, the secret in Oathkeeper's startup log.** At startup Oathkeeper writes every configuration value at `info` level, 104 lines here, including `authenticators.oauth2_introspection.config.pre_authorization.client_secret` in clear text (`l.Infof("Loaded config: %v = %v", k, v)` in `driver/configuration/provider_koanf.go`). Moving the secret to an environment variable does not help: a separate test with `AUTHENTICATORS_OAUTH2_INTROSPECTION_CONFIG_PRE_AUTHORIZATION_CLIENT_SECRET=FROM-ENV-SECRET` logged `client_secret = FROM-ENV-SECRET`, because environment variables are merged into the same configuration. Starting Oathkeeper with `LOG_LEVEL=warning` also printed none of them, but only because Oathkeeper v26.2.0 rejects that spelling and exits at configuration validation (`value must be one of "panic", "fatal", "error", "warn", ...`). The working setting is `LOG_LEVEL=warn`: in a recheck on 2026-11-29 with `oryd/oathkeeper:v26.2.0`, `warn` started normally and printed 0 `Loaded config` lines, while `info` printed 95.

**H4, `expose_internal_errors`.** With the option on, the debug text was appended to the description the client receives ("... passwords do not match"). That is convenient in development and an information leak in production: for other errors the debug text can be a database message. Keep it `false` (the default) outside development and read the debug field in the log instead.

## How it looks in Ory

What to set, per component, for a production deployment:

| Concern | Kratos v26.2.0 | Hydra v26.2.0 | Oathkeeper v26.2.0 |
|---|---|---|---|
| Format | `log.format: json` | `log.format: json` | `log.format: json` |
| Level in steady state | `info` | `info` | `warn` if any secret is in its config, otherwise `info` (Oathkeeper rejects `warning` and exits) |
| Level while debugging | `debug` for stack traces, briefly | `debug` | `debug` |
| Sensitive values | Keep `leak_sensitive_values: false` | Same | Same (it does not cover the startup dump) |
| Debug detail to clients | Never sent | `oauth2.expose_internal_errors: false` | Never sent |
| Health check noise | `serve.public.request_log.disable_for_health: true` and the same under `serve.admin` move `/health/alive` and `/health/ready` request lines down to `trace` level | Same keys | Not available |
| Where browser errors go | `selfservice.flows.error.ui_url` | `urls.error` (otherwise the fallback page) | The `errors.handlers` section (`json`, `redirect`, `www_authenticate`) |
| Tracing | `tracing.provider`: `jaeger`, `otel` or `zipkin` | Same | Same |

> [!warning] Trap: Kratos's CSRF failure handler logs session cookies
> As shown in [[06 - CSRF]], when a request is rejected by Kratos's anti-CSRF middleware outside a self-service flow, `CSRFFailureHandler` in `x/nosurfx/nosurf.go` logs a warning with a `received_cookies` field that contains every cookie of the request, unredacted, including `ory_kratos_session`. The K3 scenario above did not trigger it: a CSRF failure inside a login flow is handled by the flow and logged without cookies. Filter `received_cookies` out in your log pipeline.

> [!danger] Production-critical: treat identity logs as secret-bearing
> Three things in this chapter put credentials into logs: Kratos's `received_cookies` warning, Oathkeeper's startup dump of its configuration, and `log.leak_sensitive_values: true` if anyone turns it on to debug and forgets it. OWASP's Logging Cheat Sheet lists "Session identification values", "Access tokens", "Authentication passwords", "Database connection strings" and "Encryption keys and other primary secrets" among the data that "should usually not be recorded directly in the logs" ([Data to exclude](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude)). A fourth path, Kratos's courier writing one-time codes into `message_subject` (on every delivery failure, and on every sent message at `debug` level), is measured in [[11 - Observability for Identity]]. Restrict who can read Ory's logs, filter the known fields, and never leave `leak_sensitive_values` on.

For each component's own debugging workflow, see [[14 - Running and Debugging Kratos]] and [[11 - Common Hydra Mistakes and Debugging]]. [[06 - Ory CLI, API and Config Cheatsheet]] lists the configuration keys in one place.

## In the homelab

The homelab already ships every container's log to VictoriaLogs: a Fluent Bit DaemonSet tails `/var/log/containers/*.log`, merges JSON log lines into top-level fields (`merge_log: on` in `apps/homelab/monitoring/fluent-bit.yaml`) and posts them to VictoriaLogs with `_msg_field=msg,message,log,event`. Ory's JSON lines use `msg`, so they will arrive as proper fields with no extra parsing, and queries such as "all `error.status_code` 401 from the Hydra pod" work out of the box. VictoriaLogs keeps 14 days (`retentionPeriod: 14d` in `victoria-logs.yaml`).

The same file also says the read side is exposed: `logs.lab.sanskararora.in` routes `/select` (the query API and UI) on the LAN with "no login yet". Once Kratos and Oathkeeper run in the cluster, anyone on the LAN could query `received_cookies` or Oathkeeper's `Loaded config` lines. Before the capstone deploys Ory, either put the log UI behind the login wall the capstone builds, or drop those fields in Fluent Bit before they leave the node. A `record_modifier` filter with `remove_key received_cookies` on `kube.*` is one way, and running Oathkeeper at `warn` level (it rejects `warning`) removes the startup dump at the source.

> [!question] Verify against current documentation
> Check the `record_modifier` filter's parameter names against the Fluent Bit documentation for the chart's image version before relying on it. This book did not test the filter against the homelab's Fluent Bit build.

## Failure modes

| Symptom | Likely cause | Where the answer is |
|---|---|---|
| Users see "An error occurred" and nothing else | Kratos forwarded a browser error to your error page, and the page does not fetch `/self-service/errors?id=` | The `id` query parameter, and the "being forwarded to the error user interface" log line |
| A page on Hydra's own host says "You are seeing this page because configuration key urls.error is not set" | An authorization request failed with an invalid redirect URI or client ID, and `urls.error` is unset | The `error_description` on that page, and the matching `error` line in Hydra's log |
| `invalid_client` and nothing else | Wrong secret, unknown client or wrong authentication method | `error.debug` in Hydra's log ("passwords do not match" for a wrong secret) |
| Hydra logs `level=error` "the OAuth 2.0 Authorization request must be aborted" on `GET /oauth2/auth` during logins that work | Nothing is wrong: Hydra logs this at `error` every time it redirects the browser to the login or consent UI (`oAuth2Authorize` in `oauth2/handler.go`) | Filter this message out of error alerts; [[Lab 09 - Kratos as Hydra's Login and Consent Provider]] counts one per redirect |
| Log volume explodes after enabling `debug` | Stack traces on every error, one line per migration | Return to `info` once you have the trace you needed |
| Expected log lines are missing | The level is too high, the level was changed in the file but the process was not restarted, or `LOG_LEVEL` in the environment overrides the file | The startup lines, the process start time, and the pod's environment |
| Every request logs `scheme: http` in production | TLS is terminated at the proxy | Nothing is wrong. Check `X-Forwarded-Proto` handling instead ([[08 - Session Loss After Deployment and Other Production Surprises]]) |
| Secrets in the log store | Oathkeeper's startup dump, Kratos's `received_cookies`, or `leak_sensitive_values` left on | Rotate the exposed secrets ([[12 - Incident Response for Identity]]), then filter |
| An Oathkeeper rule never matches | The URL Oathkeeper rebuilt differs from the rule (scheme, host, trailing path) | `http_url` in the "Access request denied" line |

## Debugging

1. **Find the failing request in the browser first** ([[01 - Browser DevTools for Identity]]). Note the URL, status, any `Ory-Error-Id` header and the `error.id`, `error.reason` and `error.request` of the body, or the `error` and `error_description` query parameters for OAuth.
2. **Correlate by request ID.** Make your proxy add an `X-Request-Id` to every request and search for it in `http_request.headers.x-request-id` across Kratos, Hydra and Oathkeeper. Check that your proxy forwards the header to the upstream, not just logs it.
3. **Read the error line, not the request line.** Filter for lines with an `error` field. Read `error.reason`, then `error.debug`, then `error.details`.
4. **Check the level filter.** Many identity failures are logged at `info`. If you only ship `warning` and above, you are blind to CSRF failures, expired flows and missing sessions.
5. **Turn on `debug` briefly** for a stack trace if the reason is unclear, then turn it off. Changing the level needs a restart. Kratos reloads many settings from a changed configuration file ([[11 - Kratos Configuration Walkthrough]]), but not the log level: in a test against the v26.2.0 build, editing `log.level` from `info` to `debug` logged "Configuration change processed successfully." and the next error still had no stack trace. The source agrees: Kratos (`driver/config/config.go`) and Hydra (`driver/config/provider.go`) apply the log configuration once, when the configuration is created. In Kubernetes, roll the deployment with a changed `LOG_LEVEL` environment variable, or run one extra replica at `debug` and send your test traffic to it.
6. **Never debug with `leak_sensitive_values: true` in a shared environment.** If you must see a query string, reproduce the failure locally.

## When to use which view

| You want to know | Look at |
|---|---|
| What the user or client was told | The response body: `error.id`, `ui.messages[].id`, or OAuth `error` and `error_description` |
| Why it failed, in detail | The log's `error.reason`, `error.debug`, `error.details` |
| Which code path failed | `error.stack_trace` at `debug` level |
| Whether an Oathkeeper rule matched | `http_url` and `granted` in Oathkeeper's decision lines |
| The same request across components | `X-Request-Id` in `http_request.headers`, or `otel.trace_id` with tracing on |
| Trends and alerting | Metrics and log queries, [[11 - Observability for Identity]] |

## Key takeaways

- Kratos, Hydra and Oathkeeper share one logger: JSON format, `msg`, `http_request`, `http_response` and an `error` object with `message`, `reason`, `debug` and `details`.
- Clients get a reduced error. Kratos and Oathkeeper never send `debug`. Hydra appends the hint to `error_description` and the debug text only with `oauth2.expose_internal_errors: true`.
- Switch on stable IDs: Kratos's `error.id` (also in the `Ory-Error-Id` header) and the numeric `ui.messages[].id`, Hydra's OAuth `error` code. Never on message text.
- Log levels describe the call site, not your incident. Many identity failures are `info`; a wrong client secret is `error`.
- Kratos sends browser errors to your error page as an ID; Hydra sends invalid-redirect errors to `urls.error` or its fallback page, never to the unregistered URI.
- Cookies, tokens, `Authorization`, query strings and redirect query strings are redacted by default. Oathkeeper's startup configuration dump and Kratos's `received_cookies` warning are not.
- `X-Request-Id` joins a browser response to Kratos's log lines; Hydra drops it from its responses, so search its log.

## Common misconceptions

- **"If it is not logged at `warning` or above, it is not a problem."** CSRF rejections, missing sessions and expired flows are all `info` in Kratos.
- **"The error description is all the server knows."** Hydra's log carries `debug` and a stack trace that the client never sees.
- **"Turning on `leak_sensitive_values` is a harmless debugging switch."** It writes cookies, tokens and query strings to a store that is usually less protected than the identity system.
- **"Moving a secret to an environment variable keeps it out of the logs."** Oathkeeper logs merged configuration values, whatever their source.
- **"`scheme: http` in the log means TLS is broken."** It means TLS ended before the request reached Ory.
- **"Kratos returned a 400 with no error object, so the request was malformed."** A wrong password or a failed validation is a 400 with `ui.messages`, not an error.

## Self-check questions

1. A user reports "An error occurred" after clicking a login link from an email. Which two pieces of information do you need from the browser, and where do you look next?
2. Why does Hydra's response to a wrong client secret not say "passwords do not match", and how would you find out that this was the cause?
3. In scenario H1, why did Hydra not send the error to the `redirect_uri` the client provided?
4. Which Kratos field tells you whether a CSRF failure was caused by a missing cookie or a stale token?
5. Your team ships only `warning` and above to the log store. Name three identity failures you will never see.
6. Why is Oathkeeper's startup log a secret-bearing artifact, and what are two ways to stop it?

> [!success]- Answers
> 1. The URL of the error page with its `id` query parameter (Kratos error UI) or the `error` and `error_description` parameters (Hydra), and the request ID if your proxy adds one. Then fetch `/self-service/errors?id=...` for the stored Kratos error, or search the log for the request ID and read `error.reason` and `error.debug`.
> 2. RFC 6749 defines a generic `invalid_client` error, and Hydra keeps internal detail out of client responses unless `oauth2.expose_internal_errors` is on. The log line for the request has `error.debug: passwords do not match` and a stack trace in `hasherx.ComparePbkdf2`.
> 3. RFC 6749 §4.1.2.1 says the server must not automatically redirect to an invalid redirection URI, because that would let an attacker receive the error (and in other cases codes) at a URI they control. Hydra sends the browser to `urls.error` or its fallback page instead.
> 4. `error.details.reject_reason`: it distinguishes an empty `Cookie` header, a missing anti-CSRF cookie, a missing token, and a token that does not match.
> 5. Kratos CSRF rejections in self-service flows, `whoami` calls without a valid session, and expired self-service flows (also wrong-password logins and Oathkeeper 401 decisions).
> 6. It writes every configuration value at `info`, including client secrets, whether they came from the file or the environment. Run Oathkeeper at `warn` level (it rejects the spelling `warning`), or filter `Loaded config` lines in the log pipeline, and restrict who can read the logs. Rotate any secret that was already shipped.

## Exercises

1. Run the demo with `log.format: text` for Kratos and compare one error line with its JSON form. Which fields become hard to filter?
2. Add a scenario that triggers Kratos's `received_cookies` warning (a `POST` with a cookie and no CSRF token to a path outside the self-service flows, as in [[06 - CSRF]]) and extend `orylog.py` with a `--secrets` flag that reports lines containing `received_cookies`, `Loaded config: ...secret` or a redaction-disabled `cookie` header.
3. Put a tiny Go reverse proxy in front of Kratos that adds an `X-Request-Id` to every request and logs it. Show the same ID in the proxy log, Kratos's log line and the `error.request` field the browser receives.
4. Send `traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01` with a failing Kratos request and find the `otel.trace_id` in its log line.
5. Write a VictoriaLogs (LogsQL) query that counts Hydra `invalid_client` errors per minute, and decide on an alert threshold that would not fire for one misconfigured client retrying.

## What changed in your mental model?

Before: an Ory error is the message on the screen, and the log is a wall of JSON to search when that message is not enough. After: every failure has two deliberate views. The client view is minimal and stable, with an ID to switch on. The operator view has the reason, the debug detail and the stack, joined to the client view by a request ID. Levels describe code, not severity. Logs are part of the attack surface, because three known paths write credentials into them.

## Can you explain this to a teammate?

A teammate says "Hydra just says invalid_client, there is no way to know why". Using the H2 and H4 output, explain in two minutes where the real reason is, why Hydra does not send it to the client, and why turning on `expose_internal_errors` in production is the wrong fix.

## Red-team this design

> To make identity incidents easier to debug, the platform team sets `log.leak_sensitive_values: true` and `oauth2.expose_internal_errors: true` on all Ory components in production. All logs go to a shared log store that every engineer and the support contractor can query. Oathkeeper's introspection client secret is passed as an environment variable "so it is not in the config file". The custom login UI shows Kratos's raw `error.reason` and, for Hydra errors, the `error_description`. Alerting fires on any log line at `error` level from Hydra.

What can go wrong?

> [!success]- Discussion
> - **`leak_sensitive_values: true`:** session cookies, `X-Session-Token` values, `Authorization` headers and full query strings, including OAuth authorization codes, land in a store that many people can read. Anyone with query access can replay a session. Turn it off and rotate every session issued while it was on.
> - **`expose_internal_errors: true`:** clients and attackers receive debug text, which for some errors includes database messages and confirms facts like "this client exists but the secret is wrong".
> - **Secret in an environment variable:** Oathkeeper still logs it at startup, because environment variables are merged into the logged configuration. Run Oathkeeper at `warn` (it rejects `warning`) or filter the lines, and rotate the secret.
> - **Shared log store with broad access:** identity logs need access control like the identity database. Kratos's `received_cookies` warning alone justifies it.
> - **Showing raw reasons in the UI:** mostly harmless for Kratos, whose reasons are written for users, but Hydra's descriptions with debug text appended can leak internals. Map IDs and codes to your own messages.
> - **Alerting on every Hydra `error` line:** one client with a stale secret pages someone every few seconds, while CSRF failures, missing sessions and expired flows at `info` never alert. Alert on rates of specific `error.message` values and HTTP statuses instead.

## Common interview and system-design question

*"A user says login is broken. Walk me through how you would debug it in a system using Kratos and Hydra."* A strong answer starts in the browser: the failing request, its status, the Kratos `error.id` or the OAuth `error` and `error_description`, and the request ID. It then explains the two views of every error (client-safe message versus log with reason, debug and stack), uses the request ID or trace ID to find the matching log lines in each component, and reads `error.reason`, `error.debug` and `error.details` there. Strong candidates mention that identity failures are often logged at `info`, that Hydra deliberately sends invalid-redirect errors to its own error page, that `expose_internal_errors` and `leak_sensitive_values` are development-only switches, and that identity logs need access control because some paths write credentials into them.

## What to build next

Turn `orylog.py` into your team's first-response tool and extend it with the `--secrets` check from the exercises. Then read [[07 - The Usual Suspects]], which uses exactly these log lines and error IDs to diagnose cookie, clock, redirect URI, key caching, CORS, CSRF and token validation failures.

**Next:** [[07 - The Usual Suspects]]
