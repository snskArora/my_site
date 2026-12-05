#iam-ory #ory-stack #kratos

# Kratos configuration walkthrough

> [!abstract] What you will learn
> - How Kratos builds its effective configuration: schema defaults, then each `-c` file in order, then flags, then environment variables, all validated against one JSON Schema.
> - The configuration file section by section (`dsn`, `serve`, `identity`, `selfservice`, `session`, `cookies`, `secrets`, `ciphers`, `hashers`, `courier`, `log`, `tracing` and the rest), with the defaults taken from the v26.2.0 schema, not from memory.
> - What each of the four secret lists protects, what happens when you leave them empty, and how to rotate them without logging everyone out.
> - What `--dev` really switches off, and why it must never reach production.
> - Which changes Kratos applies live from a watched file, and which it silently does not, even though it logs "Configuration change processed successfully".
> - Which keys only work on Ory Network or with the Enterprise License, so you do not configure a feature that open-source Kratos ignores.

## The problem

Kratos has no admin console. Every behaviour you saw in the earlier chapters, from the identity schema ([[02 - Identity Schemas and Traits]]) to hooks ([[09 - Hooks, Webhooks and Customization]]), is switched on, tuned or broken in one configuration file. The v26.2.0 schema behind that file has 28 top-level sections and 302 leaf keys. Most have safe defaults. A handful do not, and they are the ones that decide whether sessions survive a restart, whether stored provider tokens are encrypted, and whether your deployment can be debugged at all.

Ory's documentation describes the hosted Ory Network and is not versioned per release, so this chapter takes every key and default from the source at the `v26.2.0` tag: the schema in `embedx/config.schema.json` and the code in `driver/config/config.go` that reads it. The demo extracts the key list from that schema, so you can check any claim here against the file yourself.

## How Kratos assembles its configuration

Kratos uses Ory's `configx` package (vendored in the Kratos repository under `oryx/configx`). `createProviders` in `oryx/configx/provider.go` stacks the sources in this order, and a later source overrides an earlier one:

```mermaid
flowchart LR
    D["Schema defaults<br>embedx/config.schema.json"] --> F1["-c base.yml"]
    F1 --> F2["-c secrets.yml<br>(later files win)"]
    F2 --> FL["CLI flags<br>--dev, --watch-courier"]
    FL --> ENV["Environment variables<br>SERVE_PUBLIC_BASE_URL"]
    ENV --> V{"Validate merged result<br>against the schema"}
    V -->|"valid"| RUN["Effective config"]
    V -->|"invalid"| EXIT["Exit with JSON pointer<br>to the bad key"]
```

- **Files.** `kratos serve -c a.yml -c b.yml` loads both. Maps merge key by key; a list in a later file replaces the whole list from an earlier one. You cannot delete a key from an earlier file in a later one, which is why the demo keeps secrets in their own file.
- **Environment variables.** Any key can be set from the environment: upper-case it and replace dots with underscores, so `selfservice.methods.password.enabled` becomes `SELFSERVICE_METHODS_PASSWORD_ENABLED` (`Env.extract` in `oryx/configx/koanf_env.go`). The provider matches names against the schema's paths, so it knows the type. Lists accept JSON (`SECRETS_COOKIE='["new","old"]'`) or comma-separated values parsed as CSV (`ToStringSliceE` in `oryx/castx`). Environment variables are how the Helm chart injects `DSN` and the secrets ([[14 - Running and Debugging Kratos]]).
- **Validation.** The merged result is validated once against the schema. Almost every object in the schema sets `additionalProperties: false`, so a typo is an error, not a silently ignored key.
- **Watching.** Every `-c` file is watched. On a change Kratos rebuilds and revalidates the whole configuration and swaps it in. Environment variables are read at start only.

> [!info] Standard versus implementation
> Nothing here is a standard. The schema is Kratos's own contract, and the precedence order is `configx`'s behaviour in v26.2.0. Hydra and Keto use the same `configx` package, so the mechanics carry over to them ([[10 - Hydra Configuration, Database and Deployment]]).

## The file, section by section

The tables list the keys you will touch in practice, with defaults from the v26.2.0 schema. The demo writes the full list of 302 leaf keys, with type, default and allowed values, to `all-keys.txt`.

### Required: `dsn`, `identity`, `selfservice`

The schema's top-level `required` list is exactly these three.

| Key | Default | Notes |
|---|---|---|
| `dsn` | none | Database connection URL: `postgres://…`, `mysql://…`, `cockroach://…`, `sqlite://…?_fk=true`, or `memory` (an in-memory SQLite that migrates itself at start and loses everything at exit). Pool settings ride in the query string (`max_conns`, `max_idle_conns`). [[12 - Kratos Persistence and Database Model]] covers the database. |
| `identity.default_schema_id` | `default` | Must name one of `identity.schemas[].id`. **Not checked at startup** (demo, block 2). |
| `identity.schemas[]` | none | `id` and `url` (`file://`, `https://` or `base64://`). `selfservice_selectable` (default `false`) lets a flow pick a schema with `?identity_schema=`. |
| `selfservice.default_browser_return_url` | none | Where browser flows end when nothing more specific applies. |
| `selfservice.allowed_return_urls` | none | The allow-list for `return_to`. Kratos matches path entries by string prefix, so `https://app.example.com/dashboard` also admits `/dashboard-evil` ([[08 - Open Redirects, Fixation, Hijacking and Replay]]). List exact URLs and end path entries with `/`; dot segments (`/dashboard/../admin`) still pass, because Kratos does not normalise the path. |

