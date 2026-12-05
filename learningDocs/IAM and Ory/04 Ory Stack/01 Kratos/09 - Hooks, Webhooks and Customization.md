#iam-ory #ory-stack #kratos

# Hooks, webhooks and customization

> [!abstract] What you will learn
> - Where Kratos lets you run your own logic: before hooks, after hooks, per method or global, and the built-in hooks (`session`, `revoke_active_sessions`, `require_verified_address`, `show_verification_ui`).
> - How a `web_hook` is built: URL, Jsonnet body over the `ctx` object, authentication, and the three response modes (wait and ignore, parse, fire and forget).
> - What a parsing web hook can change about an identity (traits, metadata, state, addresses, external ID) and what it cannot (credentials), measured against Kratos v26.2.0.
> - How to reject a flow with your own validation message, and how to skip a hook from Jsonnet with `error 'cancel'`.
> - The operational edges: a synchronous hook that is down blocks every login, retries make hooks run more than once, async hooks are not queued, and `ctx.request_cookies` hands the user's session cookie to whoever receives a careless template.
> - What you cannot customize in Kratos, and where that logic belongs instead.

## The problem

Kratos runs the identity flows for you, and that is the point. But every real product needs a few things Kratos does not know about: put new users into the CRM (customer relationship management system), refuse sign-ups from a competitor's domain, give every account a plan, email Asha when her password changes ([[06 - Recovery and Verification]] showed Kratos does not), or restrict a homelab to a handful of GitHub accounts ([[07 - Social Sign-In and Account Linking]]). You cannot fork Kratos for each of these. Hooks are the extension points: named moments in each flow where Kratos either does something built in or calls your HTTP endpoint.

The design question is always the same: is this logic **on the critical path** (the flow must wait for it, and may fail because of it) or **a notification** (the flow should finish whatever happens)? Kratos supports both, and choosing wrong gives you either an outage or silently lost events.

## Concepts

### Where hooks run

Every self-service flow has `before` and `after` hook lists in `kratos.yml`:

| Flow | `before` (when the flow is created) | `after` (when the flow succeeds) |
|---|---|---|
| Registration | `selfservice.flows.registration.before.hooks` | `selfservice.flows.registration.after[.<method>].hooks` |
| Login | `selfservice.flows.login.before.hooks` | `selfservice.flows.login.after[.<method>].hooks` |
| Settings | `selfservice.flows.settings.before.hooks` | `selfservice.flows.settings.after[.<method>].hooks` (`password`, `totp`, `oidc`, `webauthn`, `passkey`, `lookup_secret`, `profile`) |
| Recovery | `selfservice.flows.recovery.before.hooks` | `selfservice.flows.recovery.after.hooks` |
| Verification | `selfservice.flows.verification.before.hooks` | `selfservice.flows.verification.after.hooks` |

`after` hooks can be global (`after.hooks`) or per method (`after.password.hooks`, `after.oidc.hooks`, …). Per-method lists **replace** the global list for that method, they do not add to it: "global hooks are added only if no strategy specific hooks are defined" (comment in `driver/registry_default_registration.go`). Forgetting this is how a web hook "stops firing" after someone adds a per-method `session` hook. In registration and settings the fallback exists only for non-parsing hooks: the pre-persist lists, where parsing hooks run, are read from the per-method key alone (`PostRegistrationPrePersistHooks` in `driver/registry_default_registration.go`, `PostSettingsPrePersistHooks` in `driver/registry_default_settings.go`), and the post-persist path skips parsing hooks. A `parse: true` web hook in the global `after.hooks` of these two flows therefore never runs (read from the source, not run in the demo). Put parsing hooks in per-method lists.

### Built-in hooks

