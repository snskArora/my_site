#iam-ory #protocols #kratos

# Joiner, mover, leaver

> [!abstract] What you will learn
> - The three lifecycle events every identity system must handle (joiner, mover, leaver), plus the ones teams forget: rehire, leave of absence, contractor expiry and role-only changes.
> - Who is the source of truth for each event, and why the identity system should almost never be it.
> - What each event must change: accounts, attributes, group memberships, entitlements, sessions and credentials.
> - Why a mover is the most dangerous event (privilege creep) and a leaver the most urgent one (live sessions).
> - How joiner, mover and leaver map onto Ory Kratos's admin API: `external_id`, traits versus `metadata_admin`, `state`, session revocation and deletion, run against Kratos v26.2.0.
> - The difference between suspending an identity and revoking its access, shown by reviving a "disabled" user's old session.

## The problem

People join an organisation, change jobs inside it, and leave. Each of those events changes what they should be able to reach. In a company of fifty with three internal tools, an administrator handles it by hand: create the Grafana account on Monday, remove it when someone leaves. At five hundred people and forty applications, the hand process fails in predictable ways. New hires wait days for access. People who changed teams keep the access of every team they were ever in. People who left keep working accounts, and sometimes keep working sessions, for months.

The leaver case is the one that turns into incidents. A former employee whose VPN account was disabled but whose SaaS account was not, or whose account was disabled but whose session and API tokens were not, still has access. Nothing in the protocol stack notices, because every token they hold is still valid. The fix is not a better login page. It is a lifecycle process that knows, for every system, how to create, change and remove access, and that runs from an authoritative source instead of from memory.

This chapter defines that process. The rest of the sub-module gives you the tools: SCIM to move lifecycle events between systems ([[02 - SCIM Resources, Schemas and Endpoints]], [[03 - SCIM Operations, Filtering and Pagination]]), the ways to deliver them ([[04 - Provisioning Strategies]]), how to match records that describe the same person ([[05 - Identity Resolution]]), a complete leaver checklist ([[06 - Offboarding Done Completely]]) and the audit trail that proves it happened ([[07 - Audit Trails and Identity Events]]).

## The vocabulary

**Joiner.** A person gains a relationship with the organisation: new employee, new contractor, new customer user in a B2B tenant. The system must create an identity, give it the attributes and group memberships that drive its first access, and deliver credentials or a way to enrol them.

**Mover.** The relationship changes: new department, new manager, new role, promotion, temporary assignment. The system must add the new access and remove the old. Most organisations do the first half well and forget the second.

**Leaver.** The relationship ends. The system must stop new logins, kill existing sessions and tokens, remove or disable accounts downstream, transfer ownership of resources the person owned, and keep the records that audit and law require.

