#iam-ory #ory-stack #kratos

# Identity schemas and traits

> [!abstract] What you will learn
> - How Kratos describes "what an identity looks like" with a JSON Schema you write, and what the `ory.sh/kratos` extension adds to it.
> - How a trait becomes a login identifier, a verifiable address or a recovery address, and how Kratos normalizes identifiers (case, whitespace, phone numbers).
> - The difference between traits (the user can edit them), `metadata_public` (the user can read but not change it) and `metadata_admin` (backend only), and what belongs in each.
> - What JSON Schema validation catches and what it does not, demonstrated against a real Kratos v26.2.0.
> - How to evolve a schema without breaking existing identities: schema IDs as versions, and moving identities between them.
> - The design mistakes that turn an identity schema into a privilege-escalation bug.

## The problem

Every product needs different facts about a person. A consumer app wants an email and a display name. A B2B tool wants a work email, a name and maybe an employee number. A bank wants a phone number in international format. Some of these facts are how the person logs in, some must be verified before they are trusted, some are where recovery codes go, and some must never be changed by the person at all.

A fixed `users` table answers these questions with columns and code scattered across the application. Kratos answers them in one place: a JSON Schema per kind of identity, annotated with what each field is for. That schema is also the gatekeeper for everything a user submits about themselves, which makes it security-relevant. A field in the wrong place is a privilege escalation waiting to happen.

## The mental model

An identity has three buckets of data, with different owners:

```mermaid
flowchart LR
    subgraph Identity["Kratos identity"]
        T["traits: validated by your JSON Schema"]
        MP["metadata_public: free-form JSON"]
        MA["metadata_admin: free-form JSON"]
    end
    U["Asha (settings flow)"] -->|"read and write"| T
    U -->|"read via whoami"| MP
    BE["Your backend (admin API)"] -->|"read and write"| T
    BE -->|"read and write"| MP
    BE -->|"read and write"| MA
```

Ory's documentation states the visibility rules ([Identity metadata and traits](https://www.ory.com/docs/kratos/manage-identities/managing-users-identities-metadata), read 2026-11-29): traits "can be updated by the identity owner"; metadata "can't be updated or modified by the identity owner. The only way to update the metadata is through the `/admin/identities` APIs"; `metadata_public` is "visible to anyone having access to the user's sessions, for example by calling `toSession()` or `/sessions/whoami`", while `metadata_admin` can "only be modified and read using the `/admin/identities` APIs". It adds a warning worth remembering: "Metadata is not validated using the identity's JSON schema."

| Bucket | Asha can read | Asha can change | Validated by the schema | Good for | Never put here |
|---|---|---|---|---|---|
| `traits` | Yes | Yes (settings flow) | Yes | Email, phone, username, name, locale | Roles, plan, flags that grant anything |
| `metadata_public` | Yes (in her session) | No | No | Plan name for the UI, onboarding state, a legacy user ID | Anything secret or sensitive (it is in every `whoami` response) |
| `metadata_admin` | No | No | No | CRM (customer relationship management) ID, internal notes, migration markers, coarse roles if you have no Keto | Large or fast-changing business data |

Everything else (orders, documents, preferences, fine-grained permissions) belongs in your application or Keto, keyed by the identity ID. Ory's best-practices page puts it bluntly: "Do not store business logic in your identities", and keep the number of fields "well below 15" ([Identity best practices](https://www.ory.com/docs/kratos/manage-identities/best-practices), read 2026-11-29).

## Anatomy of an identity schema

An identity schema is a JSON Schema document (Kratos validates it against draft-07 through its meta-schema, `embedx/identity_meta.schema.json`) whose root must have `properties.traits`, an object with at least one property. Inside `traits` you describe the fields with ordinary JSON Schema keywords (`type`, `format`, `maxLength`, `pattern`, `required`, `additionalProperties`) and annotate the ones Kratos should treat specially with the `ory.sh/kratos` extension.

The schema used in this chapter's demo, `customer.schema.json`:

```json
{
  "$id": "https://auth.example.com/schemas/customer.v1.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Customer",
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
            "credentials": { "password": { "identifier": true } },
            "verification": { "via": "email" },
            "recovery": { "via": "email" }
          }
        },
        "name": {
          "type": "object",
          "properties": {
            "first": { "type": "string", "title": "First name", "maxLength": 100 },
            "last": { "type": "string", "title": "Last name", "maxLength": 100 }
          },
          "additionalProperties": false
        }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

### The `ory.sh/kratos` extension

The full set of keys Kratos v26.2.0 accepts is defined in `embedx/identity_extension.schema.json`:

| Key | Effect |
|---|---|
| `credentials.password.identifier: true` | The value is a login identifier for the password method |
| `credentials.code.identifier: true` with `via: email` or `sms` | The value can receive one-time login or registration codes |
| `credentials.webauthn.identifier: true` | The value identifies the user for WebAuthn (security key) login |
| `credentials.passkey.display_name: true` | The value is shown as the account name in passkey prompts |
| `credentials.totp.account_name: true` | The value is the account name in authenticator apps |
| `verification.via: email` or `sms` | Kratos creates a verifiable address for the value and can send verification messages to it |
| `recovery.via: email` or `sms` | Kratos creates a recovery address for the value |
| `organizations.matcher: email_domain` | Used by Kratos organizations, which are not in the open-source build ([[01 - The Ory Ecosystem Map]]) |

The meta-schema adds one rule: if a trait that has `verification` declares a `format`, it must be `email`, `tel`, `date`, `time`, `date-time` or `no-validate` (`embedx/identity_meta.schema.json`; the rule restricts the value but does not make `format` required).

UI hints come from the schema too. Kratos turns each trait into a UI node: `title` becomes the label, `format: email` becomes an `email` input with `autocomplete="email"`, `required` becomes a required input. You saw this in the registration flow of [[01 - What Kratos Is]], and [[03 - Self-Service Flows Explained]] explains the nodes.

### Identifiers and normalization

Kratos does not compare identifiers as typed. In v26.2.0:

- Values marked as **password identifiers** are lower-cased with `strings.ToLower` before they are stored in `identity_credential_identifiers` (`setIdentifier` in `identity/extension_credentials.go`). That applies to usernames too: `Asha` and `asha` are the same identifier.
- At login, the submitted identifier goes through the same normalization before the lookup ("Force case-insensitivity and trimming for identifiers", `FindByCredentialsIdentifier` in `persistence/sql/identity/persister_identity.go`).
- For **code** identifiers (`credentials.code`), **email** values are trimmed and lower-cased if they contain `@`; **phone** values for the `sms` channel are parsed and stored in E.164 international format (`+919876543210`), and an invalid number is rejected; other values are trimmed (`NormalizeIdentifier` in `x/normalize.go`).
- **Verifiable and recovery addresses** for email are trimmed and lower-cased (`identity/extension_verification.go`, `identity/extension_recovery.go`).

The trait itself is stored exactly as the user typed it. The demo shows the consequence: `traits.email` keeps `Asha@Example.com` while the identifier and the addresses are `asha@example.com`.

> [!warning] Trap: lower-casing the local part of an email address
> Strictly, the part before `@` may be case-sensitive. [RFC 5321 §2.4](https://www.rfc-editor.org/rfc/rfc5321#section-2.4) says "The local-part of a mailbox MUST BE treated as case sensitive", and also that exploiting this "impedes interoperability and is discouraged". In practice almost every mail provider ignores case, and Kratos's choice prevents `Asha@` and `asha@` from becoming two accounts. Know that the choice exists, and do not normalize differently in your own code: look users up by Kratos identity ID, not by email.

### Verifiable and recovery addresses

When a trait has `verification.via`, Kratos creates an entry in `verifiable_addresses` with `verified: false` and `status: pending` (the statuses are `pending`, `sent` and `completed`, `identity/identity_verification.go`). The verification flow flips it ([[06 - Recovery and Verification]]). When a trait has `recovery.via`, Kratos creates a `recovery_addresses` entry, which is where recovery codes or links go. One trait can be all three: identifier, verifiable address and recovery address, as `email` is in the demo.

### Schema IDs, URLs and selection

The configuration lists schemas by ID and URL (`identity.schemas`); the URL can be `file://`, `https://` or `base64://` (the schema's description of `url`). `identity.default_schema_id` picks the schema for self-service registration (its schema default is the ID `default`). Each identity records its `schema_id` permanently, and its `schema_url` points at Kratos's public `/schemas/<base64 of the ID>` endpoint, which is why an identity with schema ID `person` has a `schema_url` ending in `/schemas/cGVyc29u` (base64 of `person`). A schema marked `selfservice_selectable: true` can be chosen in a self-service flow with the `identity_schema` query parameter (configuration schema, `identity.schemas[].selfservice_selectable`, default `false`).