| Hook | Allowed in | Effect |
|---|---|---|
| `session` | registration after | Logs the new user in. Without it, registration creates the identity and the user must log in |
| `revoke_active_sessions` | login after, recovery after, settings after (auth methods) | Revokes the identity's other sessions |
| `require_verified_address` | login after | Refuses to finish login until the identifier is verified |
| `verification` | login after | Sends a verification message if the address is unverified |
| `show_verification_ui` | registration after, login after, settings after `profile` | Adds a `continue_with` item pointing at the verification flow |
| `web_hook` | everywhere above | Calls your endpoint |
| `b2b_sso` / `organization` | registration and login | Ory Network and Ory Enterprise License (OEL) organizations; not used in open source |

The allowed set per position comes from the schema definitions such as `selfServiceAfterRecoveryHooks` and `selfServiceAfterSettingsAuthMethod` in `embedx/config.schema.json`. When verification is enabled, Kratos inserts its own verification sender at the front of the after-registration list regardless of your configuration ([[06 - Recovery and Verification]]).

### Anatomy of a `web_hook`

An illustrative configuration:

```yaml
- hook: web_hook
  config:
    id: enrich-and-gate                    # shows up in logs
    url: https://hooks.example.com/pre-persist
    method: POST
    body: file:///etc/kratos/hooks/pre-persist.jsonnet   # also https:// or base64://
    auth:
      type: api_key                        # or basic_auth
      config: { name: X-Hook-Key, value: "...", in: header }
    response:
      parse: true                          # or ignore: true, or neither
```

**The body is Jsonnet over `ctx`.** Kratos evaluates the template with one top-level argument, `ctx` (`vm.TLACode("ctx", …)` in `request/builder.go`), which is the `templateContext` struct in `selfservice/hook/web_hook.go`:

| Field | Contents |
|---|---|
| `flow` | The flow object (ID, type, request URL, UI, transient payload) |
| `identity` | The identity, after the flow (absent in before hooks) |
| `session` | The session, where there is one (login after, settings, registration post-persist) |
| `request_headers` | The browser's request headers, **filtered** by `clients.web_hook.header_allowlist` (default: `Accept`, `Accept-Encoding`, `Accept-Language`, `Content-Length`, `Content-Type`, `Origin`, `Priority`, `Referer`, the `Sec-Ch-Ua*` and `Sec-Fetch-*` headers, `True-Client-Ip`, `User-Agent`) |
| `request_method`, `request_url` | The browser's request |
| `request_cookies` | **Every** cookie the browser sent, **not filtered** |

The password migration hook (`selfservice.methods.password.config.migrate_hook`, [[10 - Admin APIs and Identity Management]]) differs in two ways: its `ctx` also carries `password` and `identifier`, and its `request_headers` are **all** the browser's headers, because it builds the context itself without applying `header_allowlist` (`PasswordMigration.Execute` in `selfservice/hook/password_migration_hook.go`); `request_cookies` again holds every cookie.

A POST hook must have a body template; otherwise the call fails with "got empty template path for request with body" (`addBody` in `request/builder.go`). If the template evaluates `error 'cancel'`, Kratos skips the call without failing the flow (`ErrCancel` in `request/builder.go`).

**Three response modes:**

| Mode | Config | Kratos waits? | Response used? | Can stop the flow? |
|---|---|---|---|---|
| Notify, synchronously | neither flag | Yes | No (status only) | Yes: a 4xx answer (other than 429) fails the flow with 502; 429 and 5xx answers other than 501 are retried, and when every attempt fails the flow fails with 500 "giving up after 3 attempt(s)" (step 5) |
| Parse | `response.parse: true` | Yes | Yes: identity changes or validation messages | Yes, with your messages |
| Fire and forget | `response.ignore: true` | No (runs in a goroutine) | No | No |

`parse` and `ignore` cannot both be set. `can_interrupt` is the deprecated name for `parse`.

In registration and settings, parsing hooks run **before** the identity is saved (pre-persist), and non-parsing hooks run **after** (post-persist) (`ExecutePostRegistrationPrePersistHook` and `ExecutePostRegistrationPostPersistHook`). So only a parsing hook can block the creation of an account.