### `selfservice.flows`: one block per flow

Each flow (`login`, `registration`, `settings`, `recovery`, `verification`, `logout`, `error`) has a `ui_url` (your UI's page for that flow; the schema's default points at an Ory documentation fallback page, so always set it), a `lifespan` (default `1h` for every flow with a lifespan), and `before` and `after` hook lists, with per-method `after` blocks such as `after.password.hooks` ([[09 - Hooks, Webhooks and Customization]]).

| Key | Default | Notes |
|---|---|---|
| `registration.enabled` | `true` | Turn off for invite-only systems; create identities through the admin API instead ([[10 - Admin APIs and Identity Management]]). |
| `registration.style` | `profile_first` | Two steps: traits first, then the credential. `unified` asks for everything at once. With `profile_first`, v26.2.0 adds an internal `two_step_registration` hook that the open-source build has no implementation for, so every registration flow logs "A configuration for a non-existing hook was found and will be ignored" (`SelfServiceFlowRegistrationBeforeHooks` in `driver/config/config.go`). The warning is harmless; the demo log shows it. |
| `login.style` | `unified` | `identifier_first` is described as experimental in the schema. |
| `settings.privileged_session_max_age` | `1h` | How recently the user must have logged in to change credentials ([[08 - MFA, Passkeys and Step-Up in Kratos]]). |
| `settings.required_aal`, `session.whoami.required_aal` | `highest_available` | The other value is `aal1`. |
| `recovery.enabled`, `verification.enabled` | `false` | Both send messages, so they need the courier ([[06 - Recovery and Verification]]). |
| `recovery.use`, `verification.use` | `code` | `link` is the alternative. |
| `recovery.notify_unknown_recipients` | `false` | Same key under `verification`. When `true`, unknown addresses get an "account access attempted" message. |

### `selfservice.methods`: the credential types

| Method | Enabled by default | Notes |
|---|---|---|
| `password` | yes | `config.min_password_length` 8 (bytes, not characters), `haveibeenpwned_enabled` true, `max_breaches` 0, `ignore_network_errors` true, `identifier_similarity_check_enabled` true. `migrate_hook` calls your service to verify passwords from a legacy system. |
| `profile` | yes | Editing traits in settings. |
| `code` | yes | One-time codes for recovery and verification. `passwordless_enabled` and `mfa_enabled` default to `false`. `config.lifespan` 1h, `config.max_submissions` 5. |
| `link` | no | Magic links for recovery and verification. |
| `totp`, `lookup_secret`, `webauthn`, `passkey` | no | [[08 - MFA, Passkeys and Step-Up in Kratos]]. WebAuthn and passkeys need `config.rp.id` and origins. |
| `oidc` | no | Social and generic OpenID Connect providers ([[07 - Social Sign-In and Account Linking]]). |
| `b2b` | (no `enabled` key) | The schema says: "This feature is not available in the open source licensed code." Use Polis instead ([[01 - Ory Polis - Enterprise SSO as OAuth]]). |

### `serve`: the two listeners

| Key | Default | Notes |
|---|---|---|
| `serve.public.base_url` | none | The URL browsers and apps use. Kratos builds every form action, redirect and link from it. Behind a proxy, set it to the public URL, not the pod address. |
| `serve.public.host` / `port` | `0.0.0.0` / `4433` | |
| `serve.admin.host` / `port` | `0.0.0.0` / `4434` | The admin API has **no authentication** of its own. Keep it on a private network or behind your own gate. |
| `serve.*.tls.cert` / `key` | none | Native TLS. Usually you terminate TLS at the ingress instead. |
| `serve.*.socket` | owner and group of the process, mode `493` (octal 0755) | When listening on a Unix socket. |
| `serve.*.request_log.disable_for_health` | `false` | Set `true` to keep probe noise out of logs. |
| `serve.public.cors.enabled` | `false` | When you enable it, `allowed_origins` defaults to `["*"]` and `allow_credentials` to `true`. Always list explicit origins ([[05 - CORS]]). |

### `session` and `cookies`

| Key | Default | Notes |
|---|---|---|
| `session.lifespan` | `24h` | There is no idle timeout key ([[05 - Sessions, Cookies and Tokens in Kratos]]). |
| `session.earliest_possible_extend` | none | Limits when a session may be extended. |
| `session.cookie.name` | `ory_kratos_session` | |
| `session.cookie.persistent` | `true` | Sets `Max-Age` to `session.lifespan`, so the cookie survives a browser restart. |
| `session.cookie.domain`, `path`, `same_site`, `secure` | none | Override the `cookies.*` values for the session cookie only. |
| `cookies.domain` | none | Applies to the session and CSRF (cross-site request forgery) cookies. Needed when the UI and Kratos are on different hosts of one site ([[13 - Building a Frontend for Kratos]]). |
| `cookies.path` | `/` | |
| `cookies.same_site` | `Lax` | Enum `Strict`, `Lax`, `None`, case-sensitive (demo, block 2). |
| `cookies.secure` | none | When unset, Kratos uses `!dev` (`CookieSecure` in `driver/config/config.go`). |

### `secrets` and `ciphers`