## Seeing it: what the schema allows, and who can change what

The demo runs Kratos v26.2.0 with two schemas: `customer-v1` (above) and `customer-v2`, identical except that `name` and `name.first` are required. It exercises validation, normalization, metadata visibility, the settings flow and a schema migration.

`kratos.yml`:

```yaml
dsn: memory
serve:
  public: { base_url: "http://127.0.0.1:20930/", host: 127.0.0.1, port: 20930 }
  admin: { host: 127.0.0.1, port: 20931 }
identity:
  default_schema_id: customer-v1
  schemas:
    - { id: customer-v1, url: "file://./customer.schema.json" }
    - { id: customer-v2, url: "file://./customer-v2.schema.json" }
selfservice:
  default_browser_return_url: http://127.0.0.1:20932/
  methods:
    password: { enabled: true, config: { haveibeenpwned_enabled: false } }
    profile: { enabled: true }
  flows:
    settings: { privileged_session_max_age: 15m }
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
PUB=http://127.0.0.1:20930 ADM=http://127.0.0.1:20931
$KRATOS serve -c kratos.yml --dev > kratos.log 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null' EXIT
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
errs='d["error"]["reason"] if "error" in d else "; ".join("%s: %s" % (n["attributes"]["name"], m["text"]) for n in d["ui"]["nodes"] for m in n["messages"]) or "; ".join(m["text"] for m in d["ui"]["messages"])'

echo "== 1. Schemas Kratos serves"
curl -s $PUB/schemas | j '"\n".join("%s -> %s" % (s["id"], s["schema"]["$id"]) for s in d)'

echo
echo "== 2. Admin API: create an identity whose traits break the schema"
curl -s -X POST $ADM/admin/identities -H 'Content-Type: application/json' \
  -d '{"schema_id":"customer-v1","traits":{"email":"not-an-email","role":"admin"}}' \
  | j '"HTTP %s: %s" % (d["error"]["code"], d["error"]["reason"])'

echo
echo "== 3. Admin API: create Asha with metadata"
curl -s -X POST $ADM/admin/identities -H 'Content-Type: application/json' -d '{
  "schema_id":"customer-v1",
  "traits":{"email":"Asha@Example.com","name":{"first":"Asha"}},
  "metadata_public":{"plan":"pro"},
  "metadata_admin":{"crm_id":"C-1042"},
  "credentials":{"password":{"config":{"password":"correct-horse-battery-9"}}}}' > asha.json
j '"traits.email          = %s" % d["traits"]["email"]' < asha.json
j '"password identifiers  = %s" % d["credentials"]["password"]["identifiers"]' < asha.json
j '"verifiable_addresses  = %s" % [(a["value"], a["via"], a["status"], a["verified"]) for a in d["verifiable_addresses"]]' < asha.json
j '"recovery_addresses    = %s" % [(a["value"], a["via"]) for a in d["recovery_addresses"]]' < asha.json
j '"metadata_public       = %s, metadata_admin = %s" % (d["metadata_public"], d["metadata_admin"])' < asha.json
ASHA_ID=$(j 'd["id"]' < asha.json); rm -f asha.json

echo
echo "== 4. Asha logs in typing her email in a different case"
FLOW=$(curl -s $PUB/self-service/login/api | j 'd["id"]')
TOKEN=$(curl -s -H 'Content-Type: application/json' -d '{"method":"password","identifier":"  asha@EXAMPLE.com ","password":"correct-horse-battery-9"}' \
  "$PUB/self-service/login?flow=$FLOW" | j 'd["session_token"]')
echo "logged in: ${TOKEN:0:10}..."

echo
echo "== 5. What Asha's own session shows her (GET /sessions/whoami)"
curl -s -H "X-Session-Token: $TOKEN" $PUB/sessions/whoami \
  | j '"identity keys: " + ", ".join(sorted(d["identity"])) + "\nmetadata_public = %s" % d["identity"]["metadata_public"]'

echo
echo "== 6. Asha edits her profile through a settings flow"
settings() {
  local flow; flow=$(curl -s -H "X-Session-Token: $TOKEN" $PUB/self-service/settings/api | j 'd["id"]')
  curl -s -H "X-Session-Token: $TOKEN" -H 'Content-Type: application/json' -d "$1" "$PUB/self-service/settings?flow=$flow"
}
echo "a) change last name:"
settings '{"method":"profile","traits":{"email":"Asha@Example.com","name":{"first":"Asha","last":"Rao"}}}' \
  | j '"   state=%s, traits=%s" % (d["state"], d["identity"]["traits"])'
echo "b) try to give herself a role trait:"
settings '{"method":"profile","traits":{"email":"Asha@Example.com","role":"admin"}}' | j "'   ' + ($errs)"
echo "c) try to set metadata_public in the same request:"
settings '{"method":"profile","traits":{"email":"Asha@Example.com","name":{"first":"Asha","last":"Rao"}},"metadata_public":{"plan":"enterprise"}}' \
  | j '"   state=%s, metadata_public=%s" % (d["state"], d["identity"]["metadata_public"])'
curl -s "$ADM/admin/identities/$ASHA_ID" | j '"   admin view afterwards: metadata_public=%s" % d["metadata_public"]'

echo
echo "== 7. Schema evolution: move Ravi from customer-v1 to customer-v2 (first name now required)"
RAVI_ID=$(curl -s -X POST $ADM/admin/identities -H 'Content-Type: application/json' \
  -d '{"schema_id":"customer-v1","traits":{"email":"ravi@example.com"}}' | j 'd["id"]')
echo "a) only change schema_id:"
curl -s -X PATCH "$ADM/admin/identities/$RAVI_ID" -H 'Content-Type: application/json' \
  -d '[{"op":"replace","path":"/schema_id","value":"customer-v2"}]' | j '"   HTTP %s: %s" % (d["error"]["code"], d["error"]["reason"]) if "error" in d else "   ok"'
echo "b) change schema_id and add the missing trait in one patch:"
curl -s -X PATCH "$ADM/admin/identities/$RAVI_ID" -H 'Content-Type: application/json' \
  -d '[{"op":"replace","path":"/schema_id","value":"customer-v2"},{"op":"add","path":"/traits/name","value":{"first":"Ravi"}}]' \
  | j '"   schema_id=%s traits=%s" % (d["schema_id"], d["traits"])'
```