**What a parsing hook can change.** On `200`, Kratos reads `identity` from the response body and copies over, when present: `traits`, `schema_id`, `state`, `verifiable_addresses`, `recovery_addresses`, `metadata_public`, `metadata_admin` and `external_id` (`parseWebhookResponse`). Nothing else. `204` means "no changes". On `≥ 400`, Kratos expects `{"messages": [{"instance_ptr": "#/traits/email", "messages": [{"id": …, "text": …, "type": "error"}]}]}` and shows those messages in the flow's UI.

**HTTP client behaviour.** Hooks use Kratos's resilient HTTP client with at most 2 retries and a 30-second timeout (`HTTPClient` in `driver/registry_default.go`), reading at most 5 MB of response. `clients.http.disallow_private_ip_ranges` (default `false`) blocks hooks (and Jsonnet URL fetches) to private addresses, which matters if hook URLs or templates can be influenced by anyone but you.

```mermaid
sequenceDiagram
    participant B as Browser
    participant K as Kratos
    participant H as Your hook service
    B->>K: POST /self-service/registration (traits, password)
    K->>K: validate, hash password
    K->>H: pre-persist web_hook (parse: true), body from Jsonnet(ctx)
    alt 200 with identity changes
        H-->>K: {"identity": {"metadata_public": ...}}
        K->>K: apply changes, save identity
        K-)H: post-persist web_hook (ignore: true), not awaited
        K-->>B: 200 + session (session hook)
    else 400 with messages
        H-->>K: {"messages": [...]}
        K-->>B: 400, flow shows the hook's message, nothing saved
    end
```

## Seeing it: five hooks against real Kratos

The demo runs Kratos v26.2.0 (in-memory database) with five web hooks pointing at a small Go receiver (`receiver/main.go`, standard library) that logs what it gets and answers according to the path. A Python script drives the browser flows with the same `Browser` helper as earlier chapters.

The hooks in `kratos.yml` (excerpt: the `ui_url` lines and the rest of the file are left out):

```yaml
selfservice:
  flows:
    login:
      after:
        password:
          hooks:
            - hook: web_hook
              config:
                id: login-audit
                url: http://127.0.0.1:21032/login
                method: POST
                body: file://./hooks/login.jsonnet
    registration:
      before:
        hooks:
          - hook: web_hook
            config:
              id: before-registration
              url: http://127.0.0.1:21032/before-registration
              method: POST
              body: file://./hooks/before-registration.jsonnet
              auth:
                type: api_key
                config: { name: X-Hook-Key, value: demo-hook-key, in: header }
      after:
        password:
          hooks:
            - hook: web_hook
              config:
                id: enrich-and-gate
                url: http://127.0.0.1:21032/pre-persist
                method: POST
                body: file://./hooks/pre-persist.jsonnet
                response: { parse: true }
            - hook: web_hook
              config:
                id: crm-sync
                url: http://127.0.0.1:21032/post-persist
                method: POST
                body: file://./hooks/post-persist.jsonnet
                response: { ignore: true }
            - hook: session
    settings:
      after:
        password:
          hooks:
            - hook: web_hook
              config:
                id: password-changed-notice
                url: http://127.0.0.1:21032/settings-password
                method: POST
                body: file://./hooks/everything.jsonnet
```

The Jsonnet bodies:

```jsonnet
// hooks/before-registration.jsonnet
function(ctx) {
  flow_id: ctx.flow.id,
  flow_type: ctx.flow.type,
  request_url: ctx.request_url,
  user_agent: ctx.request_headers['User-Agent'][0],
}

// hooks/pre-persist.jsonnet
function(ctx) {
  email: ctx.identity.traits.email,
  schema_id: ctx.identity.schema_id,
}

// hooks/post-persist.jsonnet
function(ctx)
  // Test accounts are not sent to the CRM: 'cancel' skips this web hook.
  if std.endsWith(ctx.identity.traits.email, '@test.example') then error 'cancel'
  else {
    identity_id: ctx.identity.id,
    email: ctx.identity.traits.email,
  }

// hooks/everything.jsonnet
// Deliberately sends the whole context, to show what Kratos makes available.
function(ctx) ctx
```

