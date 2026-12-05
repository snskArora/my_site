#iam-ory #foundations

# Users, identities, accounts and sessions

> [!abstract] What you will learn
> - Why "user" is four or five different things, and the data model that keeps them apart: identity, credentials, sessions, application accounts.
> - Why logging in is an event and a session is a state, and what that means for "log out", "log out everywhere" and "disable this user".
> - What must happen to sessions when a password changes, a credential is removed, or an identity is disabled.
> - How the same concepts appear in Ory Kratos, field by field.
> - A runnable SQLite model you can query.

## The problem

Ask five engineers to draw "the user" and you get five different tables. One has `email` and `password_hash` in the same row, so the product cannot add a second login method without a migration. One stores sessions in a signed cookie, so support cannot see which devices Asha is logged in on, or log out the laptop she lost. One deletes a user by deleting the row, which orphans sessions in Redis that keep working for another week. One links "Login with GitHub" by email, which Chapter 1 showed is an account-takeover path.

All of these come from the same root cause: treating a person, their login credentials, their logged-in devices and their data in each application as one object. They have different cardinalities, different lifetimes and different owners, so they need different records.

## The mental model

```mermaid
erDiagram
    IDENTITY ||--o{ CREDENTIAL : "proves control with"
    IDENTITY ||--o{ SESSION : "is logged in through"
    IDENTITY ||--o{ APP_ACCOUNT : "is known to each app as"
    CREDENTIAL }o--o{ SESSION : "was used to create"
    IDENTITY {
        uuid id "stable, never reused: the sub"
        json traits "email, name: mutable"
        string state "active or inactive"
    }
    CREDENTIAL {
        string type "password, oidc, webauthn, totp"
        string identifier "what is typed or asserted"
        blob secret_config "hash, public key, seed"
    }
    SESSION {
        string id "handle sent to the client"
        string aal "aal1 or aal2"
        string methods "how it was authenticated"
        time authenticated_at
        time expires_at
        bool active
    }
    APP_ACCOUNT {
        string app "which application"
        uuid subject "the identity id it received"
        json app_data "plan, preferences, local roles"
    }
```

Read it from the top:

- **One identity per person per identity system.** It holds who the person is in this context: a stable ID and mutable attributes (traits). This is what Chapter 1 called an identity.
- **Many credentials per identity.** A password, a passkey on her laptop, another on her phone, a GitHub link, a TOTP app. Each is a way to prove control of the identity. Removing one does not remove the identity.
- **Many sessions per identity.** One per device and login: the laptop session from this morning, the phone session from last night. Each records *how* and *when* it was authenticated. Ending one does not end the others.
- **Many application accounts per identity.** Each application that Asha uses keeps its own record of her (her plan in billing, her dashboards in Grafana), keyed by the identity's stable ID. This is the "account" in "account settings".

### Identity versus account

The words are used loosely, so here is the convention this book follows:

- **Identity**: the record in the system responsible for authentication, which is the identity provider or the identity service. In Ory, that is Kratos.
- **Account**: the record an *application* keeps about a person who uses it. It references the identity by its stable ID.

In a single monolith both live in the same database and are often the same table. They separate as soon as a second application appears, or the identity system becomes its own service. Plan for that from the start by keeping identity data (who you are, how you log in) apart from application data (what you have, what you prefer).

### Credentials

A **credential** is something bound to an identity that can be used to authenticate as it. NIST's vocabulary separates the *authenticator* (the thing the claimant possesses and controls, such as a security key, a phone app or a memorised password) from the *credential* (the record that binds an identifier to that authenticator) ([NIST SP 800-63-4](https://pages.nist.gov/800-63-4/sp800-63.html)). Day to day, "credential" covers both.

Every credential has a type, and the type decides what the server stores:

| Type | What the user has | What the server stores | Chapter |
|---|---|---|---|
| Password | A memorised secret | A slow, salted hash, never the password | [[05 - Passwords Done Right]] |
| TOTP | A seed inside an authenticator app | The same seed, encrypted | [[06 - MFA, TOTP and Recovery]] |
| Passkey or security key | A private key that never leaves the device | The matching public key and a credential ID | [[07 - Passkeys and WebAuthn]] |
| Federated (OIDC, SAML) | An account at another identity provider | The *(issuer, subject)* pair from that provider | [[09 - Identity Providers and the Role Map]] |
| Recovery codes | Printed or saved codes | Hashes of unused codes | [[06 - MFA, TOTP and Recovery]] |