Output (Kratos built from the v26.2.0 tag, captured 2026-11-29; two consecutive runs were identical apart from the random identity IDs and session token):

```text
== 1. Schemas Kratos serves
customer-v1 -> https://auth.example.com/schemas/customer.v1.json
customer-v2 -> https://auth.example.com/schemas/customer.v2.json

== 2. Admin API: create an identity whose traits break the schema
HTTP 400: I[#/traits] S[#/properties/traits] validation failed
  I[#/traits/email] S[#/properties/traits/properties/email] validation failed
    I[#/traits/email] S[#/properties/traits/properties/email/format] "not-an-email" is not valid "email"
    I[#/traits/email] S[#/properties/traits/properties/email/format] "not-an-email" is not valid "email"
  I[#/traits] S[#/properties/traits/additionalProperties] additionalProperties "role" not allowed

== 3. Admin API: create Asha with metadata
traits.email          = Asha@Example.com
password identifiers  = ['asha@example.com']
verifiable_addresses  = [('asha@example.com', 'email', 'pending', False)]
recovery_addresses    = [('asha@example.com', 'email')]
metadata_public       = {'plan': 'pro'}, metadata_admin = {'crm_id': 'C-1042'}

== 4. Asha logs in typing her email in a different case
logged in: ory_st_ajA...

== 5. What Asha's own session shows her (GET /sessions/whoami)
identity keys: created_at, id, metadata_public, organization_id, recovery_addresses, schema_id, schema_url, state, state_changed_at, traits, updated_at, verifiable_addresses
metadata_public = {'plan': 'pro'}

== 6. Asha edits her profile through a settings flow
a) change last name:
   state=success, traits={'email': 'Asha@Example.com', 'name': {'first': 'Asha', 'last': 'Rao'}}
b) try to give herself a role trait:
   traits: additionalProperties "role" not allowed
c) try to set metadata_public in the same request:
   state=success, metadata_public={'plan': 'pro'}
   admin view afterwards: metadata_public={'plan': 'pro'}

== 7. Schema evolution: move Ravi from customer-v1 to customer-v2 (first name now required)
a) only change schema_id:
   HTTP 400: I[#/traits] S[#/properties/traits/required] missing properties: "name"
b) change schema_id and add the missing trait in one patch:
   schema_id=customer-v2 traits={'email': 'ravi@example.com', 'name': {'first': 'Ravi'}}
```