What the receiver answers:

- `/pre-persist`: for `@blocked.example` addresses, `400` with a validation message on `#/traits/email`. Otherwise `200` with `metadata_public: {plan: "free"}`, `metadata_admin: {crm_id: …}`, `external_id: …`, **and** a `credentials.password.config.hashed_password` field containing a hash it chose, to test whether Kratos accepts credentials from a hook.
- `/post-persist`: sleeps 2 seconds (a slow CRM), then `204`.
- `/settings-password`: logs which headers and cookies arrived, and keeps the `ory_kratos_session` value.
- `/login`: `204`, or `503` after the script switches it "down".

> [!warning] Toy code
> The receiver keeps a captured session cookie to prove a point. Never log or store cookies in a real hook service.

Output (Kratos built from the v26.2.0 tag with `-tags sqlite`, Go 1.27.4, Python 3.13, captured 2026-11-29):

```text
== 1. Asha registers: before hook, a pre-persist hook that edits the identity, an async post-persist hook
   registration -> 200 in 0.22 s
      [hook] before-registration: api-key="demo-hook-key" body=map[flow_id:ecf05406-e27d-4028-b87f-4c50b5b881cb flow_type:browser request_url:http://127.0.0.1:21030/self-service/registration/browser user_agent:Python-urllib/3.13]
      [hook] pre-persist: body=map[email:asha@example.com schema_id:person]
   stored identity: metadata_public = {'plan': 'free'} | metadata_admin = {'crm_id': 'crm-asha'} | external_id = ext-asha
   password hash came from Kratos, not the hook: $2a$12$... | attacker hash present: False
   after 2 s:
      [hook] post-persist (after 2 s): body=map[email:asha@example.com identity_id:c7764edb-b0f1-4f40-928a-f586c61f51f5]
== 2. A sign-up from a blocked domain: the pre-persist hook answers 400 with a message
   registration -> 400 ['traits.email: 4000100 Sign-ups from this domain are not allowed.']
      [hook] before-registration: api-key="demo-hook-key" body=map[flow_id:a2a09ae8-33d4-459a-a511-913b9e93cdf8 flow_type:browser request_url:http://127.0.0.1:21030/self-service/registration/browser user_agent:Python-urllib/3.13]
      [hook] pre-persist: body=map[email:mallory@blocked.example schema_id:person]
   identities created: 0
== 3. A test account: the post-persist Jsonnet calls error 'cancel'
   registration -> 200; hook calls: {'/before-registration': 1, '/pre-persist': 1}
      [hook] before-registration: api-key="demo-hook-key" body=map[flow_id:3937f9e8-09ad-4c20-8471-272255edb3fd flow_type:browser request_url:http://127.0.0.1:21030/self-service/registration/browser user_agent:Python-urllib/3.13]
      [hook] pre-persist: body=map[email:qa@test.example schema_id:person]
== 4. Asha changes her password: the settings hook receives the whole context
   settings -> 200 success
      [hook] settings-password: identity=true request_headers=5 request_cookies=[csrf_token_9b0648687f77fbccf5eda34d181dd9978d7d752c0cc796273c3f4c144bcfd1c6=UPOrcFGjzuwh... ory_kratos_session=MTc5NTkyNDQx...]
   the hook target replays the cookie it received: whoami -> 200 {'email': 'asha@example.com'}
== 5. The login web hook target goes down (answers 503)
   login -> 500 None 'POST http://127.0.0.1:21032/login giving up after 3 attempt(s)' (3.2 s)
   cookies in the browser: ['csrf_token_9b0648687f77fbccf5eda34d181dd9978d7d752c0cc796273c3f4c144bcfd1c6']
   calls to /login: 3
      [hook] login: answering 503
      [hook] login: answering 503
      [hook] login: answering 503
== kratos log: web hook lines
    9 x info    Dispatching webhook
    2 x error   Webhook request failed
    8 x info    Webhook request succeeded
```