| Key | Constraint | Protects |
|---|---|---|
| `secrets.cookie` | each ≥ 16 characters | The session and continuity cookies (encrypted and authenticated with `gorilla/securecookie`, `CookieManager` in `driver/registry_default.go`) **and** the HMAC (hash-based message authentication code) Kratos stores instead of raw recovery, verification and one-time codes (`persistence/sql/persister_hmac.go`). |
| `secrets.default` | each ≥ 16 characters | The fallback when `secrets.cookie` is empty. |
| `secrets.cipher` | each exactly 32 characters, at least one | The key for `ciphers.algorithm` `aes` or `xchacha20-poly1305`. |
| `secrets.pagination` | each ≥ 16 characters | Encrypts pagination tokens in list APIs. |
| `ciphers.algorithm` | `noop` (default), `aes`, `xchacha20-poly1305` | What Kratos uses to encrypt OpenID Connect (OIDC) provider tokens (ID, access and refresh tokens) stored on the identity (`selfservice/strategy/oidc/strategy.go`). `noop` only hex-encodes them (`cipher/noop.go`). |

In every list, **the first entry is used to encrypt or sign, and every entry is tried to decrypt or verify**. That is the rotation mechanism.

Two defaults deserve a callout each.

> [!danger] Production-critical: empty secrets mean a new random key on every start
> If both `secrets.cookie` and `secrets.default` are empty, `SecretsDefault` generates a random UUID (universally unique identifier) when the process starts and uses it as the key (`driver/config/config.go`). Kratos logs no warning. Every restart, and every second replica, has a different key, so cookies from one process are rejected by the next (demo, block 5). Always set `secrets.cookie` explicitly and share it across replicas.

> [!warning] Trap: the default cipher stores provider tokens in plaintext
> With `ciphers.algorithm` left at `noop`, tokens Kratos receives from social sign-in providers are stored as hex, which anyone with database read access can decode. Kratos warns only when it first needs the cipher ("No encryption configuration found. The default algorithm (noop) will be used, resulting in sensitive data being stored in plaintext", `Cipher` in `driver/registry_default.go`), so a password-only deployment never prints it. Set `xchacha20-poly1305` and a 32-character `secrets.cipher` before enabling OIDC.

### `hashers`

| Key | Default | Notes |
|---|---|---|
| `hashers.algorithm` | `bcrypt` | Or `argon2`. Hashes in another format are rehashed to this algorithm at the user's next login. |
| `hashers.bcrypt.cost` | `12` | Outside `--dev`, any value below 12 is raised to 12 (`HasherBcrypt`). |
| `hashers.argon2.*` | memory `128MB`, iterations 1, parallelism 2×CPUs, salt 16, key 32 | Plus `expected_duration` 500ms and `dedicated_memory` 1GB for warnings. [[05 - Passwords Done Right]] measured them. |

### `courier`

| Key | Default | Notes |
|---|---|---|
| `courier.smtp.connection_uri` | none | `smtps://` for implicit TLS, `smtp://` for STARTTLS. Keep it in a secret; the Helm chart does. |
| `courier.smtp.from_address` | `no-reply@ory.kratos.sh` | Change it, or your mail goes out from Ory's domain and fails SPF (Sender Policy Framework) checks. |
| `courier.delivery_strategy` | `smtp` | Or `http`, to post a JSON message to your own mail service. |
| `courier.channels[]` | none | SMS through an HTTP endpoint (`id: sms`, `type: http`). |
| `courier.message_retries` | `5` | After that, the message is marked abandoned. |
| `courier.worker.pull_count` / `pull_wait` | `10` / `1s` | |
| `courier.templates`, `template_override_path` | none | Your own email templates ([[06 - Recovery and Verification]]). |

### `log`, `tracing`, `clients`, `security`, `database`

| Key | Default | Notes |
|---|---|---|
| `log.level` | `info` | `trace`, `debug`, `info`, `warning`, `error`, `fatal`, `panic`. Debug and trace log the courier's message subjects, which contain one-time codes ([[14 - Running and Debugging Kratos]]). |
| `log.format` | none (text) | Use `json` for anything you ship to a log store. |
| `log.leak_sensitive_values` | none (off) | When on, Kratos stops redacting emails, query strings, cookies and tokens. Development only. |
| `tracing.provider` | none | `otel`, `jaeger` or `zipkin`. This section's schema comes from `oryx/otelx/config.schema.json`, which is why the key walk counts `tracing` as a single leaf. `providers.otlp.server_url`, `insecure` and `sampling.sampling_ratio` are what you set for OpenTelemetry. |
| `clients.http.disallow_private_ip_ranges` | `false` | Turn on to stop web hooks and OIDC discovery from reaching internal addresses (server-side request forgery), with `private_ip_exception_urls` for your own hook targets. |
| `security.account_enumeration.mitigate` | `false` | The schema says it makes it "harder to figure out if an identifier (email, phone number) exists or not" and "does not mitigate all possible attack vectors yet". In v26.2.0 the code reads it only where Kratos picks the login methods to offer for an identifier (the `identifier_first` login style) and in the two-step registration form. With the default `false`, identifier-first login answers an unknown identifier with `4000037` and shows a real account only the methods it has; with `true` every identifier gets the same form. It does not change the duplicate-identifier error at registration (`4000007`) or the login timing difference ([[04 - Registration and Login]]). |
| `database.cleanup.batch_size`, `sleep.tables` | `100`, `1m` | Used by `kratos cleanup sql`. `database.cleanup.older_than` exists in the schema but no code in v26.2.0 reads it; use `--keep-last` ([[12 - Kratos Persistence and Database Model]]). |

### Smaller keys