### Reading the output

**Block 1: schemas are public.** `GET /schemas` on the public API lists every configured schema with its full content. Do not put anything in a schema that you would not publish: no internal comments, no hints about fraud rules.

**Block 2: the schema rejects bad traits on every write, including admin writes.** The admin API refused an identity with a malformed email and an undeclared `role` trait, and said exactly why in JSON Schema terms (`I[...]` is the instance location, `S[...]` the schema location). `additionalProperties: false` is what blocked `role`. Without it, Kratos would have stored any extra field anyone sent.

**Block 3: identifiers and addresses are normalized; the trait is not.** Asha's `traits.email` is `Asha@Example.com` as entered, but her password identifier, verifiable address and recovery address are all `asha@example.com`. The verifiable address starts `pending` and `verified: False`. Metadata was accepted as given.

**Block 4: login is case- and whitespace-insensitive.** `  asha@EXAMPLE.com ` with spaces logged in, because the submitted identifier was normalized the same way.

**Block 5: `metadata_admin` never reaches the user.** Asha's own `whoami` includes `metadata_public` but has no `metadata_admin` key at all. Note what else it includes: traits, both address lists, the schema ID. Everything in an identity except `metadata_admin` and credentials is visible to the user and to any code holding her session.

**Block 6: the settings flow is the user's write path, and the schema is its only guard.**
- Changing her last name succeeded: traits are hers to edit.
- Adding a `role` trait failed only because the schema has `additionalProperties: false`. If the schema had declared `role` as a trait, Asha could have set it to `admin`.
- Sending `metadata_public` in the settings request was silently ignored (`state=success`, metadata unchanged, confirmed through the admin API). There is no self-service path to metadata.

**Block 7: identities do not follow schema changes.** Moving Ravi to `customer-v2` by changing only `schema_id` failed, because his traits do not satisfy the new schema (`missing properties: "name"`). Changing the schema ID and adding the missing trait in one JSON Patch succeeded. That is the migration pattern: add the new schema under a new ID, make it the default for new registrations, then move existing identities one by one through the admin API with whatever data the new schema needs.

> [!danger] Never edit a schema file in place in production
> Self-hosted Kratos does not stop you from changing the file behind an existing schema ID. Existing identities keep that ID, so their stored traits are suddenly judged by new rules. Nothing happens until the next write: then Asha's harmless settings change, or your backend's admin update, fails with a validation error she cannot fix. Ory's best-practices page recommends exactly the versioning shown here: add `user_v1` next to `user_v0`, switch `default_schema_id`, and migrate identities through the REST API when you are ready.

## How it looks in Ory

Where schemas show up in Kratos v26.2.0:

| Place | What happens |
|---|---|
| `identity.schemas`, `identity.default_schema_id` (configuration) | Which schemas exist and which one self-service registration uses |
| `GET /schemas`, `GET /schemas/{id}` (public API) | The schemas, for UIs that render forms themselves |
| Every identity write (`identity/validator.go`) | Traits validated against the identity's schema, and the extension run to derive identifiers and addresses |
| `POST /admin/identities`, `PATCH /admin/identities/{id}` (JSON Patch), `PUT /admin/identities/{id}` | Create and update identities, traits and metadata; `external_id` links an identity to an ID in another system and can be looked up with `GET /admin/identities/by/external/{externalID}` (`identity/handler.go`) |
| The settings flow, `profile` method | The user's only path to change traits ([[03 - Self-Service Flows Explained]]) |
| Jsonnet claim mappers in social sign-in | Map an external provider's claims onto your traits ([[07 - Social Sign-In and Account Linking]]) |

> [!info] Standard versus implementation
> JSON Schema is a standard (here draft-07). The `ory.sh/kratos` extension, the traits and metadata split, and the identifier normalization rules are Kratos's own. A JSON Schema validator elsewhere will accept the `ory.sh/kratos` keyword but ignore it.