Two consecutive runs produced the same output apart from flow and identity IDs, cookie values and timings.

### Reading the output

**Before hook (step 1).** The before-registration hook fired when the flow was *created*, with the flow ID, the request URL and the `User-Agent` (an allow-listed header), and with the API key header from `auth`. There is no identity yet at that point. Before hooks suit rate limiting, geo-blocking or logging attempts.

**A parsing hook edits the identity (step 1).** The pre-persist hook's `200` response added public and admin metadata and an `external_id`, and they were stored with the identity. The forged `credentials` in the same response were ignored: the stored hash is Kratos's own bcrypt hash (`$2a$12$`), and the attacker's string appears nowhere in the identity. Hooks can shape data, not authentication.

**Fire and forget (step 1).** Registration returned in about 0.2 seconds although the CRM hook took 2 seconds: Kratos did not wait for the `ignore: true` hook. Its log line appeared two seconds later.

**Rejecting a flow (step 2).** The `400` response's message appeared in the registration flow under `traits.email`, exactly as the hook wrote it, and no identity was created, because parsing hooks run before persisting.

**Skipping from Jsonnet (step 3).** For `qa@test.example`, the receiver counted calls to the before and pre-persist hooks but none to `/post-persist`: the template's `error 'cancel'` skipped it, and registration still succeeded.

**The session cookie leaves Kratos (step 4).** The settings hook used a template that sends all of `ctx`. The receiver got only 5 request headers (the allow-list removed `Cookie`), but `request_cookies` contained the CSRF (cross-site request forgery) cookie *and* `ory_kratos_session`. Replaying that value against `whoami` returned Asha's session. Whoever runs, logs or can read traffic to that hook endpoint can impersonate the user.

**A down hook blocks login (step 5).** The login after-hook is synchronous. When it answered `503`, Kratos tried 3 times (the original call plus 2 retries) over 3.2 seconds, then failed the login with `500` and the message "giving up after 3 attempt(s)". No session cookie was set: Asha's correct password did not get her in. Every login depends on that hook's availability.

**Logs.** Kratos logged each dispatch, each success at info, and each final failure at error (one for step 5, plus the deliberate `400` in step 2). Retries are not logged as separate dispatches. There are 8 successes for 9 dispatches plus 2 failures because step 3's cancelled hook returns before it is dispatched and is still logged as "Webhook request succeeded" (`execute` in `selfservice/hook/web_hook.go`).

## Rules for production hooks

> [!danger] Never send `ctx` or `ctx.request_cookies` to a hook
> `request_cookies` is not filtered by the header allow-list and contains `ory_kratos_session`. Write templates that pick the fields the receiver needs, usually `ctx.identity.id`, a few traits and `ctx.flow.id`. Ory's own examples do this (`function(ctx) { user_id: ctx.identity.id }` in [Integrate with Ory through webhooks](https://www.ory.com/docs/guides/integrate-with-ory-cloud-through-webhooks), read 2026-11-29).

> [!warning] Trap: retries make hooks run more than once
> The client retries failed calls, so a hook that times out after doing its work runs again. Make hook endpoints idempotent: key side effects on `ctx.flow.id` or `ctx.identity.id` and ignore duplicates.

> [!warning] Trap: `ignore: true` is not a queue
> Fire-and-forget hooks run in a goroutine inside the Kratos process (`go func() { _ = makeRequest() }()` in `execute`). Nothing stores them. If Kratos restarts, or the target is down for longer than the retries, the event is gone, and only a warning is logged. For events you must not lose (CRM sync, audit), have the hook write to a durable queue you control, or reconcile periodically from the admin API ([[10 - Admin APIs and Identity Management]]).