- `version`: the configuration's intended Kratos version. When it differs from the binary's, Kratos warns at start (`cmd/serve/root.go`). The binary used for the captured output below was built without version stamping and reports `master`, so that warning appears in it; `demos/build-ory.sh` now stamps `v26.2.0`, and the official image reports `v26.2.0`, so neither warns.
- `revision`: any string. `GET /health/config` on the admin port returns it, or, when unset, the SHA-256 of the effective configuration (`RegisterConfigHashRoute` in `driver/config/handler.go`). Useful to confirm that every replica runs the same configuration.
- `oauth2_provider.url`: points Kratos at Hydra's admin API so login and registration handle `login_challenge` ([[09 - Hydra and Kratos Together]]).
- `feature_flags.*`: nine flags that switch individual behaviours. Opt-ins such as `use_continue_with_transitions` and `faster_session_extend` default to `false` (the old behaviour); the `legacy_*` flags, such as `legacy_continue_with_verification_ui`, also default to `false`, which means the new behaviour.
- CLI-only keys: `dev`, `watch-courier`, `sqa-opt-out`, `expose-metrics-port`, `config`. The schema lists them so they validate, but says they "can not be set using the config file".

### Keys that open-source Kratos ignores

The demo searches every schema description for "only effective in", "not available in the open source" and "valid license". It finds nine: `selfservice.methods.b2b`, three per-provider OIDC keys (`organization_id`, `fedcm_config_url`, `account_linking_mode`), `preview.default_read_consistency_level`, `feature_flags.cacheable_sessions` and its `_max_age`, the deprecated top-level `organizations`, and `enterprise`. Setting them on open-source Kratos is valid YAML and does nothing. The open-source routes are listed on the root [[IAM and Ory/_landing|landing page]].

> [!question] Verify against current documentation
> The descriptions are Ory's own, in the v26.2.0 schema. Ory moves features between editions over time, so check the schema of the version you run, not the website.

## What `--dev` switches off

`kratos serve --dev` prints "YOU ARE RUNNING Ory KRATOS IN DEV MODE. SECURITY IS DISABLED." It is not cosmetic. In v26.2.0 it:

- makes session and CSRF cookies non-`Secure` unless you set `cookies.secure` yourself (`SessionCookieSecure`, `CookieSecure`);
- allows bcrypt costs below 12 (`HasherBcrypt`);
- shows message bodies and subjects in the courier admin API, which otherwise returns `<redacted-unless-dev-mode>` (`courier/handler.go`);
- lets `DEV_DISABLE_API_FLOW_ENFORCEMENT=true` turn off the check that stops browsers from using API flows, which Kratos's own warning calls "very dangerous as it allows bypassing of anti-CSRF measures" (`DisableAPIFlowEnforcement`).

The demos in this module use `--dev` because they run over plain HTTP on loopback. [[14 - Running and Debugging Kratos]] runs without it.

## Telemetry is on by default

Unless you pass `--sqa-opt-out` or set `SQA_OPT_OUT=true`, Kratos sends anonymised usage reports to Ory, and logs "Software quality assurance features are enabled" at start (`New` in `oryx/metricsx/middleware.go`). Decide deliberately; every demo in this book opts out.

## Seeing it: validation, layering, hot reload and secrets

The demo in `demos/04-ory/01-11-config/` runs Kratos v26.2.0 against a SQLite file on `127.0.0.1:21100` (public) and `21101` (admin). It has five blocks:

1. `keys.py` walks the v26.2.0 schema and summarises it.
2. Four broken overlay files, each started with `kratos serve -c kratos.yml -c secrets.yml -c broken/<file>`.
3. The same configuration started with and without three environment variables.
4. A running Kratos whose watched file is edited twice: once to disable registration, once to change the public port.
5. A browser-style registration whose session cookie is replayed after restarts with different `secrets.cookie` lists.

`kratos.yml` (the base file; secrets live in `secrets.yml`):

```yaml
version: v26.2.0

dsn: sqlite://./kratos.db?_fk=true&mode=rwc

serve:
  public:
    base_url: http://127.0.0.1:21100/
    host: 127.0.0.1
    port: 21100
  admin:
    base_url: http://127.0.0.1:21101/
    host: 127.0.0.1
    port: 21101

identity:
  default_schema_id: person
  schemas:
    - id: person
      url: file://./identity.schema.json

selfservice:
  default_browser_return_url: http://127.0.0.1:21102/
  allowed_return_urls:
    - http://127.0.0.1:21102/
  flows:
    login:
      ui_url: http://127.0.0.1:21102/login
    registration:
      ui_url: http://127.0.0.1:21102/registration
      after:
        password:
          hooks:
            - hook: session
    error:
      ui_url: http://127.0.0.1:21102/error
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false

hashers:
  algorithm: bcrypt
  bcrypt:
    cost: 4

log:
  level: info
  format: json
```

`secrets.yml`, and the two rotation overlays:

```yaml
secrets:
  cookie:
    - cookie-secret-A-0123456789abcdef
  cipher:
    - cipher-secret-0123456789abcdefgh

ciphers:
  algorithm: xchacha20-poly1305
```

```yaml
# secrets-rotated.yml
secrets:
  cookie:
    - cookie-secret-B-fedcba9876543210
    - cookie-secret-A-0123456789abcdef
```

```yaml
# secrets-old-removed.yml
secrets:
  cookie:
    - cookie-secret-B-fedcba9876543210
```

The broken overlays are one or two lines each: a 30-character `secrets.cipher`, `cookies.same_site: lax`, `session.lifespam: 12h`, and `identity.default_schema_id: people`.