## In the homelab

The capstone's schema is a design decision for you, prepared in [[03 - Capstone Identity Schema and Data Model]]. This chapter's rules apply directly: GitHub sign-in will fill traits through a claim mapper, so any trait the mapper sets is also editable by the user afterwards; homelab roles such as "may open Grafana as editor" belong in Keto or `metadata_admin`, not in traits.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Users gave themselves admin rights | A role or flag is declared as a trait, so the settings flow accepts changes to it |
| Arbitrary junk appears in traits | The `traits` object lacks `additionalProperties: false` |
| Users cannot log in with the email they registered | The email trait is not marked `credentials.password.identifier` (or `code.identifier`), so it is not an identifier |
| No verification email is ever possible | The trait has no `verification.via`, so no verifiable address exists |
| A harmless profile update fails with a validation error | The schema behind the identity's `schema_id` was edited in place and the stored traits no longer match |
| Two accounts for one person with a phone number | Phone identifiers configured without `via: sms`, so they are not normalized to E.164 |
| Sensitive data leaked to the browser | It was stored in `metadata_public`, which is in every `whoami` response |
| Kratos refuses to start after a schema change | The schema fails the meta-schema, for example a `verification` trait whose `format` is not one of the permitted values |

## Debugging

- **Validate the schema before deploying.** Create a test identity with the admin API against a disposable Kratos (as the demo does) and read the `I[...] S[...]` errors.
- **Read the identity as the user sees it** (`whoami` with her session) and as the admin sees it (`GET /admin/identities/{id}`), and compare.
- **Check identifiers, not traits,** when login fails: `GET /admin/identities/{id}` shows `credentials.<method>.identifiers`.
- **List identities by schema** before a migration: the admin list endpoint returns `schema_id` for each identity, so you can count how many still use an old version.

## When to use which bucket

| Data | Where |
|---|---|
| Login email, phone or username | Trait, marked as identifier (and `verification`, `recovery` where appropriate) |
| Display name, locale, avatar URL | Trait |
| Subscription plan shown in the UI | `metadata_public` (set by your billing backend) |
| CRM ID, support notes, import source | `metadata_admin` |
| Roles and permissions | Keto or your application; `metadata_admin` only for a few coarse roles in a small system |
| Orders, documents, preferences | Your application database, keyed by identity ID |
| Anything secret (API keys, tokens) | Not in Kratos identities; a secrets store or a credential system |

## Key takeaways

- An identity schema is a JSON Schema for `traits`, annotated with `ory.sh/kratos` to mark identifiers, verifiable addresses and recovery addresses.
- Traits are user-editable through the settings flow and validated by the schema; metadata is admin-only to write, not validated, and `metadata_public` is visible in every session.
- `additionalProperties: false` on `traits` is what stops users adding their own fields. Never declare a trait that grants anything.
- Kratos lower-cases password identifiers and normalizes emails and phone numbers; the trait keeps the user's spelling.
- Identities keep their `schema_id` forever. Version schemas by ID, never edit one in place, and migrate identities through the admin API.

## Common misconceptions

- **"Traits are like columns only my backend writes."** The user writes them through the settings flow, subject only to the schema.
- **"`metadata_public` is safe for anything the user may see."** It is in every `whoami` response, so every piece of code that holds the session sees it too.
- **"Metadata is validated by the identity schema."** It is not. Validate it in your backend.
- **"Changing the schema file updates all identities."** Existing identities are only re-validated on their next write, and then they fail.
- **"Kratos treats `Asha@Example.com` and `asha@example.com` as different users."** For identifiers and addresses it does not; it normalizes them.

## Self-check questions

1. Where would you store: a user's preferred language, a Stripe customer ID, a `beta_tester` flag shown in the UI, and an `is_admin` flag?
2. In the demo, what stopped Asha from adding a `role` trait, and what would have happened without it?
3. What did Kratos do with `metadata_public` in Asha's settings request, and why is that the right behaviour?
4. Why did moving Ravi to `customer-v2` fail the first time, and what is the general migration pattern?
5. Asha registered as `Asha@Example.com`. What is stored in her trait, her password identifier and her verifiable address?
6. Which `format` values may a trait with `verification` have, and where is that rule defined?