> [!tip] Tip: authenticate hooks both ways
> `auth` proves Kratos to your hook service (API key or basic auth). Your service should also be unreachable from the internet: run it on the cluster network, and if hook URLs are configurable by more people than you, set `clients.http.disallow_private_ip_ranges: true` with explicit `private_ip_exception_urls`.

| Use | Mode | Position |
|---|---|---|
| Block sign-ups (domain allow-list, invite codes, GitHub ID allow-list) | `parse: true` | registration after (per method) |
| Enrich the identity (plan, CRM ID, tenant) | `parse: true` | registration after (per method) |
| Audit log, analytics, CRM sync | `ignore: true` plus a durable queue behind it | any after |
| "Your password was changed" or "a new factor was added" email | `ignore: true` | settings after `password`, `totp`, `webauthn`, `passkey`, `lookup_secret` |
| "Your account was recovered" email | `ignore: true` | recovery after |
| Deny login for suspended customers | prefer identity `state: inactive` via the admin API; a synchronous login hook is a single point of failure | |

## What you cannot customize

| You might want | Kratos v26.2.0 | Where it belongs |
|---|---|---|
| Change credentials, hashes or factors from a hook | Not possible: the response parser ignores credentials | Admin API, or the user's own settings flow |
| Your own login page and wording | Kratos has no UI; you write it | Your UI ([[13 - Building a Frontend for Kratos]]); messages come as IDs you can translate |
| A new authentication method | Only the built-in strategies | Federate a provider that has it (OpenID Connect, OIDC) |
| Per-user session lifetime | One global `session.lifespan` | Your app's own session or step-up checks |
| Authorization rules | Out of scope | Keto or your app ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]) |
| Email content | Templates only ([[06 - Recovery and Verification]]) | Courier templates, or an HTTP courier to your own mailer |
| Claims in tokens for other apps | Not in open-source Kratos's session (the `whoami` tokenizer can render a JWT from a template) | Hydra consent session data ([[09 - Hydra and Kratos Together]]) |

## How it looks in Ory

| Item | v26.2.0 |
|---|---|
| Hook positions | `selfservice.flows.<flow>.before.hooks`, `.after.hooks`, `.after.<method>.hooks` |
| Web hook config | `url`, `method`, `headers`, `body` (`file://`, `https://`, `base64://`), `auth` (`api_key` or `basic_auth`), `response.parse`, `response.ignore`, `id`, `emit_analytics_event` |
| Header allow-list | `clients.web_hook.header_allowlist` |
| SSRF (server-side request forgery) guard | `clients.http.disallow_private_ip_ranges`, `clients.http.private_ip_exception_urls` |
| Skip from template | `error 'cancel'` |
| Fields a parse response may set | `traits`, `schema_id`, `state`, `verifiable_addresses`, `recovery_addresses`, `metadata_public`, `metadata_admin`, `external_id` |
| Retries and timeout | 2 retries, 30 s |
| Transient data from the UI | `transient_payload` in a flow submission arrives as `ctx.flow.transient_payload` (not stored) |

## In the homelab

The homelab's first web hook is likely the registration gate: with GitHub as the only way in, a parsing after-registration hook on the `oidc` method can refuse every GitHub account that is not on a short allow-list ([[07 - Federating GitHub]]). Run the hook service in the same namespace as Kratos, reachable only over the cluster network, and do not put a synchronous hook on login: if that pod is down, nobody, including you, can sign in to fix it. Whether to gate registration this way, or to disable registration and create the few identities through the admin API, is a capstone decision.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Hook never fires | A per-method list replaced the global list; or it is a `parse: true` hook in the global registration or settings `after.hooks`; or the template called `error 'cancel'`; or the flow failed before reaching after hooks |
| Registration succeeds but the user is not logged in | No `session` hook in the after-registration list that applies |
| Every login fails with 500 or 502 "upstream" errors | A synchronous login hook is down or slow |
| Hook side effects happen twice | Retries after a timeout or 5xx; make the endpoint idempotent |
| CRM missing some users | `ignore: true` events lost on restart or outage |
| Hook's validation message does not show | Response is not in the `messages` format, or the hook is not `parse: true` |
| Flow fails and the log shows "got empty template path for request with body" | POST hook without `body` |
| Session cookies in the hook service's logs | Template sends `ctx` or `ctx.request_cookies` |