RFC 7642, the SCIM requirements document, names the same three events as "triggers": a create trigger is "a service on-boarding activity in which a business action such as a new hire or new service subscription is initiated", an update trigger is "a service change activity as a result of an identity moving or changing its service level", and a delete trigger is "a specific and deliberate action to remove an identity from a given SCIM service point" ([RFC 7642 §2.2.1](https://www.rfc-editor.org/rfc/rfc7642#section-2.2.1)). The same section admits the gap this chapter keeps returning to: "it is unclear if the SCIM protocol needs to identify a separate protocol exchange for service suspension actions."

### The events teams forget

| Event | Why it is not just one of the three | What usually goes wrong |
|---|---|---|
| Rehire | A leaver who returns. The old identity may be deleted, disabled, or still active | A new identity is created and the old one stays as a duplicate, or the old one is re-enabled with stale access ([[05 - Identity Resolution]]) |
| Leave of absence | Access should pause, not end | The account is deleted, then recreated on return with a new ID, breaking ownership and audit history |
| Contractor end date | The end is known in advance | Nobody acts on it; the account outlives the contract by months |
| Role-only change | No HR event fires (a project role, an on-call rotation) | Access is granted by hand and never revoked, because no mover event exists to remove it |
| Name or email change | Identifiers change, the person does not | Systems that key on email create a second account ([[05 - Identity Resolution]]) |
| Emergency termination | Must happen in minutes, often before HR records it | The normal leaver pipeline waits for the next nightly sync |

## Who is the source of truth

Every lifecycle design starts with one question: which system *knows* that Asha joined, moved or left? The answer is almost never the identity provider.

```mermaid
flowchart LR
    HR["HR system: hires, transfers, terminations"] -->|"joiner, mover, leaver events"| IGA["Lifecycle engine: rules that turn HR facts into access"]
    CRM["Contract or vendor system: contractor dates"] --> IGA
    IGA -->|"create, update, disable"| IDP["Identity provider: Kratos, Entra ID, Okta"]
    IDP -->|"SCIM or API"| APPS["Applications and SaaS"]
    IDP -->|"SSO login"| APPS
    ADMIN["Ravi: manual grants with an expiry"] --> IGA
```

- **HR is authoritative for employment.** Start date, department, manager, termination date. The identity provider copies these facts; it does not invent them.
- **The lifecycle engine turns facts into access.** "Department is Treasury" becomes "member of `treasury-analysts`". In large companies this is an identity governance product; in a homelab or a small company it is a script. The rules are the valuable part, so keep them in version control.
- **The identity provider is authoritative for credentials and sessions.** Passwords, passkeys, MFA enrolments and live sessions live there and nowhere else.
- **Applications are authoritative for their own data**, including what a user owns (dashboards, files, API keys), which matters at leaver time.

For a B2B SaaS product the picture repeats one level down: your customer's directory (their Entra ID or Okta) is the source of truth for their employees, and it pushes lifecycle events to you, usually over SCIM ([[02 - Polis Directory Sync]]).

> [!warning] Trap: the identity provider as the source of truth
> If accounts are created by hand in the identity provider, nothing ever tells it that someone left. The leaver process then depends on a ticket reaching an administrator. Make HR (or the customer's directory) the trigger, and treat manual accounts as exceptions with an owner and an expiry date.

## What each event must change

| Object | Joiner | Mover | Leaver |
|---|---|---|---|
| Identity record | Create, with a stable external ID from the source | Update attributes | Disable at once; delete after the retention period |
| Attributes (department, manager, title) | Set | Update | Keep for audit until deletion |
| Group memberships and roles | Add birthright groups | **Add new and remove old** | Remove all |
| Downstream accounts (SaaS, internal tools) | Provision (SCIM, API, or just in time at first login) | Update | Deprovision or disable |
| Credentials (password, passkeys, TOTP) | Enrol, or send an enrolment link | Usually unchanged | Remove, so a re-enabled account cannot be used with old factors |
| Sessions and tokens | None yet | Re-issue if claims carry roles | **Revoke everything** ([[06 - Offboarding Done Completely]]) |
| Owned resources | None | Maybe transfer | Transfer ownership, rotate shared secrets they knew |
| Audit trail | Record who created what | Record what changed and why | Record every step and its result ([[07 - Audit Trails and Identity Events]]) |

Two rows deserve emphasis.

**Movers accumulate privileges.** Adding access is driven by a request ("I need the Treasury dashboards"); removing it is driven by nobody. The fix is to compute group membership from current attributes (birthright rules) wherever possible, so that changing the department removes the old groups automatically, and to put an expiry on every manually granted role. Authorization models that derive access from attributes or relationships make this easier than long lists of hand-assigned roles ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]).

**Leavers have live sessions.** Disabling an account stops the next login. It does not end the session that is open in the person's browser, the refresh token in their CLI, or a JWT access token that will stay valid until it expires ([[10 - Tokens vs Sessions]]). The demo below shows exactly where Kratos draws those lines.

## Seeing it: Asha joins, moves and leaves in Kratos

The script plays HR's lifecycle engine against Kratos's admin API, while Asha's real session token is used after each step to see what she can still do. Kratos runs from the v26.2.0 tag with an in-memory database. The identity schema has three traits: `email` (the password identifier), `name` and `department`.

`kratos.yml`:

```yaml
dsn: memory
serve:
  public:
    base_url: http://127.0.0.1:20800/
    host: 127.0.0.1
    port: 20800
  admin:
    host: 127.0.0.1
    port: 20801
identity:
  default_schema_id: employee
  schemas:
    - id: employee
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: http://127.0.0.1:20809/
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log:
  level: error
  format: json
```

The main part of `jml.py` with its `print` lines left out (Python 3.13, standard library; the `call`, `login` and `whoami` helpers wrap `urllib`, run the API login flow, and call `GET /sessions/whoami` with the `X-Session-Token` header; full file in the demo folder):

```python
print("== Joiner: HR says Asha starts in Finance as an analyst")
st, ident = call("POST", f"{ADMIN}/admin/identities", {
    "schema_id": "employee",
    "external_id": "hr-1042",
    "traits": {"email": "asha@example.com", "name": "Asha Rao", "department": "Finance"},
    "metadata_admin": {"role": "analyst", "manager": "ravi@example.com"},
    "credentials": {"password": {"config": {"password": PW}}},
    "state": "active",
})
aid = ident["id"]
st, tok, sid = login("asha@example.com", PW)
whoami(tok, "after joining")

print("\n== Mover: Asha transfers to Treasury and gets a new role")
st, ident = call("PATCH", f"{ADMIN}/admin/identities/{aid}", [
    {"op": "replace", "path": "/traits/department", "value": "Treasury"},
    {"op": "replace", "path": "/metadata_admin/role", "value": "treasury-analyst"},
])
whoami(tok, "same session, after the move")

print("\n== Leaver, step 1: disable the identity")
st, ident = call("PATCH", f"{ADMIN}/admin/identities/{aid}", [{"op": "replace", "path": "/state", "value": "inactive"}])
whoami(tok, "same session, identity inactive")
st, _, msgs = login("asha@example.com", PW)
st, sessions = call("GET", f"{ADMIN}/admin/identities/{aid}/sessions")

print("\n== What 'inactive' really is: re-activate without touching sessions")
st, ident = call("PATCH", f"{ADMIN}/admin/identities/{aid}", [{"op": "replace", "path": "/state", "value": "active"}])
whoami(tok, "the old token, identity active again")

print("\n== Leaver, step 2: disable again and revoke every session")
st, ident = call("PATCH", f"{ADMIN}/admin/identities/{aid}", [{"op": "replace", "path": "/state", "value": "inactive"}])
st, _ = call("DELETE", f"{ADMIN}/admin/identities/{aid}/sessions")
st, sessions = call("GET", f"{ADMIN}/admin/identities/{aid}/sessions")
st, ident = call("PATCH", f"{ADMIN}/admin/identities/{aid}", [{"op": "replace", "path": "/state", "value": "active"}])
whoami(tok, "the old token after revocation and re-activation")

print("\n== Leaver, step 3: delete the identity after the retention period")
st, _ = call("DELETE", f"{ADMIN}/admin/identities/{aid}")
st, _ = call("GET", f"{ADMIN}/admin/identities/{aid}")

print("\n== Rehire: Asha comes back a year later")
st, again = call("POST", f"{ADMIN}/admin/identities", {
    "schema_id": "employee", "external_id": "hr-1042",
    "traits": {"email": "asha@example.com", "name": "Asha Rao", "department": "Finance"}})
```

`run.sh` starts `kratos serve --dev -c kratos.yml` (binary from `${ORY_BIN:-../../bin}`), waits for `/admin/health/ready`, runs the script and stops Kratos.

Output (Kratos built from the v26.2.0 tag, Python 3.13.5, captured 2026-11-29; a second run differed only in the random identity and session IDs):

```text
== Joiner: HR says Asha starts in Finance as an analyst
  POST /admin/identities -> 201 id=c1048ffd-b88f-46cd-90d6-2fdec13173c2 external_id=hr-1042 state=active
  Asha logs in -> 200, session af05d4c0-5618-4cdf-b27e-adae9c642ca1
  whoami (after joining): 200 active=True traits={"email": "asha@example.com", "name": "Asha Rao", "department": "Finance"} metadata_admin in response: False

== Mover: Asha transfers to Treasury and gets a new role
  PATCH /admin/identities/{id} -> 200 metadata_admin={"role": "treasury-analyst", "manager": "ravi@example.com"}
  whoami (same session, after the move): 200 active=True traits={"email": "asha@example.com", "name": "Asha Rao", "department": "Treasury"} metadata_admin in response: False

== Leaver, step 1: disable the identity
  PATCH state=inactive -> 200 state=inactive
  whoami (same session, identity inactive): 401  The request could not be authorized
  Asha tries to log in again -> 401 ['This account was disabled.']
  GET /admin/identities/{id}/sessions -> 200: [('af05d4c0-5618-4cdf-b27e-adae9c642ca1', False)]

== What 'inactive' really is: re-activate without touching sessions
  PATCH state=active -> 200
  whoami (the old token, identity active again): 200 active=True traits={"email": "asha@example.com", "name": "Asha Rao", "department": "Treasury"} metadata_admin in response: False

== Leaver, step 2: disable again and revoke every session
  PATCH state=inactive -> 200
  DELETE /admin/identities/{id}/sessions -> 204
  sessions listed afterwards: 0
  (test) re-activate the identity -> 200
  whoami (the old token after revocation and re-activation): 401  The request could not be authorized

== Leaver, step 3: delete the identity after the retention period
  DELETE /admin/identities/{id} -> 204
  GET /admin/identities/{id} -> 404

== Rehire: Asha comes back a year later
  POST /admin/identities (same email, same external_id) -> 201 id=09af28f8-f04c-4b04-beaf-3901a78ac82f
  same Kratos id as before? False
```

### Reading the output

**Joiner.** The identity carries `external_id=hr-1042`, the HR employee number. That is the key every later lifecycle event uses to find her; email is not stable enough ([[05 - Identity Resolution]]). The role went into `metadata_admin`, not into traits, and `whoami` does not return it (`metadata_admin in response: False`). Traits are user-editable through Kratos's settings flow; anything that grants access belongs in admin-only metadata or in your authorization system.

**Mover.** The very next `whoami` on the *same* session shows `department: Treasury`. A Kratos session is a pointer to the identity, so attribute changes are visible immediately to anything that asks Kratos. Anything that copied the old values into a token (a JWT access token, an ID token, a cached claim) still holds `Finance` until it is re-issued.

**Leaver, step 1.** Setting `state=inactive` had two effects: the open session stopped working (`401`) and a fresh login was refused with "This account was disabled." The session itself was not deleted; the admin API lists it with `active=False`.

**The surprise.** Re-activating the identity brought the old session back to life (`200`, same session token). In Kratos v26.2.0 a session's activity is computed on every check: `Session.IsActive()` returns `s.Active && s.ExpiresAt.After(time.Now()) && (s.Identity == nil || s.Identity.IsActive())` (`session/session.go`). Disabling the identity hides its sessions; it does not end them. That makes `inactive` a suspension, which is exactly what a leave of absence needs and exactly what a termination does not.

**Leaver, step 2.** After `DELETE /admin/identities/{id}/sessions` the sessions are gone (`sessions listed afterwards: 0`), and re-activation no longer revives anything. Disable first (stops new logins), then revoke sessions (ends current ones).

**Delete and rehire.** Deleting the identity freed both the email and the `external_id`, and the rehire got a new Kratos ID. Everything keyed on the old ID in other systems (ownership, audit records, Keto relationships) no longer points at her. Whether that is right is a policy decision; the next chapters show the options.

> [!info] Standard versus implementation
> Kratos's generated API clients describe the identity `state` field as "This value has currently no effect" (`pkg/httpclient/model_identity.go` at v26.2.0). The demo shows that it does have an effect: inactive identities cannot log in and their sessions stop authenticating. Trust the behaviour you can reproduce over a stale docstring.

## How it looks in Ory

| Lifecycle need | Kratos v26.2.0 open source | Notes |
|---|---|---|
| Stable link to the source of truth | `external_id` on the identity, unique when set; `GET /admin/identities/by/external/{externalID}` (`identity/handler.go`) | Set it at creation from the HR or directory ID |
| Attributes the user may edit | `traits`, validated by your identity schema ([[02 - Identity Schemas and Traits]]) | Never base authorization on traits alone |
| Attributes only admins may set | `metadata_admin` (and `metadata_public`, readable by the user) | Not returned by `/sessions/whoami` |
| Suspend | `PATCH` `/state` to `inactive` | Blocks login and hides sessions; reversible, sessions return on re-activation |
| End current access | `DELETE /admin/identities/{id}/sessions` | Returns 404 when there were no sessions (`DeleteSessionsByIdentity` in `persistence/sql/persister_session.go`), so scripts must treat 404 as done |
| Remove factors | `DELETE /admin/identities/{id}/credentials/{type}` | For a disabled-but-kept identity ([[06 - Offboarding Done Completely]]) |
| Delete | `DELETE /admin/identities/{id}` | Frees identifiers and `external_id` |
| Receive lifecycle events over SCIM | Not in open-source Kratos (Ory Network and the Ory Enterprise License only) | Use Ory Polis Directory Sync and a small receiver ([[04 - Provisioning Strategies]], [[02 - Polis Directory Sync]]) |
| Grants and tokens issued by Hydra | Hydra's own admin API | Kratos actions do not touch Hydra ([[06 - Offboarding Done Completely]]) |

> [!danger] Production-critical: the admin API is the lifecycle API
> Every operation in this chapter uses Kratos's admin API, which has no authentication of its own in v26.2.0 ([[10 - Admin APIs and Identity Management]]). Whoever can reach port 4434 can create, promote, disable and delete anyone. Keep it on a private network, put an authenticating proxy in front of it, and give the lifecycle engine its own credential at that proxy.

## In the homelab

The homelab has no HR system and a handful of users. The lifecycle still exists: a friend gets Grafana access, a family member stops using the dashboards, a test account outlives the test. When the capstone puts Kratos in front of the tools, keep the lifecycle in a version-controlled file (who, which groups, until when) applied by a script through the admin API, rather than in ad-hoc admin calls. That file is your "HR system", and the script is your lifecycle engine. The capstone chapters raise the exact shape as a decision for you.

## Failure modes

| Symptom | Likely cause |
|---|---|
| New hires wait days for access | Joiner handled by tickets instead of an HR-triggered process |
| A user has access from three previous teams | Mover adds groups but never removes them; groups assigned by hand with no expiry |
| A disabled user is "back" with an old session after a rehire or a mistaken re-enable | Identity set to inactive without revoking sessions (Kratos revives them) |
| A leaver still calls the API for an hour | JWT access tokens or refresh tokens not revoked; only the login account was disabled |
| A rehired person has two identities | New identity created instead of matching the old one by `external_id` |
| Reports and dashboards break after someone leaves | Owned resources deleted with the account instead of transferred |
| A role change is not reflected in an app | The app reads roles from a token or cache issued before the change |

## Debugging

- **Start from the source of truth.** For any access question, check HR (or the customer's directory) first, then the lifecycle engine's decision, then the identity provider, then the application. The bug is at the first place where the data diverges.
- **Look up by the external ID, not by email.** `GET /admin/identities/by/external/hr-1042` tells you which Kratos identity the source thinks this person is.
- **List sessions with their state.** `GET /admin/identities/{id}/sessions` shows `active=false` sessions that would revive if the identity were re-enabled.
- **Compare token claims with current attributes.** If an app disagrees with Kratos about a role, decode the token the app holds and compare its `iat` with the time of the change.

## When to use which leaver action

| Situation | Action in Kratos | Why |
|---|---|---|
| Leave of absence, suspected compromise under investigation | `state=inactive` | Reversible; sessions return when re-enabled, which you may want |
| Termination, resignation, contract end | `state=inactive`, then delete sessions, then remove credentials, then downstream offboarding | Stops new logins and ends existing access; keeps the record for audit |
| After the retention period | Delete the identity | Frees identifiers; removes personal data you no longer need |
| Emergency termination | Same as termination, triggered directly, not by the nightly sync | Minutes matter |
| Rehire | Find the old identity by `external_id` first; re-enable with fresh credentials and recomputed groups, or create new and link history | Avoid duplicates and stale access ([[05 - Identity Resolution]]) |

## Key takeaways

- The lifecycle has three main events (joiner, mover, leaver) and several forgotten ones (rehire, leave, contractor expiry, role-only changes, identifier changes, emergency termination).
- HR, or the customer's directory, is the source of truth for employment. The identity provider is the source of truth for credentials and sessions.
- Movers cause privilege creep; compute access from current attributes and put expiries on manual grants.
- Leavers have live sessions and tokens; disabling the account is not enough.
- In Kratos, `state=inactive` blocks login and hides sessions, but re-activation revives them. Revoke sessions explicitly for a termination.
- Link identities to the source with `external_id`, keep access-granting attributes in `metadata_admin`, and protect the admin API.

## Common misconceptions

- **"Disabling the account logs the user out."** In Kratos it hides the sessions; in many systems it does nothing to existing sessions or tokens. Revoke them.
- **"A mover is just an update."** It is an update plus a removal of everything the old role granted. The removal is the part that gets skipped.
- **"The identity provider knows who works here."** It knows who has an account. Only HR knows who works here.
- **"Delete the account when someone leaves."** Deleting at once loses audit history and orphans resources. Disable at once, delete after the retention period.
- **"Email is a fine key for lifecycle events."** Emails change and get reused. Use the source system's immutable ID.

## Self-check questions

1. Name three lifecycle events beyond joiner, mover and leaver, and say what typically goes wrong with each.
2. Why is HR, not the identity provider, the source of truth for whether Asha is employed?
3. In the demo, Asha's session returned after re-activation. Explain why from Kratos's source, and what you must do for a termination.
4. Why does the mover step update `whoami` immediately, but not a JWT the app received before the change?
5. Why should the role go into `metadata_admin` instead of a trait?
6. What changes when you delete a Kratos identity instead of disabling it, for a rehire a year later?

> [!success]- Answers
> 1. Any three of: rehire (duplicate or stale identity), leave of absence (deleted instead of paused), contractor end date (not acted on), role-only change (no event to revoke the grant), name or email change (second account created), emergency termination (waits for the nightly sync).
> 2. Employment is an HR fact. The identity provider only holds a copy; if accounts are created there by hand, nothing tells it when someone leaves.
> 3. Kratos computes a session's activity on every check, including whether the identity is active (`Session.IsActive()` in `session/session.go`). Setting the identity inactive hides the session; re-activating it makes the same session active again. For a termination, disable the identity and then delete its sessions with `DELETE /admin/identities/{id}/sessions` (and revoke tokens elsewhere).
> 4. The Kratos session points at the identity record, which Kratos reads fresh on each `whoami`. A JWT is a copy of claims made at issue time; it keeps the old values until it expires or is re-issued.
> 5. Traits can be edited by the user through the settings flow, so a role in traits could be self-assigned. `metadata_admin` can only be written through the admin API and is not exposed to the user.
> 6. Deleting frees the email and `external_id`, so the rehire gets a new Kratos ID and loses the link to old ownership and audit records. Disabling keeps the ID, so the rehire can be matched by `external_id` and re-enabled with fresh credentials and recomputed groups.

## Exercises

1. Extend `jml.py` with a "leave of absence" path: suspend, check that `whoami` fails, return from leave, and check that Asha does not need to log in again. Then argue whether that is acceptable for a six-month leave.
2. Add a TOTP credential to Asha before the leaver steps (see [[06 - Offboarding Done Completely]] for the settings-flow code) and show that `state=inactive` leaves it in place.
3. Write the birthright rule table for a ten-person company (department to groups) as a YAML file, and a script that computes the groups to add and remove for a mover.
4. Change the rehire step to look up `hr-1042` before creating, and re-enable the old identity instead of creating a new one. What must you reset before re-enabling it?

## What changed in your mental model?

Before: identity management is about the login page, and "remove the user" is a single click. After: identity has a lifecycle driven by an external source of truth. Each event changes several kinds of objects, and the leaver event in particular touches accounts, sessions, tokens, credentials and owned resources, each in its own system. In Kratos, disabling and revoking are separate operations, and only the second ends access for good.

## Can you explain this to a teammate?

A teammate proposes "when HR terminates someone, set their Kratos identity to inactive; that's offboarding done." Using the demo output, explain in two minutes what that achieves, what it leaves running, and the two follow-up calls you would add before the next chapter's full checklist.

## Red-team this design

> A startup runs Kratos for its internal tools. New accounts are created by the CTO in the admin UI. Roles are stored in a `role` trait that the tools read from `/sessions/whoami`. When someone leaves, the CTO sets the identity to inactive. Rehires get a new account. The admin API is reachable from the office VPN.

What can go wrong?

> [!success]- Discussion
> - **No source of truth:** account creation and removal depend on the CTO remembering. Contractors and leavers will be missed.
> - **Role in a trait:** users can change their own traits through the settings flow, so anyone can make themselves an administrator. Move roles to `metadata_admin` or an authorization system.
> - **Inactive is not offboarding:** sessions survive and revive if the account is re-enabled; tokens issued by any OAuth server are untouched; factors remain.
> - **Rehire creates duplicates:** the old identity still exists (inactive), with old roles and factors; a mistaken re-enable restores all of it.
> - **Admin API on the VPN:** everyone on the VPN can promote, disable or delete anyone, with no audit of who did it ([[07 - Audit Trails and Identity Events]]).

## Common interview and system-design question

*"Design user provisioning and deprovisioning for a 2,000-person company with 60 applications."* A strong answer names HR as the source of truth and an immutable employee ID as the key, describes a lifecycle engine with birthright rules that derive groups from attributes, delivers changes to applications by SCIM where supported and by API or just-in-time provisioning elsewhere, treats movers as add-plus-remove, and makes the leaver path fast and complete: disable, revoke sessions and tokens, remove factors, deprovision downstream, transfer ownership, and log every step. Strong candidates distinguish suspension from revocation, plan for rehires and emergency terminations, and add a periodic reconciliation to catch what the event pipeline missed.

## What to build next

Read [[02 - SCIM Resources, Schemas and Endpoints]] to see how lifecycle events travel between systems in a standard format. If you run Kratos already, write the version-controlled user file and the script described under "In the homelab".

**Next:** [[02 - SCIM Resources, Schemas and Endpoints]]