> [!success]- Answers
> 1. Preferred language: trait. Stripe customer ID: `metadata_admin`. `beta_tester` shown in the UI: `metadata_public`, set by the backend. `is_admin`: Keto or the application database (at most `metadata_admin` in a small system), never a trait.
> 2. `additionalProperties: false` on the `traits` object. Without it, Kratos would have stored `role: admin` as a trait, and any code that trusted it would have granted admin rights.
> 3. It ignored it: the settings flow succeeded but `metadata_public` stayed `{"plan": "pro"}`. Metadata can only be written through the admin API, which is what makes it safe for data the user must not control.
> 4. His traits had no `name`, which `customer-v2` requires, so validation against the new schema failed. Add the new schema under a new ID, make it the default for new identities, then move existing identities through the admin API, supplying any data the new schema requires in the same update.
> 5. Trait: `Asha@Example.com`. Password identifier: `asha@example.com`. Verifiable address: `asha@example.com`.
> 6. `email`, `tel`, `date`, `time`, `date-time` or `no-validate`, defined in Kratos's identity meta-schema `embedx/identity_meta.schema.json`.

## Exercises

1. Add a `phone` trait with `credentials.code.identifier` and `via: sms` to the demo schema. Create identities with `+91 98765 43210` and `+919876543210` and compare the stored identifiers. Then try an invalid number.
2. Remove `additionalProperties: false` from the demo schema, rerun block 6b, and inspect Asha's traits through the admin API.
3. Write a small Python script that lists all identities through the admin API (follow pagination), counts them by `schema_id`, and prints which ones would fail `customer-v2` validation.
4. Design the identity schema for a product you work on. For each field, say which bucket it belongs in and why.

## What changed in your mental model?

Before: the user record was a table my code wrote. After: it is three buckets with different owners. Traits belong to the user and are guarded only by the JSON Schema; metadata belongs to the backend; business data and permissions belong outside Kratos. The schema is a security boundary, its versions are permanent, and identifiers are normalized by Kratos rather than compared as typed.

## Can you explain this to a teammate?

A teammate wants to add `team_id` and `is_owner` traits so the frontend can show team settings. In two minutes, explain why that is unsafe, where each value should live instead, and how to roll out the change without breaking existing identities. Hit: traits are user-editable, `additionalProperties`, `metadata_admin` or Keto for authorization data, schema versioning by ID.

## Red-team this design

> A marketplace's Kratos schema has traits `email` (identifier), `display_name`, `seller_verified` (boolean, set by the KYC (know-your-customer) team through the admin API), `payout_iban` and `referrer_id`. `traits` has no `additionalProperties` setting. `metadata_public` holds the user's internal risk score "so the frontend can show warnings". The team fixes typos in the schema by editing `identity.schema.json` in the running deployment.

What can go wrong?

> [!success]- Discussion
> - **`seller_verified` as a trait:** sellers can set it themselves through the settings flow and skip KYC. Move it to `metadata_admin`.
> - **`payout_iban` as a trait:** a session hijacker can redirect payouts with a settings change, and only the privileged-session window stands in the way. Keep payout details in the payments system with its own re-authentication and notifications.
> - **No `additionalProperties: false`:** users can add arbitrary traits, which other code may later trust.
> - **Risk score in `metadata_public`:** every session can read it; fraudsters learn exactly how they are scored. Use `metadata_admin` or the risk system itself.
> - **Editing the schema in place:** existing identities fail validation on their next write. Version the schema by ID.
> - **`referrer_id` as a trait:** users can rewrite who referred them, which matters if referrals pay out.

## Common interview and system-design question

*"How would you model user profiles in a system with an external identity provider?"* A strong answer separates identity data (identifiers, verified contact points, name) held by the identity system from application data held by the application keyed by a stable, immutable subject ID; distinguishes user-editable from admin-controlled attributes; never derives authorization from user-editable attributes; explains schema validation and versioning; covers normalization of identifiers (case, whitespace, E.164) to avoid duplicate accounts; and addresses privacy, such as which attributes appear in sessions and tokens.

## What to build next

Run `demos/04-ory/01-02-identity-schemas/` and change the schema until block 2 accepts what you want and nothing more. Then read [[03 - Self-Service Flows Explained]] to see how the schema turns into forms.

**Next:** [[03 - Self-Service Flows Explained]]