### Sessions: login is an event, a session is a state

Logging in is something that happens at a moment: a claimant proves control of one or more credentials to a verifier. A **session** is what the system remembers afterwards, so that the next request does not need the password again. It has two halves:

- **Server side**: a record that says *this identity authenticated at this time, with these methods, at this assurance level, from this device, and it is valid until this time*.
- **Client side**: a handle the client presents on each request, usually a random session ID in a cookie, sometimes a token. Module 02 covers both forms in depth.

A session is not the identity. Things that follow from that:

| Action | What it should change |
|---|---|
| Log out | This one session becomes inactive. Others continue. |
| Log out everywhere | Every active session for the identity becomes inactive. The identity and its credentials are untouched. |
| Change password | The password credential is replaced. OWASP recommends renewing the session ID after any privilege change, including password changes ([Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#renew-the-session-id-after-any-privilege-level-change)). Whether to end the *other* sessions is a product decision, but it should be the default when the change might be a response to compromise. |
| Account recovery | After recovery, invalidate existing sessions and outstanding recovery links or codes, so a recovery cannot leave an attacker logged in ([Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)). |
| Remove a credential (lost phone, leaked password) | The credential is deleted. Sessions created *with* that credential should usually end, because whoever has the credential may hold one of them. |
| Disable the identity | No new logins. Every session ends. Downstream tokens and grants are revoked (Module 03 covers offboarding fully). |
| Delete the identity | Everything above, plus deletion or anonymisation of attributes, plus telling every application to delete or anonymise its account. |

> [!danger] Production-critical
> Disabling or deleting an identity must end its sessions everywhere they are honoured. If sessions live in a cache or in self-contained tokens that are never checked against the identity's state, a disabled user keeps working until those expire. Design the revocation path before you need it in an incident.

### Three sessions in a federated login

Once federation enters (Chapter 9 and Module 03), one login can create several sessions in different places, each with its own lifetime:

1. **The identity provider's session**, at `auth.example.com`. This is what lets Asha into a second application without typing her password again.
2. **The application's own session**, at `app.example.com`, created after the IdP vouched for her.
3. **Delegated grants**: OAuth refresh tokens and consent records that let an application keep calling APIs for her, even after she has closed the browser.

Ending one does not end the others. That is the subject of [[06 - Logout and Why It Is Hard]].

## Hands-on: the model in SQLite

This Python script builds the model above in an in-memory SQLite database (standard library only) and asks the questions that matter in production.

```python
import sqlite3
db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE identities (
  id TEXT PRIMARY KEY,            -- stable, opaque, never reused: this is the 'sub'
  traits TEXT NOT NULL,           -- JSON: email, name ... (mutable attributes)
  state TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  type TEXT NOT NULL,             -- password | oidc | webauthn | totp
  identifier TEXT NOT NULL,       -- what the user types or what the IdP asserts
  secret_config TEXT,             -- hash, public key, TOTP secret (never plaintext password)
  UNIQUE (type, identifier)
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  aal TEXT NOT NULL,              -- aal1 = one factor, aal2 = two factors
  methods TEXT NOT NULL,          -- which credentials were used, in order
  device TEXT NOT NULL,
  authenticated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE app_accounts (       -- lives in each application's own database
  app TEXT NOT NULL,
  subject TEXT NOT NULL,          -- the identity id, as the app received it
  local_user_id INTEGER NOT NULL,
  plan TEXT,
  PRIMARY KEY (app, subject)
);
""")
db.executemany("INSERT INTO identities VALUES (?,?,?,?)", [
  ("9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", '{"email":"asha@example.com","name":"Asha Rao"}', "active", "2026-01-10"),
])
db.executemany("INSERT INTO credentials VALUES (?,?,?,?,?)", [
  ("c1", "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", "password", "asha@example.com", "$argon2id$v=19$m=19456,t=2,p=1$..."),
  ("c2", "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", "oidc", "github:583231", None),
  ("c3", "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", "webauthn", "cred-id:hT9x...", "COSE public key ..."),
  ("c4", "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", "totp", "asha@example.com", "encrypted TOTP seed"),
])
db.executemany("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)", [
  ("sess-laptop", "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", "aal2", "password,totp", "Firefox on Debian", "2026-11-28T09:00", "2026-11-29T09:00", 1),
  ("sess-phone",  "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", "aal1", "oidc:github", "Safari on iPhone", "2026-11-27T21:10", "2026-11-28T21:10", 1),
  ("sess-old",    "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", "aal1", "password", "Chrome on Windows", "2026-10-01T10:00", "2026-10-02T10:00", 0),
])
db.executemany("INSERT INTO app_accounts VALUES (?,?,?,?)", [
  ("grafana", "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", 7, None),
  ("billing", "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11", 31, "pro"),
])
print("One person, how many of each?")
for t in ("identities", "credentials", "sessions", "app_accounts"):
    print(f"  {t:<13}", db.execute(f"SELECT count(*) FROM {t}").fetchone()[0])
print("\nWho logs in when GitHub asserts user 583231?")
print(" ", db.execute("SELECT i.id, json_extract(i.traits,'$.email') FROM credentials c JOIN identities i ON i.id=c.identity_id WHERE c.type='oidc' AND c.identifier='github:583231'").fetchone())
print("\nActive sessions (what 'log out everywhere' must kill):")
for r in db.execute("SELECT id, aal, methods, device FROM sessions WHERE identity_id=? AND active=1", ("9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11",)):
    print(" ", r)
print("\nEmail change: traits update, identity id (sub) unchanged, app accounts still match:")
db.execute("UPDATE identities SET traits=json_set(traits,'$.email','asha.rao@example.org')")
print(" ", db.execute("SELECT a.app, a.local_user_id, json_extract(i.traits,'$.email') FROM app_accounts a JOIN identities i ON i.id=a.subject").fetchall())
```

Run it with `python3 model.py`.

> [!example] Captured: Python 3.13, SQLite (standard library), 2026-11-28
> ```text
> One person, how many of each?
>   identities    1
>   credentials   4
>   sessions      3
>   app_accounts  2
>
> Who logs in when GitHub asserts user 583231?
>   ('9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11', 'asha@example.com')
>
> Active sessions (what 'log out everywhere' must kill):
>   ('sess-laptop', 'aal2', 'password,totp', 'Firefox on Debian')
>   ('sess-phone', 'aal1', 'oidc:github', 'Safari on iPhone')
>
> Email change: traits update, identity id (sub) unchanged, app accounts still match:
>   [('grafana', 7, 'asha.rao@example.org'), ('billing', 31, 'asha.rao@example.org')]
> ```

What to notice:

- One person is one identity row but four credential rows, three session rows and two application account rows. Any design that forces these into one row has to break something.
- The GitHub login resolves through the credentials table on *(type, identifier)*, where the identifier encodes the issuer and GitHub's user number. It never looks at email.
- The two active sessions have different assurance levels: the laptop session used a password and TOTP (`aal2`), the phone session used GitHub alone (`aal1`). An authorization rule such as "deleting backups needs `aal2`" can tell them apart.
- The email change touched one JSON field. Grafana and billing still find Asha, because they join on the identity ID.

## How it looks in Ory

Ory Kratos implements this model almost exactly.

**Identities** are the Kratos identity objects described in [[01 - What Is Identity]]: a UUID `id`, `traits` validated by your identity schema, `state`, metadata and addresses.

**Credentials** hang off the identity, keyed by type. The credential types defined in the v26.2.0 source (`identity/credentials.go`) are `password`, `oidc`, `totp`, `lookup_secret` (recovery codes), `webauthn`, `passkey`, `code` (one-time codes by email or SMS), `profile`, `saml`, and two recovery-specific types. Each credential has a list of `identifiers` (what the user types, or the provider and subject for OIDC) and a type-specific `config` (for a password, the hash). The admin API returns credentials, including the password hash, only when asked to (the `include_credential` query parameter); the public, browser-facing API never returns them.

**Sessions** are first-class objects. The fields in the v26.2.0 source (`session/session.go`) include:

| Field | Meaning |
|---|---|
| `id` | The session's ID |
| `active` | Whether it is still valid |
| `identity` | The identity it belongs to |
| `authenticated_at` | When the user last proved a credential for this session |
| `issued_at`, `expires_at` | When the session was created and when it ends. Lifespan defaults to 24 hours (`session.lifespan` in the config schema) |
| `authentication_methods` | The ordered list of methods used, each with the method, the time it completed, and the provider for federated logins |
| `authenticator_assurance_level` | `aal1` or `aal2` |
| `devices` | The devices that used this session, with IP address, user agent and approximate location |

Kratos gives you the operations from the table earlier in this chapter:

- **Log out** one session through the self-service logout flow (Module 04, [[04 - Registration and Login]]).
- **List and revoke** an identity's sessions through the admin API, which is how you build "log out everywhere" or a support tool.
- **Revoke other sessions automatically** with the `revoke_active_sessions` hook. In the v26.2.0 config schema it can run after login, after recovery, and after a settings change to an authentication method such as a password change (`selfServiceSessionRevokerHook`).
- **Disable** an identity by setting `state` to `inactive`.

> [!info] Standard versus implementation
> Nothing in OAuth, OIDC or SAML standardises this internal data model. Kratos, Keycloak, Auth0 and Cognito each have their own, with different names for the same ideas. What the standards fix is the boundary: the stable `sub` an identity provider gives to applications, and the rule that applications key on *(issuer, subject)*.

## Security notes

- **Sessions are bearer credentials.** Whoever holds the session handle *is* the user for as long as it is valid. Protecting the handle (cookie attributes, TLS, no logging) is Module 02's subject.
- **Session stores are high-value targets.** Restrict access to the store and encrypt its backups and replicas ([OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)).
- **Record authentication context in the session.** Without `methods` and `aal`, you cannot implement step-up, and incident responders cannot tell a password-only session from a phishing-resistant one.
- **Credential removal is a security event.** Removing a passkey or a TOTP app should require recent authentication, notify the user by another channel, and be audited. Attackers who get into an account often remove the owner's second factor first.
- **Deleting a user is a distributed operation.** Plan how every application learns about it: events, webhooks, SCIM, or periodic reconciliation. Module 03 covers this in [[06 - Offboarding Done Completely]].

## Debugging

| Symptom | Model question | Usually |
|---|---|---|
| A user is still logged in on another device after changing their password | Did the password change end other sessions? | No revocation on password change; in Kratos, no `revoke_active_sessions` hook after settings |
| A disabled user can still call the API | Where does the API check the session, and does it check identity state? | Cached sessions or long-lived tokens that are never re-checked |
| Support cannot see a user's devices | Are sessions stored server-side with device data? | Stateless signed-cookie sessions with nothing on the server |
| Adding "Login with Google" requires a schema migration | Are credentials in their own table? | Password hash stored on the user row |
| A user appears as two people after linking GitHub | How are external logins linked? | A second identity was created instead of adding a credential to the first |

## When to use this model

Always, even in a small app. The cost is one extra table for credentials and one for sessions. The benefit is that multiple login methods, device management, "log out everywhere", step-up authentication and clean offboarding all become queries instead of migrations. If you adopt Kratos, you get this model without writing it; your application keeps only its accounts table, keyed by the Kratos identity ID.

## Key takeaways

- "User" hides four things: identity (who), credentials (how they prove it), sessions (where and how they are logged in now), application accounts (what each app knows about them).
- They have different cardinalities: one identity, many credentials, many sessions, many accounts.
- Login is an event; a session is a state that records how and when that event happened.
- Log out ends one session, log out everywhere ends all of them, disabling ends all of them and blocks new ones. None of these delete credentials.
- Password changes, recovery and credential removal are moments to end other sessions.
- Ory Kratos implements identities, typed credentials and sessions with authentication methods and assurance levels; your app keeps its own account table keyed on the identity ID.

## Common misconceptions

- **"Logging out deletes the user's session everywhere."** It ends one session. "Everywhere" is a separate operation, and in federated setups an even harder one.
- **"A session is the user."** A session is one authenticated period on one device. The user has many.
- **"Changing the password logs out attackers."** Only if it ends their sessions and revokes their tokens. Their session cookie does not contain the password.
- **"The users table is the identity system."** The identity system also has to model credentials, sessions and their lifecycle. A users table with a password column models only one of those.
- **"Identity and account are the same thing."** In one monolith they can share a row. With several applications, each keeps its own account that references the shared identity.

## Self-check questions

1. Give the cardinality of each relationship: identity to credentials, identity to sessions, identity to application accounts.
2. Asha loses her phone, which holds a passkey and her TOTP app. List what should change in the model, in order.
3. Why should a session record which authentication methods were used?
4. What is the difference between "log out everywhere" and "disable the identity"?
5. Which Kratos hook ends other sessions after a password change, and where can it be configured?
6. Why is "delete user" harder than `DELETE FROM users WHERE id = ?`?

> [!success]- Answers
> 1. One-to-many in all three cases.
> 2. Authenticate her another way, ideally with an assurance level at least as high as the lost factors provided (recovery codes, another passkey, or a supervised recovery). Remove the phone's passkey and TOTP credentials. End sessions created with them, or all sessions. Notify her through another channel. Record audit events. Help her enrol new credentials.
> 3. So that authorization can require a minimum strength for sensitive actions (step-up), and so that incident responders can tell how each session was established.
> 4. Log out everywhere ends all current sessions but allows her to log in again. Disabling blocks new logins as well, and should also revoke tokens and grants.
> 5. `revoke_active_sessions`. In Kratos v26.2.0 it is allowed after a settings change to an authentication method, after login, and after recovery.
> 6. Sessions, tokens and grants must be revoked wherever they are honoured, and every application holding an account must delete or anonymise it. That requires events or provisioning, not one SQL statement.

## Exercises

1. Using the SQLite script, write the query for "every session created using credential `c4` (the TOTP app)". What extra column would make that query exact? (Hint: sessions record methods as strings, not as credential IDs.)
2. Add a `credential_events` table and write the queries an incident responder needs: every login for an identity in the last 30 days with method and device, and every credential added or removed.
3. Draw the model for a product you know. Where do credentials live? Can it list a user's sessions? What does "delete my account" actually do?

## What changed in your mental model?

Before: a user is a row with an email and a password hash, and logging in sets a flag. After: an identity has many typed credentials, many sessions that each record how they were authenticated, and an account in each application that references it by stable ID. Logging out, logging out everywhere, disabling and deleting are different operations with different effects, and password changes and recovery are moments to end sessions.

## Can you explain this to a teammate?

Explain why a password change should not automatically be assumed to "kick out the attacker", using the model's tables. Cover sessions as separate records, the difference between ending one session and all of them, and what Kratos offers to automate it.

## Red-team this design

> A SaaS app stores sessions as signed cookies containing `{user_id, roles, issued_at}` with a 30-day expiry. There is no server-side session table. "Log out" deletes the cookie in the browser. Admins can disable a user, which sets `disabled = true` on the user row. Password reset emails a link valid for 24 hours, and the link can be used more than once.

List what an attacker who stole one session cookie can keep doing, and for how long, after the victim notices and resets their password.

> [!success]- Discussion
> The stolen cookie keeps working for up to 30 days: logout only deletes the victim's copy, there is no server record to revoke, and the password reset does not touch the signed cookie. If the app does not check `disabled` on each request, even disabling the user does not stop it. Roles in the cookie are frozen, so a demotion does not apply either. The reusable reset link is a second persistence path if the attacker can read the victim's email. Fixes: server-side sessions or short-lived tokens with a server-side check; revoke all sessions on password change, recovery and disable; single-use, short-lived reset links invalidated after use; check identity state on every request or on every token refresh.

## Common interview and system-design question

*"How would you implement 'log out of all devices'?"* A strong answer starts with a server-side session record per device (or a per-identity session version or revocation timestamp, if tokens are self-contained), describes the revocation call, explains how APIs that accept tokens learn about it (short lifetimes, introspection, or a revocation list), mentions federated sessions and refresh tokens as separate things that also need revoking, and notes the audit event.

## What to build next

Extend the SQLite model with an `oauth_grants` table (client, scopes, refresh token hash, created_at) and write the full offboarding query set: everything that must be revoked or deleted to disable Asha completely. You will compare it with Kratos and Hydra's actual APIs in Module 04.

**Next:** [[04 - Authentication Factors]]