## Debugging

- **Log lines.** Kratos logs "Dispatching webhook", then "Webhook request succeeded" or "Webhook request failed" (error) or the "ignored" warning for `ignore: true`, each with the hook's `id`. Give every hook an `id`.
- **Test templates offline.** Capture one real `ctx` in a development environment (a throwaway receiver like the demo's, never in production), then iterate with `jsonnet --tla-code ctx="$(cat ctx.json)" body.jsonnet`.
- **Reproduce with a mock receiver** that returns `200`, `204`, `400` with messages, and `503`, and walk the flow for each.
- **Watch latency.** Synchronous hooks add their full round trip to the user's request. Measure it.

## When to use what

| Need | Use |
|---|---|
| Decide whether an account may exist | Parsing after-registration hook |
| Add data at sign-up | Parsing hook returning `metadata_*` or `external_id` |
| Notify another system | `ignore: true` hook writing to a durable queue |
| Revoke sessions on recovery or password change | Built-in `revoke_active_sessions` |
| Force verified email before login | Built-in `require_verified_address` |
| Suspend an account | Admin API `state: inactive`, not a hook |
| Anything about credentials or factors | Not hooks |

## Key takeaways

- Hooks run before a flow starts and after it succeeds, globally or per method; per-method lists replace the global list.
- A `web_hook` body is Jsonnet over `ctx`; `error 'cancel'` skips the call.
- Parsing hooks run before the identity is saved, can reject with your own messages, and can change traits, metadata, state, addresses and external ID, but never credentials.
- Non-parsing synchronous hooks fail the flow on any error status; a down login hook locked out a user with the right password after three attempts.
- `ignore: true` hooks do not delay the user and are not durable.
- `ctx.request_cookies` contains the session cookie, unfiltered; send only the fields the receiver needs.
- Retries mean at-least-once delivery: build idempotent receivers.

## Common misconceptions

- **"A web hook can add a custom authentication step."** It can reject a flow, but it cannot add a method or change credentials.
- **"The header allow-list keeps cookies away from hooks."** It filters `request_headers`. `request_cookies` is separate and complete.
- **"Fire-and-forget hooks will be retried until they succeed."** They get the same two retries, inside a goroutine that a restart kills.
- **"Global after-hooks always run."** Not when a per-method list exists for that method.
- **"A login hook is a good place to block suspended users."** It works, but it turns your hook service into a login dependency. Use identity state.

## Self-check questions

1. Why could the pre-persist hook stop Mallory's registration, but the post-persist hook could not have?
2. The hook response in step 1 contained a password hash. What happened to it, and why does that matter?
3. In step 4, which part of `ctx` carried the session cookie, and why did the header allow-list not prevent it?
4. What happened to Asha's login in step 5, how many requests did the hook receive, and what would you change?
5. Your CRM is missing users created during a Kratos restart. Explain why, and how to fix it.
6. You add `after.password.hooks: [{hook: session}]` and your global `after.hooks` web hook stops firing for password registrations. Why?

> [!success]- Answers
> 1. Parsing hooks run before the identity is persisted, so a `400` aborts the flow with nothing saved. Non-parsing hooks run after persisting; by then the account exists.
> 2. Kratos ignored it: the response parser copies only traits, schema ID, state, addresses, metadata and external ID. A compromised or buggy hook cannot set a user's password or factors.
> 3. `ctx.request_cookies`. The allow-list only filters `ctx.request_headers`; `request_cookies` is built separately from every cookie in the request.
> 4. Login failed with 500 after the hook answered 503 three times (one call plus two retries), and no session was issued. Make the login hook `ignore: true` (if it is only for auditing), or remove it from the login path and use identity state or asynchronous processing.
> 5. `ignore: true` hooks run in a goroutine with no persistence, so in-flight and future calls during the restart are lost. Write events to a durable queue from a reliable path, or reconcile from the admin API's identity list.
> 6. Per-method hook lists replace the global list for that method. Add the web hook to the per-method list too.

## Exercises

1. Change `everything.jsonnet` to send only `ctx.identity.id` and `ctx.identity.traits.email`, rerun step 4, and confirm the receiver no longer sees any cookie.
2. Make the login hook `ignore: true`, rerun step 5, and describe what Asha and the audit log each experience.
3. Add a parsing after-registration hook for the `oidc` method in the [[07 - Social Sign-In and Account Linking]] demo that allows only provider subject `248289761001`.
4. Make the receiver's `/post-persist` endpoint idempotent by remembering `identity_id` values, and simulate a timeout (sleep 35 s) to see a retry.
5. Set `clients.http.disallow_private_ip_ranges: true` and observe what happens to the demo's `127.0.0.1` hooks; then add them to `private_ip_exception_urls`.

## What changed in your mental model?

Before: web hooks are a convenience for sending events out of Kratos. After: each hook is either part of the flow's critical path, in which case its availability is your login availability and its response can veto or shape identities, or a best-effort notification that can be lost. The boundaries are precise: hooks can shape identity data but never credentials, and the context Kratos hands them includes the user's cookies, so a careless template turns a hook service into a session-stealing service.

## Can you explain this to a teammate?

A teammate wants to add a synchronous login web hook that calls the billing service "to block unpaid accounts". Using step 5, explain in two minutes what happens when billing is slow or down, and propose a design that blocks unpaid accounts without making billing a login dependency.

## Red-team this design

> A team adds a login after-hook that POSTs `function(ctx) ctx` to a third-party analytics SaaS "so they get all the context". Registration uses a parsing hook that returns whatever JSON the internal user-service sends back, including any `identity` fields it decides to set. The user-service is reachable from the internet with no authentication because "only Kratos knows the URL". CRM sync is `ignore: true` with no reconciliation.

What can go wrong?

> [!success]- Discussion
> - **`ctx` to a third party:** every login sends the user's cookies, including `ory_kratos_session` when present (for example on refresh or step-up logins), plus identity data, to an external company. Send an identity ID and an event name only.
> - **Login hook to a SaaS:** its outage becomes your login outage. Make it `ignore: true`, or better, emit analytics asynchronously from your own system.
> - **Parsing hook trusting the user-service:** it can change `state`, `schema_id`, addresses and metadata. If the user-service is compromised or buggy, it can mark addresses verified or reactivate disabled accounts. Validate what it returns and limit it to the fields you intend.
> - **Unauthenticated, internet-facing hook service:** anyone who finds the URL can call it. Add `auth`, keep it on the internal network, and verify the API key.
> - **No reconciliation for CRM sync:** events are lost on every restart or outage. Reconcile from the admin API or use a durable queue.

## Common interview and system-design question

*"How would you extend a managed identity system with your own business rules?"* A strong answer distinguishes synchronous decisions (registration gates, enrichment) from asynchronous notifications (CRM, audit, emails), explains that synchronous extensions are availability dependencies of login, and covers idempotency under retries, durable queues for events that must not be lost, minimal and explicit payloads (never forwarding cookies or tokens), authenticating the hook channel, keeping credentials out of reach of extensions, and preferring native features (account state, built-in session revocation) over custom hooks where they exist.

## What to build next

Add the "password changed" and "account recovered" notifications to [[Lab 07 - Kratos End to End]] with `ignore: true` hooks and minimal templates. Then read [[10 - Admin APIs and Identity Management]]: the reconciliation path for lost hook events, and the API that a parsing hook must never be allowed to imitate.

**Next:** [[10 - Admin APIs and Identity Management]]
