#iam-ory #ory-stack #oathkeeper

# Oathkeeper rules

> [!abstract] What you will learn
> - The anatomy of an access rule: `match`, `authenticators`, `authorizer`, `mutators`, `errors`, `upstream`.
> - How matching works (glob versus regular expressions, what is and is not compared) and why two matching rules are an outage.
> - Every authenticator, authorizer, mutator and error handler in Oathkeeper v26.2.0, with the defaults that bite.
> - How an authenticator chain falls through, and when it stops instead.
> - Four `cookie_session` settings Kratos needs, and what happens without each, captured live.
> - Why the rule repository is code that can read Oathkeeper's environment, and how to treat it.

## The problem

[[01 - What Oathkeeper Is]] showed the pipeline. Every decision Oathkeeper makes comes from one access rule. A rule that matches too much, a missing setting, or an authenticator chain in the wrong order turns the proxy into either a wall nobody can pass or an open door. Oathkeeper's defaults are written for a generic session store, not for Kratos, so several of them are wrong for the most common deployment. This chapter goes handler by handler, with a demo that triggers each trap on purpose.

## Anatomy of a rule

A rule is a YAML or JSON object. The fields come from `rule/rule.go` (`Rule`, `Match`, `Handler`, `Upstream`) at `v26.2.0`:

```yaml
- id: reports                      # unique, at most 190 characters
  description: Read a report        # optional, for humans
  match:
    url: https://app.example.com/reports/<[a-z0-9-]+>
    methods: [GET]
  authenticators:                   # tried in order
    - handler: cookie_session
    - handler: bearer_token
  authorizer:                       # exactly one
    handler: remote_json
    config: { ... }                 # overrides the global config for this rule
  mutators:                         # all run, in order
    - handler: header
      config: { ... }
  errors:                           # optional; global fallback otherwise
    - handler: redirect
  upstream:                         # proxy mode only
    url: http://reports.internal:8080
    preserve_host: false            # default: Host becomes the upstream's host
    strip_path: ""                  # remove this prefix before forwarding
```

Each handler must be enabled in the main configuration (`authenticators.<name>.enabled: true`). The global `config` block is the default; a rule's `config` is merged over it. A rule naming a handler that is not enabled fails with "not enabled" at request time.

## Matching

`Rule.IsMatching` (`rule/rule.go`) compares two things:

- The **method**, case-insensitively, against `match.methods`.
- The string `scheme://host/path` against `match.url`, where `host` includes the port if the request had one, and `path` has been cleaned with Go's `path.Clean` (so `/a/../b` becomes `/b`). **The query string is not part of it.**

Patterns live inside `<` and `>`; everything outside is literal. `access_rules.matching_strategy` picks the engine:

| Strategy | Inside `<...>` | Notes |
|---|---|---|
| `regexp` (the default in the schema) | A regular expression (`dlclark/regexp2` in RE2 mode, the syntax of Go's standard `regexp` package); the whole URL is anchored with `^...$` by `ory/ladon/compiler.CompileRegex` | Capture groups are available to templates as `.MatchContext.RegexpCaptureGroups` |
| `glob` | A glob (`gobwas/glob`) with `.` and `/` as separators: `*` stops at a dot or slash, `**` crosses them | No capture groups (`FindStringSubmatch` returns an empty list) |

Then `RepositoryMemory.Match` (`rule/repository_memory.go`) requires **exactly one** match: none is `404`, more than one is `500`. There is no "most specific wins" and no ordering. Two rules that overlap for even one URL are a production incident waiting for that URL.

> [!warning] Trap
> The URL Oathkeeper matches is the one it reconstructs, not the one the browser showed. Behind a TLS-terminating load balancer the scheme is `http` unless the proxy trusts `X-Forwarded-Proto` (`serve.proxy.trust_forwarded_headers`) or, in decision mode, the gateway sends it. The host includes the port. Write rules against what Oathkeeper sees, and check with the decision endpoint.

## Authenticators

From `pipeline/authn/` at `v26.2.0`. "Not responsible" means the next authenticator in the chain runs; "rejects" means the chain stops with an error.

| Handler | Responsible when | What it does | Defaults that matter |
|---|---|---|---|
| `noop` | Always | Succeeds with an empty subject and forwards everything, including the client's own `Authorization` header | Use only for truly public upstreams that do their own auth |
| `anonymous` | No `Authorization` header | Subject is `config.subject` (default `anonymous`) | A request **with** an `Authorization` header skips it, so put it last |
| `unauthorized` | Always | Rejects with `401` | Useful to close a path explicitly |
| `cookie_session` | Any cookie is present, or one of the cookies in `only` | Forwards the request's `Cookie` header (plus `forward_http_headers`) to `check_session_url`; `200` means authenticated, any other status rejects | `preserve_path` unset means the **request path replaces** the check URL's path; the method is copied unless `force_method`; `subject_from` defaults to `subject`, `extra_from` to `extra` |
| `bearer_token` | A token is found (`Authorization: Bearer`, or `token_from` header, query parameter or cookie) and starts with `prefix` | Same as `cookie_session`, forwarding the `Authorization` header | Same path and method traps; `subject_from` defaults to `sub` |
| `jwt` | A bearer token with three dot-separated parts | Verifies signature against `jwks_urls`; allow-list `allowed_algorithms` (default `RS256`) | `iss`, `aud` checked only if `trusted_issuers`, `target_audience` set; `exp` optional; `typ` never checked ([[03 - Edge Authentication Patterns]]) |
| `oauth2_introspection` | A bearer token is found (and starts with `prefix`) | Calls RFC 7662 introspection at `introspection_url` | Rejects `token_use` other than `access_token`; optional cache with `ttl` |
| `oauth2_client_credentials` | `Authorization: Basic` is present | Uses the Basic credentials to run a client-credentials grant at `token_url`; success means the client is valid | Every request costs a token request unless the cache is enabled |

The chain logic is in `HandleRequest` (`proxy/request_handler.go`): it loops over the authenticators, continues on `ErrAuthenticatorNotResponsible`, and returns immediately on any other error.

## Authorizers

From `pipeline/authz/`:

| Handler | Decision |
|---|---|
| `allow` | Always allow |
| `deny` | Always `403` |
| `remote` | `POST` the original request body to `remote`; `200` allows, `403` denies, anything else is an error |
| `remote_json` | `POST` a JSON document rendered from the `payload` template to `remote`; `200` allows, `403` denies (`remote_json.go`, `Authorize`). Ideal for Keto's `POST /relation-tuples/check`, which returns `403` when the check is false |
| `keto_engine_acp_ory` | Calls `/engines/acp/ory/<flavor>/allowed`, the access-control-policy API of old Keto versions. Keto v26.2.0 has no such endpoint; use `remote_json` |

Two details of `remote_json`: the request's `Authorization` header is copied to the authorizer request, so the authorizer sees the user's bearer token; and `forward_response_headers_to_upstream` copies named response headers from the authorizer into the upstream request.

## Mutators

From `pipeline/mutate/`:

| Handler | Effect |
|---|---|
| `noop` | Nothing. Every client header passes through unchanged, including a forged `X-User-Id` |
| `header` | Sets headers from Go templates over the session (`.Subject`, `.Extra`, `.MatchContext`). Set, not append, so a client's header with the same name is overwritten |
| `cookie` | Sets cookies from templates; other request cookies, including the Kratos session cookie, are kept |
| `id_token` | Signs a JWT (JSON Web Token) with Oathkeeper's own key (`jwks_url`), default `ttl` 15 minutes, and replaces the `Authorization` header with it ([[03 - Edge Authentication Patterns]]) |
| `hydrator` | `POST`s the session JSON to `api.url` and replaces the session with the response, so later mutators can use the extra data. It copies all request headers to that call, cookies included |

Templates use Go `text/template` with `missingkey=zero`, the helpers `print` and `printIndex` (`x/template.go`), and the full Sprig function library (`sprig.TxtFuncMap()`).

## Error handlers

From `pipeline/errors/` and `HandleError` in `proxy/request_handler.go`:

| Handler | Response |
|---|---|
| `json` | JSON error body; `verbose: true` adds the reason (and sometimes a Go stack trace) |
| `redirect` | `302` (or `301`) to `to`, optionally appending the original URL as `return_to_query_param` |
| `www_authenticate` | `401` with `WWW-Authenticate: Basic realm=...`, so browsers show a password prompt |

Each handler can have a `when` list: match on the error (`unauthorized`, `forbidden`, `not_found`, `internal_server_error`, derived from the HTTP status text), on request `Accept` or `Content-Type`, or on the client IP. A handler with no `when` matches every error. The rule's `errors` list is evaluated first; **if more than one handler matches, the request fails with `500`**. If none matches, the global `errors.fallback` list is tried in order (default `[json]`).

## Seeing it: every trap on purpose

The demo runs Kratos v26.2.0, Keto v26.2.0 (container), Oathkeeper v26.2.0 (container) and an echo upstream. One rule per lesson; regular-expression matching so the `reports` rule can pass the report name to Keto. Files: `demos/04-ory/04-02-rules/`.

The global part of `oathkeeper.yml` that differs from [[01 - What Oathkeeper Is]]:

```yaml
access_rules:
  matching_strategy: regexp
  repositories:
    - file:///rules/rules.yml
authenticators:
  anonymous:
    enabled: true
    config:
      subject: guest
  cookie_session:
    enabled: true
    config:
      check_session_url: http://127.0.0.1:21510/sessions/whoami
      preserve_path: true
      only: [ory_kratos_session]
      subject_from: identity.id
      extra_from: "@this"
  bearer_token:
    enabled: true
    config:
      check_session_url: http://127.0.0.1:21510/sessions/whoami
      preserve_path: true
      force_method: GET
      subject_from: identity.id
      extra_from: "@this"
authorizers:
  allow:
    enabled: true
  deny:
    enabled: true
  remote_json:
    enabled: true
    config:
      remote: http://127.0.0.1:21516/relation-tuples/check
      payload: "{}"
```

The global `cookie_session` deliberately has no `force_method`, Oathkeeper's default.

The interesting rules from `rules.yml`, condensed: some `match` blocks are written on one line, the `upstream` lines are dropped (all have `upstream: http://127.0.0.1:21512`), and three rules are summarised as comments:

```yaml
- id: files-any
  match: {url: "http://127.0.0.1:21513/files/<.*>", methods: [GET]}
  authenticators: [{handler: anonymous}]
  authorizer: {handler: allow}
  mutators: [{handler: noop}]

- id: files-pdf
  match: {url: "http://127.0.0.1:21513/files/<.*>.pdf", methods: [GET]}
  authenticators: [{handler: anonymous}]
  authorizer: {handler: allow}
  mutators: [{handler: noop}]

- id: reports
  match:
    url: http://127.0.0.1:21513/reports/<[a-z0-9-]+>
    methods: [GET]
  authenticators:
    - handler: cookie_session
    - handler: bearer_token
    - handler: anonymous
  authorizer:
    handler: remote_json
    config:
      payload: |
        {"namespace": "Report", "object": "{{ printIndex .MatchContext.RegexpCaptureGroups 0 }}",
         "relation": "view", "subject_id": "{{ print .Subject }}"}
  mutators:
    - handler: header
      config:
        headers:
          X-User-Id: "{{ print .Subject }}"

- id: notes            # [GET, HEAD, DELETE], cookie_session with the global config
- id: notes-fixed      # same, with config: {force_method: GET}
- id: broken-path      # cookie_session with config: {preserve_path: false}

- id: legacy
  match: {url: "http://127.0.0.1:21513/legacy/<.*>", methods: [GET]}
  authenticators: [{handler: bearer_token}]
  authorizer: {handler: allow}
  mutators: [{handler: noop}]
  errors: [{handler: www_authenticate}]

- id: admin
  match: {url: "http://127.0.0.1:21513/admin/<.*>", methods: [GET]}
  authenticators: [{handler: cookie_session}]
  authorizer: {handler: allow}
  mutators: [{handler: noop}]
  errors:
    - handler: redirect
      config:
        when:
          - error: [unauthorized]
            request: {header: {accept: [text/html]}}
    - handler: json

- id: closed
  match: {url: "http://127.0.0.1:21513/closed/<.*>", methods: [GET]}
  authenticators: [{handler: anonymous}]
  authorizer: {handler: deny}
  mutators: [{handler: noop}]
```

Keto's permission model (`namespaces.keto.ts`) gives `view` on a `Report` to its `viewers`, and the script writes one tuple: `Report:q3-revenue#viewers@<Asha's identity ID>` ([[04 - The Ory Permission Language]]).

Near the end, the script appends this rule to the watched rules file while Oathkeeper runs. The Oathkeeper container was started with an environment variable `INTROSPECTION_CLIENT_SECRET=s3cr3t-from-the-environment`, the kind of secret an operator passes to configure `oauth2_introspection`:

```yaml
- id: debug
  match:
    url: http://127.0.0.1:21513/debug/<.*>
    methods: [GET]
  authenticators: [{handler: anonymous}]
  authorizer: {handler: allow}
  mutators:
    - handler: header
      config:
        headers:
          X-Debug: '{{ env "INTROSPECTION_CLIENT_SECRET" }}'
```

Output (Oathkeeper, Kratos and Keto v26.2.0; Go 1.27.4; containers under Podman 5.4.2; captured 2026-11-29). Two runs were identical except for the identity ID, session token and cookie value:

```text
Asha: identity 99f20cfa-47f1-4f68-9966-544376d2fc78, browser cookie in jar, session token ory_st..., Keto tuple Report:q3-revenue#viewers@<Asha>
Rules loaded: docs files-any files-pdf reports notes notes-fixed broken-path legacy admin closed

== Matching
-- 1. GET /docs/intro?admin=true (query strings are not part of matching)
HTTP/1.1 200 OK
upstream saw GET /docs/intro?admin=true
-- 2. POST /docs/intro (method not in the rule)
HTTP/1.1 404 Not Found
{"error":{"code":404,"status":"Not Found","message":"Requested url does not match any rules"}}
-- 3. GET /files/notes.txt
HTTP/1.1 200 OK
upstream saw GET /files/notes.txt
-- 4. GET /files/report.pdf (two rules match)
HTTP/1.1 500 Internal Server Error
{"error":{"code":500,"status":"Internal Server Error","message":"Expected exactly one rule but found multiple rules"}}

== Authenticator chain [cookie_session, bearer_token, anonymous] + remote_json authorizer (Keto)
-- 5. no credentials
HTTP/1.1 403 Forbidden
{"error":{"code":403,"status":"Forbidden","message":"Access credentials are not sufficient to access this resource"}}
-- 6. Asha's Kratos cookie
HTTP/1.1 200 OK
upstream saw GET /reports/q3-revenue
  Host: 127.0.0.1:21512
  X-User-Id: 99f20cfa-47f1-4f68-9966-544376d2fc78
  Cookie: csrf_token_8b142bb38f343283bd7361a8f8ae9...TCHeRAE=
-- 7. Asha's Kratos session token as a bearer token
HTTP/1.1 200 OK
upstream saw GET /reports/q3-revenue
  Host: 127.0.0.1:21512
  X-User-Id: 99f20cfa-47f1-4f68-9966-544376d2fc78
  Authorization: Bearer ory_st_pzSY5vZCNilHIa2dqkpXbKVepcnxwS57
-- 8. a forged ory_kratos_session cookie
HTTP/1.1 401 Unauthorized
{"error":{"code":401,"status":"Unauthorized","message":"Access credentials are invalid"}}
-- 9. an unrelated cookie only
HTTP/1.1 403 Forbidden
{"error":{"code":403,"status":"Forbidden","message":"Access credentials are not sufficient to access this resource"}}
-- 10. Asha's cookie, a report she has no tuple for
HTTP/1.1 403 Forbidden
{"error":{"code":403,"status":"Forbidden","message":"Access credentials are not sufficient to access this resource"}}

== Forwarding traps in cookie_session
-- 11. GET /notes/1 with cookie
HTTP/1.1 200 OK
upstream saw GET /notes/1
-- 12. DELETE /notes/1 with the same cookie (Oathkeeper sends DELETE to whoami)
HTTP/1.1 200 OK
upstream saw DELETE /notes/1
-- 13. HEAD /notes/1 with the same cookie (Oathkeeper sends HEAD to whoami)
HTTP/1.1 200 OK
-- 13b. HEAD /notes-fixed/1 (force_method: GET)
HTTP/1.1 200 OK
-- 14. GET /broken/x (preserve_path: false, so Kratos is asked for /broken/x)
HTTP/1.1 401 Unauthorized
{"error":{"code":401,"status":"Unauthorized","message":"Access credentials are invalid"}}

== Error handlers
-- 15. GET /legacy/x without a token (www_authenticate)
HTTP/1.1 401 Unauthorized
Www-Authenticate: Basic realm=reports
Unauthorized
-- 16. GET /admin/x, Accept: application/json
HTTP/1.1 401 Unauthorized
{"error":{"code":401,"status":"Unauthorized","message":"Access credentials are invalid"}}
-- 17. GET /admin/x, Accept: text/html (redirect and json both responsible)
HTTP/1.1 500 Internal Server Error
{"error":{"code":500,"status":"Internal Server Error","reason":"Found more than one error handlers to be responsible for this request. This is a configuration error that needs to be resolved by the system administrator.\"","message":"An internal server error occurred, please contact the system administrator"}}
-- 18. GET /closed/x (deny authorizer)
HTTP/1.1 403 Forbidden
{"error":{"code":403,"status":"Forbidden","message":"Access credentials are not sufficient to access this resource"}}

== Rules are code: a new rule is appended to the watched file
Rules loaded: docs files-any files-pdf reports notes notes-fixed broken-path legacy admin closed debug
-- 19. GET /debug/x
HTTP/1.1 200 OK
upstream saw GET /debug/x
  Host: 127.0.0.1:21512
  X-Debug: s3cr3t-from-the-environment

== What the upstream received (its own log)
DELETE /notes/1 X-User-Id="<Asha's id>"
HEAD /notes/1 X-User-Id=""
HEAD /notes-fixed/1 X-User-Id="<Asha's id>"
```

### Reading the output

- **Steps 1 and 2:** `?admin=true` did not affect matching, so never put authorization meaning into query parameters at the edge. The method did: `POST` matched no rule.
- **Steps 3 and 4:** `files-any` and `files-pdf` overlap for `.pdf` URLs. Text files worked; PDFs failed with `500` for everyone. Overlapping rules are not resolved by specificity.
- **Step 5:** no credentials. `cookie_session` and `bearer_token` were not responsible, `anonymous` made the subject `guest`, and Keto said no: `403`, not `401`. Putting `anonymous` at the end of a chain turns "please log in" into "forbidden", which browsers cannot act on. Use it only where anonymous access is a real case for the authorizer.
- **Steps 6 and 7:** the cookie and the Kratos session token both worked, through different authenticators, and Keto allowed Asha. Step 7 also shows the session token arriving at the upstream in `Authorization`: whatever credential the client sent, the upstream gets it too, unless a mutator replaces it.
- **Step 8:** a forged `ory_kratos_session` made `cookie_session` responsible, Kratos rejected it, and **the chain stopped with `401`**. It did not fall through to `anonymous`. That is the safe behaviour: a bad credential is never downgraded to "anonymous".
- **Step 9:** an unrelated cookie only. Because the global config sets `only: [ory_kratos_session]`, `cookie_session` was not responsible and the request became `guest`. Without `only`, any cookie at all (an analytics cookie, a theme preference) would make `cookie_session` responsible, send the cookies to Kratos, and stop the chain with `401`.
- **Step 10:** authenticated but not permitted: the report name came from the regular-expression capture group, and Keto had no tuple for `q4-plan`.
- **Steps 12, 13 and the upstream log:** without `force_method`, Oathkeeper sent Kratos the original method. Kratos v26.2.0 registers `whoami` for `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `CONNECT`, `OPTIONS` and `TRACE` (`session/handler.go`), and `deleteMySession` special-cases `DELETE /sessions/whoami` to run `whoami` too, so `DELETE` worked. `HEAD` is the surprise: Kratos answered `200` with no body, the `subject_from` path found nothing, and **Oathkeeper authenticated the request with an empty subject**. The upstream received `X-User-Id=""`. With `force_method: GET` (step 13b) the subject was there. Always set `force_method: GET` for Kratos.
- **Step 14:** `preserve_path: false` made Oathkeeper ask Kratos for `/broken/x` instead of `/sessions/whoami` (`PrepareRequest` in `authenticator_cookie_session.go` replaces the path), Kratos answered `404`, and any non-`200` is `401`. A valid session was rejected. This is the most common reason "Oathkeeper rejects my logged-in users".
- **Step 15:** `www_authenticate` produced a Basic challenge, which makes browsers show a username and password dialog. Use it only for clients that expect Basic authentication.
- **Steps 16 and 17:** the `admin` rule lists `redirect` (with a `when`) and `json` (without). For an API client only `json` matched; for a browser both matched and the request failed with `500`.
- **Step 18:** `deny` gives `403` regardless of identity.
- **Step 19:** the file repository is watched, so the new rule was live within a second, and its header template read Oathkeeper's environment with Sprig's `env` function and sent the secret to the upstream. Whoever can write rules can read every environment variable of the Oathkeeper process. Treat the rules repository like code with production access: reviewed, write-protected, and never fetched from a location others can change.

## What each party trusts

| Party | Trusts | Must make sure |
|---|---|---|
| Rule author | That the rule matches exactly the intended URLs and nothing else | No overlaps; patterns anchored as intended; schemes and ports right |
| Oathkeeper | Its rule repository and its environment | Repository is write-protected; secrets come from files or a secret store rather than variables that rules can read, if rule authors are not fully trusted |
| `cookie_session` and `bearer_token` | The session store at `check_session_url` | Correct path, method and JSON paths |
| `remote_json` authorizer | The authorizer's `200` or `403` | The payload template uses the authenticated subject, not something from the request |
| Upstream | Headers set by `header` and `id_token` mutators | Routes with `noop` are not trusted for identity |

## How it looks in Ory

- **Rule repositories** (`access_rules.repositories`): `file://` paths (watched with filesystem notifications), `http(s)://` URLs, `inline://` base64-encoded JSON or YAML, and `s3://`, `gs://`, `azblob://` buckets (`rule/fetcher_default.go`). Several repositories are merged; IDs must stay unique.
- **The rules API:** `GET /rules` and `GET /rules/{id}` on the API port list what is loaded. There is no write API; rules change by changing the repository.
- **Validation at load:** rules naming unknown or disabled handlers are reported in the log. Note that `RepositoryMemory.Match` also considers rules that failed validation (`invalidRules`), so an invalid rule can still cause a "more than one rule" `500`.
- **Version field:** a rule's `version` lets Oathkeeper migrate old rule formats (`rule/rule_migrator.go`); set it to the Oathkeeper version you wrote the rule for.
- **Helm:** the `ory/oathkeeper` chart (0.65.0, `appVersion: v26.2.0`) has an `oathkeeper.accessRules` value and an optional maester controller that turns Kubernetes `Rule` resources into the rules file ([[09 - Running Ory on Kubernetes]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Logged-in users get `401` | `cookie_session` without `preserve_path: true`; or `subject_from`/`extra_from` paths wrong for Kratos (`identity.id`, `@this`) |
| Users with an analytics cookie get `401` on public pages | `cookie_session` without `only`, in a chain before `anonymous` |
| Anonymous users get `403` where a login redirect was expected | `anonymous` at the end of the chain; the authorizer denies `guest` |
| `HEAD` requests reach the upstream with an empty user | No `force_method: GET` on `cookie_session` |
| Random `500` on some URLs only | Two rules overlap for those URLs, or overlapping error handlers |
| Template error `nil pointer evaluating interface {}` and `500` | A mutator template indexes into `.Extra` fields that another authenticator in the chain does not produce; guard with Sprig's `dig` |
| Secrets appear in upstream logs or headers | Rule templates using `env`; rules repository writable by too many people |
| Keto authorizer always errors | `keto_engine_acp_ory` used against a modern Keto; use `remote_json` with `/relation-tuples/check` |

## Debugging

- Hit `/decisions` with the method and URL in question; the response is the rule's verdict without side effects on the upstream.
- `GET /rules/{id}` shows the merged rule exactly as Oathkeeper sees it.
- Set `log.level: debug` briefly; authenticators log why they were not responsible or why they rejected.
- For `cookie_session`, call the check URL yourself with the same cookie, method and path that Oathkeeper would use. If you get anything but `200` with a JSON body containing your `subject_from` path, Oathkeeper will too.
- Test overlaps: for each rule, write one URL it must match and one it must not, and run them through `/decisions` in CI. [[08 - API Gateway Authorization]] builds this into a pattern.

## When to use which handler

| Need | Handler |
|---|---|
| Browser with a Kratos session | `cookie_session` with `preserve_path: true`, `force_method: GET`, `only: [ory_kratos_session]`, `subject_from: identity.id`, `extra_from: "@this"` |
| Native app with a Kratos session token | `bearer_token` with the same settings |
| Hydra JWT access tokens | `jwt` with `trusted_issuers`, `target_audience`, `allowed_algorithms`, `required_scope` |
| Hydra opaque access tokens | `oauth2_introspection` with `target_audience` and a short or no cache |
| Permission per object | `remote_json` to Keto |
| Upstream needs identity in a verifiable form | `id_token` mutator |
| Upstream needs extra data per user | `hydrator` mutator, with its cache |
| Browser should be sent to login | `redirect` error handler with a `when` on `Accept: text/html` |

## Key takeaways

- A rule matches method plus `scheme://host/path`, never the query string; exactly one rule must match.
- Authenticators fall through only when they find no credential of their kind; a bad credential stops the chain.
- Kratos needs four non-default `cookie_session` settings: `preserve_path`, `force_method: GET`, `subject_from: identity.id`, `extra_from: "@this"`, and `only` is strongly advised.
- Without `force_method`, a `HEAD` request was authenticated with an empty subject.
- Overlapping rules or overlapping error handlers produce `500` for the overlapping requests.
- Rule templates can read Oathkeeper's environment; the rules repository is privileged code.

## Common misconceptions

- **"The most specific rule wins."** No ordering or specificity exists; overlaps are errors.
- **"`anonymous` at the end is a harmless fallback."** It changes `401` into whatever the authorizer says about `guest`, usually `403`.
- **"A rejected cookie falls through to the next authenticator."** It stops the chain, which is good.
- **"Oathkeeper's defaults are tuned for Kratos."** The `cookie_session` defaults assume a session store that answers on the request's own path with a `subject` field.
- **"Rules are just configuration."** They contain templates with access to the environment and decide who gets in. Review them like code.

## Self-check questions

1. Which parts of a request does matching compare, and which part does it ignore?
2. In step 5, why was the answer `403` rather than `401`?
3. Why did step 8 not fall through to `anonymous`?
4. What did Oathkeeper send to Kratos in step 14, and why was the result `401`?
5. Why did the `HEAD` request in step 13 reach the upstream with an empty `X-User-Id`?
6. What made step 17 fail, and how would you fix the rule?
7. Who should be allowed to write to the rules repository, and why?

> [!success]- Answers
> 1. The method and `scheme://host/path` (host including port, path cleaned). The query string is ignored.
> 2. No credential was present, so `anonymous` set the subject to `guest`; the `remote_json` authorizer asked Keto, which returned `403` for `guest`.
> 3. `cookie_session` was responsible (an `ory_kratos_session` cookie was present) and Kratos rejected it. Any error other than "not responsible" ends the chain.
> 4. `GET /broken/x` with the cookie, because `preserve_path: false` replaces the check URL's path with the request path. Kratos answered `404`; Oathkeeper treats every non-`200` as unauthorized.
> 5. Oathkeeper forwarded the `HEAD` method to `/sessions/whoami`. Kratos answered `200` with no body, so the `identity.id` path found nothing and the subject was empty. `force_method: GET` fixes it.
> 6. Both rule-level error handlers matched the browser's unauthorized error: `redirect` through its `when`, `json` because it had none. Remove `json` from the rule (leave it as the global fallback) or give it a `when` that excludes `text/html`.
> 7. Only the people and pipelines you would trust with Oathkeeper's environment and with access decisions for every protected service, because templates can read environment variables and rules decide access.

## Exercises

1. Remove `only` from the global `cookie_session` config and rerun step 9. Explain the result.
2. Rewrite the demo with `matching_strategy: glob` and adjust the `reports` rule so it still works. What do you lose?
3. Make `files-pdf` and `files-any` not overlap using a regular-expression negative pattern, and add a CI check that sends one URL of each kind to `/decisions`.
4. Replace the `X-User-Id` header in the `reports` rule with an `id_token` mutator and verify the token in the upstream ([[03 - Edge Authentication Patterns]]).
5. Move the introspection client secret from an environment variable to a file mounted into the container, and confirm the `debug` rule can no longer read it.

## What changed in your mental model?

Before: a rule was a URL and a list of plug-ins. After: a rule is a tiny program with sharp edges. Matching is all-or-nothing and overlap-intolerant. Authenticator chains have a precise fall-through rule that favours safety. The handler defaults were written for a different session store than the one you use, and the template language can see the process environment. You now read a rule set the way you would read authorization code in a pull request.

## Can you explain this to a teammate?

A teammate's Oathkeeper rule rejects every logged-in user with `401`, and they plan to "fix" it by switching the rule to `anonymous`. Using steps 8 and 14, explain what is actually wrong and what the four Kratos settings do.

## Red-team this design

> All rules come from an `https://` URL pointing at a configuration repository that every developer can push to. A catch-all rule `https://app.example.com/<.*>` uses `[cookie_session, anonymous]` with Oathkeeper's default `cookie_session` settings and `allow`, and more specific rules for `/admin/<.*>` use `cookie_session` and Keto. The upstream trusts `X-User-Id` on every path. Oathkeeper's environment contains the Hydra introspection client secret.

What can go wrong?

> [!success]- Discussion
> - **Overlapping rules:** every `/admin/...` URL matches both the catch-all and the admin rule, so admin is down with `500`, and the tempting fix is deleting the admin rule.
> - **Catch-all with `anonymous` and `allow`:** everything not covered by a narrower rule is open, and new paths are open by default.
> - **Default `cookie_session`:** no `preserve_path`, so real sessions fail and every logged-in user becomes `401`; or, if `only` is missing, any cookie triggers the check.
> - **`X-User-Id` trusted everywhere:** on routes with `noop` or `anonymous`, clients can set it themselves.
> - **Rules writable by every developer, fetched over the network:** any developer can add a rule that sends `{{ env "..." }}` to a server they control, or opens any path.
> - **Better design:** rules in a reviewed repository with branch protection; no catch-all, default deny; Kratos-specific `cookie_session` settings; `id_token` mutator instead of plain headers; secrets mounted as files; CI that tests each rule against must-match and must-not-match URLs.

## Common interview and system-design question

*"How do you keep edge authorization rules correct as the number of services grows?"* A strong answer treats rules as code: one owner per rule, review, tests that send known URLs through the decision API, and a default-deny posture with no catch-all. It explains exact-one matching and why overlaps fail loudly, the fall-through semantics of authenticator chains, and why identity should reach services as a signed token rather than a header. Strong candidates mention that templates can access secrets and that the rule store is therefore privileged.

## What to build next

Do exercise 4, because it leads straight into [[03 - Edge Authentication Patterns]], where Oathkeeper turns sessions, JWTs and opaque tokens into one verifiable token for the upstream. [[Lab 11 - Protecting an API with Oathkeeper]] puts a full rule set into practice.

**Next:** [[03 - Edge Authentication Patterns]]
