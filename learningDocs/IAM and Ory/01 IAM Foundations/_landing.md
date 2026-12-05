The vocabulary and mental models every later module rests on. By the end of this module you can say precisely what an identity, account, credential and session are; separate authentication, authorization and auditing; reason about passwords, MFA and passkeys; read the cryptography that identity protocols use; name the roles in any federation diagram; explain what SSO actually is; and read a threat model.

> [!tip] Time
> About 8 hours of reading and 2 hours of hands-on work. Only Go, Python, `curl` and `openssl` are needed; containers start in Module 03.

## Reading order

1. [[01 - What Is Identity]]
2. [[02 - Authentication, Authorization and Auditing]]
3. [[03 - Users, Identities, Accounts and Sessions]]
4. [[04 - Authentication Factors]]
5. [[05 - Passwords Done Right]]
6. [[06 - MFA, TOTP and Recovery]]
7. [[07 - Passkeys and WebAuthn]]
8. [[08 - Cryptography Primer for IAM]]
9. [[09 - Identity Providers and the Role Map]]
10. [[10 - SSO Concepts]]
11. [[11 - Trust Boundaries and Threat Modeling Basics]]

Chapter 8 (cryptography) can be read first if you prefer to have hashes and signatures settled before reading about passwords and passkeys. Chapters 5 and 7 point to the parts of it they rely on.

## You are ready to move on when…

- You can explain the difference between an identity, an account, a credential and a session using your own GitHub login as the example.
- You can say which of authentication, authorization and auditing a given bug report is about.
- You can explain why Argon2id with a per-user salt beats SHA-256, and what a pepper adds.
- You can explain why a passkey resists phishing and a TOTP code does not.
- You can explain what a digital signature proves and what it does not.
- You can label every box in a federation diagram with its role, whichever protocol's vocabulary the diagram uses.
- You can list every session that exists after an SSO login, and explain why logging out of one app does not log you out of the others.
- You can draw a data flow diagram with trust boundaries for a small system, and ask the STRIDE questions at every flow that crosses one.

## Module wrap-up

### What changed in your mental model?

Before: "a user logs in" is one event, and "the user" is one row in a table. After: a person (subject) has several identities in different contexts. Each identity has accounts in many systems, several credentials, and many short-lived sessions. "Logging in" is a claimant proving control of a credential to a verifier, which then issues a session. Authorization is a separate decision made on every request, and auditing records both.

### Can you explain this to a teammate?

In five minutes, explain what happens, conceptually, between Asha typing her password into `app.example.com` and the app deciding she may delete a report. Use the words *subject*, *identifier*, *credential*, *verifier*, *session*, *principal*, *authorization decision* and *audit event* correctly. A good explanation keeps the login (once) separate from the authorization decision (every request) and says where each piece of state is stored.

### Red-team this design

A startup's design document says: "Users are keyed by email. Passwords are hashed with SHA-256 and a global salt. MFA is SMS. Admins log in with the same flow as users. Sessions last 30 days. If a user loses their phone, support resets MFA after the user confirms their date of birth." Find at least six problems and rank them by impact.

### Common interview and system-design question

*"Design the user and authentication data model for a SaaS product that supports email/password, social login and passkeys."* A strong answer separates the identity (stable opaque ID) from its identifiers and credentials (many per identity, each with a type), stores sessions separately with the authentication methods and assurance level used, never keys on email, plans for account linking and verification, and explains how "log out everywhere" and credential removal work.

### What to build next

Do [[Lab 01 - Sessions and Cookies from Scratch]] after Module 02's cookie and session chapters. For now, extend the SQLite model from chapter 3 with a `credential_events` table and write the queries an incident responder would need: every login for an identity in the last 30 days, with method and device.

Runnable code for this module: `demos/01-iam-foundations/` (see `demos/README.md`).

**Next module:** [[01 - HTTP for Identity Engineers]] (Module 02).