`run.sh` (the helper functions start Kratos, wait for `/health/ready`, register through a browser flow with curl and a cookie jar, and call `/sessions/whoami` with that jar):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
SCHEMA=${KRATOS_SRC:-../../src/kratos}/embedx/config.schema.json
PUB=http://127.0.0.1:21100
ADM=http://127.0.0.1:21101
export SQA_OPT_OUT=true
rm -f kratos.db tmp.*

start() {
  "$KRATOS" serve --dev "$@" > tmp.kratos.log 2>&1 &
  PID=$!
  for _ in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && return; sleep 0.25; done
  echo "kratos did not become ready"; tail -5 tmp.kratos.log
}
stop() { kill $PID 2>/dev/null; wait $PID 2>/dev/null; }

register() {
  local jar=$1 email=$2 flow id csrf
  flow=$(curl -s -c "$jar" -H 'Accept: application/json' $PUB/self-service/registration/browser)
  id=$(echo "$flow" | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
  csrf=$(echo "$flow" | python3 -c 'import sys,json; print([n["attributes"]["value"] for n in json.load(sys.stdin)["ui"]["nodes"] if n["attributes"].get("name")=="csrf_token"][0])')
  curl -s -b "$jar" -c "$jar" -o /dev/null -w 'registration: HTTP %{http_code}\n' \
    -H 'Accept: application/json' -H 'Content-Type: application/json' \
    -d "{\"method\":\"password\",\"csrf_token\":\"$csrf\",\"traits\":{\"email\":\"$email\"},\"password\":\"correct-horse-battery-staple\"}" \
    "$PUB/self-service/registration?flow=$id"
}
whoami() { curl -s -b "$1" -o /dev/null -w "whoami with the saved cookie: HTTP %{http_code}\n" $PUB/sessions/whoami; }

# Block 2: broken overlays
for f in broken/*.yml; do
  printf '%-32s ' "$f:"
  timeout 10 "$KRATOS" serve --dev -c kratos.yml -c secrets.yml -c "$f" 2>&1 | grep -m1 '^Error:' || echo "(no startup error)"
done

# Block 3: environment overrides
SELFSERVICE_METHODS_PASSWORD_ENABLED=false SELFSERVICE_METHODS_CODE_PASSWORDLESS_ENABLED=true \
SERVE_PUBLIC_BASE_URL=https://auth.example.com/ start -c kratos.yml -c secrets.yml

# Block 4: edit the watched file twice
cp kratos.yml tmp.live.yml
start -c tmp.live.yml -c secrets.yml
# ... insert "enabled: false" under flows.registration, then change port 21100 to 21109

# Block 5: one cookie, five configurations
start -c kratos.yml                                          # no secrets
start -c kratos.yml -c secrets.yml                           # [A]
start -c kratos.yml -c secrets.yml -c secrets-rotated.yml    # [B, A]
start -c kratos.yml -c secrets.yml -c secrets-old-removed.yml  # [B]
```

The listing is shortened to the commands that matter; the full script in the demo folder prints the headings and runs each step.

Output (Kratos built from the v26.2.0 tag with `go build -tags sqlite`, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output, including the configuration hashes, because the configuration is deterministic):

```text
== 1. What the v26.2.0 schema contains
required top-level keys: ['identity', 'dsn', 'selfservice']
top-level sections: 28  leaf keys: 302  with a default: 125
leaf keys per section: selfservice=146, courier=60, serve=27, hashers=10, session=10, feature_flags=9, log=4, identity=4, secrets=4, cookies=4, database=3, oauth2_provider=3, clients=3, dsn=1, preview=1, tracing=1, ciphers=1, security=1, version=1, dev=1, help=1, sqa-opt-out=1, watch-courier=1, expose-metrics-port=1, config=1, organizations=1, enterprise=1, revision=1
keys documented as Ory Network, license or not open source: 9
   selfservice.methods.b2b
   selfservice.methods.oidc.config.providers[].organization_id
   selfservice.methods.oidc.config.providers[].fedcm_config_url
   selfservice.methods.oidc.config.providers[].account_linking_mode
   preview.default_read_consistency_level
   feature_flags.cacheable_sessions
   feature_flags.cacheable_sessions_max_age
   organizations
   enterprise
CLI-flag-only keys: sqa-opt-out, watch-courier, expose-metrics-port, config

== 2. Kratos validates the merged configuration at startup
broken/cipher-too-short.yml:     Error: I[#/secrets/cipher/0] S[#/properties/secrets/properties/cipher/items/minLength] length must be >= 32, but got 30
broken/lowercase-enum.yml:       Error: I[#/cookies/same_site] S[#/properties/cookies/properties/same_site/enum] value must be one of "Strict", "Lax", "None"
broken/typo.yml:                 Error: I[#/session] S[#/properties/session/additionalProperties] additionalProperties "lifespam" not allowed
broken/unknown-schema-id.yml:    (no startup error)
Successfully applied 686 migrations
unknown-schema-id at runtime:    {"error":{"code":500,"status":"Internal Server Error","message":"unable to find identity schema with id: people"}}

== 3. Layering: later files and environment variables win
-- files only
login flow action: http://127.0.0.1:21100/self-service/login
login flow method groups: ['password']
-- dev mode, version and telemetry lines from the log
   YOU ARE RUNNING Ory KRATOS IN DEV MODE. SECURITY IS DISABLED. DON'T DO THIS IN PRODUCTION!
   Config version is 'v26.2.0' but kratos runs on version 'master'
-- with SELFSERVICE_METHODS_PASSWORD_ENABLED=false SELFSERVICE_METHODS_CODE_PASSWORDLESS_ENABLED=true SERVE_PUBLIC_BASE_URL=https://auth.example.com/
login flow action: https://auth.example.com/self-service/login
login flow method groups: ['code']

== 4. Hot reload: what applies live and what does not
config hash before:        6e1f746705209876
registration flow before:  HTTP 200
config hash after edit:    e73f7da90d7c162a
registration flow after:   {"error":{"id":"self_service_flow_disabled","code":400,"status":"Bad Request","reason":"Registration is not allowed because it was disabled.","message
config hash after port edit: 920206cb681ea557
listening on 21109?        HTTP 000
still serving on 21100?    HTTP 200
reload messages in the log:
  "msg":"A configuration for a non-existing hook was found and will be ignored."
  "msg":"A change to a configuration file was detected."
  "msg":"Configuration change processed successfully."
  "msg":"A change to a configuration file was detected."
  "msg":"Configuration change processed successfully."

== 5. Secrets: what happens to a session cookie across restarts and rotation
-- no secrets configured (cipher left at its default, noop)
registration: HTTP 200
whoami with the saved cookie: HTTP 200
after restart:
whoami with the saved cookie: HTTP 401
-- secrets.cookie = [A]
registration: HTTP 200
whoami with the saved cookie: HTTP 200
after restart:
whoami with the saved cookie: HTTP 200
-- rotated: secrets.cookie = [B, A]
whoami with the saved cookie: HTTP 200
-- old secret removed: secrets.cookie = [B]
whoami with the saved cookie: HTTP 401
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0` and the "Config version is 'v26.2.0' but kratos runs on version 'master'" warning no longer appears.

### Reading the output

**Block 1.** 302 leaf keys, of which 125 have a schema default. `selfservice` alone holds almost half. Nine keys are documented as not effective in open source. The full list is in `all-keys.txt`.

**Block 2: validation catches shape, not meaning.** The three schema errors name the exact place with two JSON pointers: `I[...]` points into your configuration, `S[...]` into the schema rule it broke. That is enough to fix any of them in seconds. The fourth file is valid against the schema, because `default_schema_id` is just a string, so Kratos started, and the mistake surfaced only when a user tried to register: a 500 with "unable to find identity schema with id: people". After every configuration change, start one flow of each kind before declaring success. (The `686 migrations` line is the SQLite migration count; PostgreSQL has a different count, see [[12 - Kratos Persistence and Database Model]].)

**Block 3: the environment beats the file.** The file enables password login. Two environment variables replaced it with passwordless codes, and a third moved every form action to `https://auth.example.com/`, all without editing a file. This is how Kubernetes deployments inject per-environment values, and also how a forgotten variable in a Deployment silently overrides the file you are staring at. The `version` warning appears because this binary was built without a version stamp.

**Block 4: hot reload.** Disabling registration in the watched file applied within two seconds: the configuration hash changed and the next registration flow was refused with `self_service_flow_disabled`. Most of `selfservice`, `session`, `courier` and `hashers` behave this way.

The port change is the trap. The source declares `serve`, `profiling` and `log` immutable (`configx.WithImmutables("serve", "profiling", "log")` in `driver/config/config.go`), meaning a reload that changes them should be rejected. In the run, Kratos instead logged "Configuration change processed successfully", the configuration hash changed (the effective configuration now says port 21109), and the listener stayed on 21100. The cause is in `reload` in `oryx/configx/provider.go`: it keeps only the configuration keys equal to an immutable name before comparing, but koanf's `Keys()` returns flattened leaf keys such as `serve.public.port`, never `serve`, so the comparison always sees two empty sets and the check never fires. The effective configuration and the running server now disagree, and `/health/config` reports the new hash as if everything were fine.

> [!warning] Trap: restart after every `serve` or `log` change
> Treat any change under `serve.*` (ports, hosts, `base_url`, TLS) and `log.*` as requiring a restart, whatever the log says. In Kubernetes this happens naturally when the ConfigMap checksum annotation changes and the pods roll.

**Block 5: secrets.**
- With no secrets, the cookie worked until the restart, then got 401: the new process generated a different random key and could not decrypt the cookie. The session row was still in the database; only the key was gone.
- With `secrets.cookie = [A]`, the cookie survived the restart.
- With `[B, A]`, the cookie created under A still worked. New cookies are now encrypted with B, and A is only tried for decryption.
- With `[B]`, the old cookie got 401.

So the rotation procedure is: deploy `[new, old]` everywhere, wait at least `session.lifespan` (24 hours by default) so every live cookie has been reissued or has expired, then deploy `[new]`. Remember that `secrets.cookie` also keys the HMAC of stored recovery and verification codes, so codes issued under the old key stop verifying once it is removed; flows last an hour by default, so that window is short. [[08 - Session Loss After Deployment and Other Production Surprises]] collects this and other ways a deployment can log everyone out.

## How it looks in Ory

Everything above is Kratos. Two things are worth knowing about the neighbours:

- **Hydra, Keto and Oathkeeper** use the same `configx` loader, so precedence, environment variable naming and the reload mechanics are the same, and the same immutable-key caveat applies to their `serve` sections. Their schemas differ ([[10 - Hydra Configuration, Database and Deployment]]).
- **Ory Network** configures a project through its console or the `ory` CLI instead of a file, and adds the Network-only keys listed above. The open-source file and the Network project configuration share most of their shape, which is what makes migration in either direction possible ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]).

## In the homelab

The capstone will run Kratos from a Helm chart managed by Flux ([[06 - Deploying Kratos and Hydra with Flux]]). Three points from this chapter shape that design:

- Keep `secrets.cookie`, `secrets.cipher`, the DSN and the SMTP (mail server) URL in one Kubernetes Secret created outside the chart, never in values committed to the repository. The chart's own fallback generates new random secrets on every render ([[14 - Running and Debugging Kratos]]).
- Every homelab tool lives under `sanskararora.in`, so `allowed_return_urls` should list each tool's exact URL with a trailing slash, not a wildcard.
- Set `ciphers.algorithm: xchacha20-poly1305` before the GitHub federation chapter ([[07 - Federating GitHub]]), so GitHub tokens are encrypted from the first login.

These are recommendations for the capstone; nothing in the homelab has been changed.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Kratos exits at start with `I[#/…] S[#/…]` | A schema violation; the first pointer is the bad key in your file |
| Everyone is logged out after every restart or deploy | `secrets.cookie` and `secrets.default` empty, so each process invents a key; or replicas have different secrets |
| Some requests are logged out, others not, behind a load balancer | Replicas started with different secret lists |
| Users logged out right after a secret rotation | The old secret was removed instead of kept second in the list |
| Registration returns 500 "unable to find identity schema" | `default_schema_id` names no schema; startup does not check it |
| A config change "processed successfully" but nothing changed | The key is under `serve` or `log`; restart |
| Values in the file are ignored | An environment variable (often set by Helm or a Deployment) overrides the key |
| Form actions or redirects point at a pod address or `127.0.0.1` | `serve.public.base_url` unset or wrong behind a proxy |
| Session cookie not set over plain HTTP outside `--dev` | `Secure` cookies; use HTTPS or, for local tests only, `--dev` |
| Social sign-in tokens readable in the database | `ciphers.algorithm` left at `noop` |
| Verification emails come from `no-reply@ory.kratos.sh` and land in spam | `courier.smtp.from_address` not set |

## Debugging

- **Read the pointer.** `I[#/session]` plus `additionalProperties "lifespam"` tells you the file, the object and the key. Look for typos in case-sensitive enums (`Lax`, not `lax`).
- **Find who set a value.** List the environment of the running process (`kubectl exec … env | grep -E '^(SERVE|SELFSERVICE|SECRETS|DSN|LOG)'`) before trusting the file.
- **Compare replicas.** `curl http://<pod>:4434/health/config` on each replica; the hashes should match. Setting `revision` to your Git commit makes the output readable.
- **Confirm a reload applied.** The hash changes on every accepted reload, but as block 4 shows, that does not mean the server applied a `serve` change. For those, check what the process is actually listening on.
- **Start one flow of each kind** after every change. Startup validation misses semantic errors.

## When to use which option

| Situation | Choice |
|---|---|
| Local experiments | One file, `dsn: memory`, `--dev`, JSON logs |
| Anything shared or persistent | No `--dev`; HTTPS; explicit `secrets.cookie` and `secrets.cipher`; `ciphers.algorithm: xchacha20-poly1305` |
| Kubernetes | Base config in a ConfigMap, DSN and secrets from a Secret as environment variables, `revision` set to the Git commit |
| Per-environment differences | Environment variables or a second `-c` overlay file, not a forked config |
| Changing `serve` or `log` | Restart (rolling) |
| Changing flows, methods, hooks | Hot reload is fine; verify with one flow of each kind |
| Rotating cookie secrets | `[new, old]`, wait one session lifespan, then `[new]` |

## Key takeaways

- Kratos merges schema defaults, `-c` files in order, flags and environment variables, then validates the result against `embedx/config.schema.json`. The environment wins.
- Only `dsn`, `identity` and `selfservice` are required, but production also needs `secrets.cookie`, `secrets.cipher` with a real `ciphers.algorithm`, a correct `serve.public.base_url` and an explicit `allowed_return_urls`.
- Empty secrets give every process a random key; restarts log everyone out, silently.
- In every secret list the first entry encrypts and all entries decrypt; rotate by prepending, waiting a session lifespan, then removing the old entry.
- `noop` is the default cipher; social sign-in tokens are stored readable until you change it.
- Hot reload applies most `selfservice` and `session` changes, but in v26.2.0 the protection for `serve` and `log` does not fire: the log says success and the listener does not change.
- Startup validation catches typos and wrong types, not references to things that do not exist.
- `--dev` disables secure cookies and other protections, and telemetry is on until you opt out.

## Common misconceptions

- **"If Kratos started, the configuration is correct."** It is valid against the schema. A wrong schema ID, an unreachable SMTP server or an unknown hook only shows up when a flow runs.
- **"Without secrets Kratos refuses to start."** It starts and generates a throwaway key.
- **"`secrets.cipher` encrypts the database."** It encrypts only the provider tokens stored with OIDC credentials, and only when `ciphers.algorithm` is not `noop`.
- **"'Configuration change processed successfully' means the change is live."** Not for `serve` and `log` keys in v26.2.0.
- **"The config file is the source of truth."** Environment variables override it.
- **"`--dev` only makes logs prettier."** It turns off `Secure` cookies and other protections.

## Self-check questions

1. List the four configuration sources in order of precedence, lowest first.
2. What does Kratos do when neither `secrets.cookie` nor `secrets.default` is set, and what symptom does that cause?
3. Describe the three steps of rotating `secrets.cookie` without logging anyone out, and say why the waiting step is as long as it is.
4. In block 4, why did the port change appear to succeed? What should you do instead?
5. Which keys does `secrets.cipher` protect, and under which condition?
6. Why did `broken/unknown-schema-id.yml` start without an error, and how would you catch that class of mistake?
7. Name three things `--dev` changes.

> [!success]- Answers
> 1. Schema defaults, then the `-c` files in the order given, then command-line flags, then environment variables.
> 2. `SecretsDefault` generates a random UUID at start and uses it as the key. Each restart or replica has a different key, so existing session cookies stop decrypting and users are logged out (block 5 got 401 after a restart).
> 3. Deploy `[new, old]` to every replica; wait at least `session.lifespan` (24 hours by default), so every valid cookie has been reissued under the new key or has expired; then deploy `[new]`. Removing the old key earlier rejects cookies that are still within their lifetime.
> 4. The immutable-key check in `configx` compares flattened keys against the top-level name `serve`, finds nothing to compare, and accepts the change; the effective configuration (and its hash) says 21109 while the listener still uses 21100. Restart Kratos after any `serve` or `log` change.
> 5. The ID, access and refresh tokens Kratos stores from OIDC providers, and only when `ciphers.algorithm` is `aes` or `xchacha20-poly1305`. With the default `noop` they are hex-encoded, not encrypted.
> 6. The schema only requires `default_schema_id` to be a string; Kratos does not check that it matches a configured schema at start. Catch it by starting one flow of each kind (registration in this case) after every configuration change, ideally in CI.
> 7. Cookies are not `Secure` by default; bcrypt costs below 12 are allowed; the courier admin API shows message bodies; and `DEV_DISABLE_API_FLOW_ENFORCEMENT` can disable the browser check on API flows.

## Exercises

1. Run the demo, then add `SECRETS_COOKIE='cookie-secret-B-fedcba9876543210,cookie-secret-A-0123456789abcdef'` as an environment variable instead of `secrets-rotated.yml`. Confirm that the old cookie still works and explain which source won.
2. Set `revision: lab-1` in `kratos.yml`, start Kratos, and compare `GET /health/config` before and after. Then change `revision` in the watched file and see whether the endpoint follows.
3. Change `log.level` to `debug` in the watched file while Kratos runs and check whether debug lines appear. Record what you find and whether it matches the immutable list.
4. Enable `selfservice.methods.oidc` with a fake provider and `ciphers.algorithm` unset. Find the noop warning in the log, and note when it appears.
5. Extend `keys.py` to print every key whose schema default differs from what you would want in production, and justify each.

## What changed in your mental model?

Before: a Kratos configuration file is a settings file; if Kratos starts, it is right, and editing it while Kratos runs applies the change. After: the file is one layer in a stack that the environment can override; validation checks shape, not meaning; secrets have rotation semantics and a dangerous silent default; and the reload log line is not proof that a change is live.

## Can you explain this to a teammate?

Your teammate asks why everyone was logged out after yesterday's deploy, even though "nothing changed in the config". Using block 5, explain in two minutes how an empty or changed `secrets.cookie` causes this, how to check whether the replicas share a key, and how a rotation should have been done.

## Red-team this design

> A team runs two Kratos replicas from one ConfigMap. Secrets are not set ("Kratos handles them"). `ciphers` is not set. The public port was changed last week by editing the ConfigMap; the logs said the change was processed. `allowed_return_urls` is `https://app.example.com`. Logs are at `debug` "to help support". Developers run `--dev` in staging because the staging certificate is self-signed, and staging uses a copy of production data.

What can go wrong?

> [!success]- Discussion
> - **No secrets:** each replica generates its own key, so a cookie issued by one replica is rejected by the other. Users are logged out randomly and on every restart.
> - **No cipher:** social sign-in tokens are stored hex-encoded; a database dump or backup exposes them.
> - **Port change by hot reload:** the effective configuration and the listener disagree until the next restart, which will then move the port, possibly unexpectedly, and break the Service or probes.
> - **`allowed_return_urls` without a trailing slash:** the path prefix admits `/dashboard-evil`-style targets (the host is compared exactly, so `app.example.com.evil.example` is refused); list exact URLs ending in `/`, and remember that dot segments still pass.
> - **Debug logs:** courier subjects with one-time codes are logged ([[14 - Running and Debugging Kratos]]), and so is much else that support staff should not read.
> - **`--dev` in staging with production data:** non-`Secure` cookies, weaker hashing for new passwords, visible courier bodies, all on real users' data. Use a proper certificate and no `--dev`, or synthetic data.

## Common interview and system-design question

*"How do you manage configuration and secrets for an identity service across environments?"* A strong answer separates non-secret configuration (in Git, as a ConfigMap) from secrets (in a secret store, injected as environment variables), uses overlays rather than forks per environment, validates in CI by starting the service and running one flow of each kind, records a revision so replicas can be compared, and explains key rotation with a decrypt-only previous key and a waiting period tied to the session lifetime. For Kratos specifically, strong candidates mention that empty secrets generate a throwaway key, that the default cipher is `noop`, and that some changes need a restart regardless of what the reload log says.

## What to build next

Read [[12 - Kratos Persistence and Database Model]] to see where the `dsn` points and what accumulates there. When you reach [[Lab 07 - Kratos End to End]], write its configuration from this chapter's tables rather than copying a quickstart, and run the five blocks of this demo against it.

**Next:** [[12 - Kratos Persistence and Database Model]]
