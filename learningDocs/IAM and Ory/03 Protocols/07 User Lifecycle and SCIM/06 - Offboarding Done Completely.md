#iam-ory #protocols #kratos

# Offboarding done completely

> [!abstract] What you will learn
> - Everything a leaver can still hold after their account is disabled: browser sessions, refresh tokens, JWT access tokens, remembered consents, second factors, API keys, OAuth clients, SSH keys, shared secrets and downstream SaaS accounts.
> - A complete offboarding sequence and why its order matters.
> - Which Kratos and Hydra admin calls end which kind of access, read from the v26.2.0 source and shown in a captured run.
> - Why revoking Hydra *consent* sessions kills tokens but revoking Hydra *login* sessions does not.
> - Why a self-contained JWT access token survives every revocation until it expires, and what to do about it.
> - How to verify offboarding instead of assuming it, and how to make it fast enough for an emergency termination.

## The problem

[[01 - Joiner, Mover, Leaver]] showed that disabling a Kratos identity hides its sessions but does not end them. That is one of many places where access outlives the account. A typical leaver has, at the moment HR presses "terminate":

- a browser session in the identity provider, and sessions in every app that logged in through it;
- OAuth refresh tokens in a CLI, a mobile app and a desktop sync client;
- access tokens, some of them self-contained JWTs that resource servers check offline;
- remembered consents that let an app get new tokens without asking;
- second factors (TOTP, passkeys) that would work again if the account were re-enabled;
- personal API keys, OAuth clients they registered, SSH keys, cloud credentials;
- knowledge of shared secrets (a team password, a deploy key, a webhook secret);
- accounts in SaaS tools provisioned by SCIM or created by hand.

Offboarding is complete when every one of those is ended or rotated, and you have evidence of it.

## The sequence

```mermaid
sequenceDiagram
    participant HR as "HR system"
    participant LC as "Lifecycle engine"
    participant K as "Kratos admin API"
    participant H as "Hydra admin API"
    participant D as "Downstream apps (SCIM, APIs)"
    HR->>LC: Asha terminated, effective now
    LC->>K: PATCH state=inactive
    LC->>K: DELETE /admin/identities/{id}/sessions
    LC->>K: DELETE credentials (totp, webauthn, oidc links)
    LC->>H: DELETE consent sessions (subject, all=true)
    LC->>H: DELETE login sessions (subject)
    LC->>D: SCIM active=false or DELETE, revoke API keys, transfer ownership
    LC->>LC: Verify every step, write the audit record
```

| Step | Why here |
|---|---|
| 1. Block new logins (`state=inactive`) | First, so nothing new starts while you clean up |
| 2. Delete identity-provider sessions | Ends existing browser and API sessions in Kratos |
| 3. Remove factors and federated links | So a mistaken re-enable does not restore working credentials |
| 4. Revoke OAuth grants (consents) and tokens | Ends refresh tokens and opaque access tokens |
| 5. Revoke OAuth login sessions | Stops silent re-authorization without a login prompt |
| 6. Downstream: SCIM deprovisioning, API keys, OAuth clients, SSH keys | The identity provider cannot see these |
| 7. Rotate shared secrets the person knew | Revocation cannot remove knowledge |
| 8. Transfer ownership of resources | Dashboards, repositories, scheduled jobs |
| 9. Verify and record | Prove each item is gone ([[07 - Audit Trails and Identity Events]]) |

Steps 1 to 5 can take less than a second, as the demo shows. Steps 6 to 8 are where real offboarding takes days, and where checklists and automation pay off.

## What the standards say about revocation

- **Revocation endpoint.** OAuth token revocation ([RFC 7009 §2.1](https://www.rfc-editor.org/rfc/rfc7009#section-2.1)) lets a *client* revoke a token it holds. When the token is a refresh token, "the authorization server SHOULD also invalidate all access tokens based on the same authorization grant". It is a client-side tool; an administrator offboarding a user needs the server's admin API instead.
- **Self-contained tokens.** RFC 7009's security considerations warn: "If the authorization server does not support access token revocation, access tokens will not be immediately invalidated when the corresponding refresh token is revoked." For JWT access tokens that resource servers verify offline, the authorization server cannot reach into every API's memory.
- **Introspection.** The `active` field in OAuth token introspection ([RFC 7662 §2.2](https://www.rfc-editor.org/rfc/rfc7662#section-2.2)) "will generally indicate that a given token has been issued by this authorization server, has not been revoked by the resource owner, and is within its given time window of validity". A resource server that introspects sees revocation at once; one that only verifies signatures does not.

Background on opaque versus JWT tokens is in [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]] and [[09 - Introspection and Revocation]]; why logout is a different problem is in [[06 - Logout and Why It Is Hard]].

## Seeing it: offboarding Asha across Kratos and Hydra

The demo runs Kratos and Hydra from their v26.2.0 tags, both in memory. Hydra's login and consent app is played by the script through Hydra's admin API, using the Kratos identity ID as the OAuth subject (the standard Ory pairing, [[09 - Hydra and Kratos Together]]). Before offboarding, Asha has:

- a Kratos password and a TOTP credential enrolled through the settings flow, and a Kratos session token;
- two OAuth clients with remembered consent: `reports-app`, which gets opaque access tokens, and `analytics-app`, which gets JWT access tokens;
- an access token and a refresh token for each.

The offboarding itself in `offboard.py` (Python 3.13, standard library):

```python
steps = [
    ("Kratos: state=inactive (no new logins)", lambda: call("PATCH", f"{KA}/admin/identities/{aid}",
                                                           [{"op": "replace", "path": "/state", "value": "inactive"}])),
    ("Kratos: delete all sessions", lambda: call("DELETE", f"{KA}/admin/identities/{aid}/sessions")),
    ("Kratos: delete the TOTP credential", lambda: call("DELETE", f"{KA}/admin/identities/{aid}/credentials/totp")),
    ("Hydra: revoke consent sessions, all clients", lambda: call("DELETE",
        f"{HA}/admin/oauth2/auth/sessions/consent?subject={aid}&all=true")),
    ("Hydra: revoke login sessions", lambda: call("DELETE", f"{HA}/admin/oauth2/auth/sessions/login?subject={aid}")),
]
```

Afterwards the script checks each kind of access: `whoami` with the old session token, the credentials left, introspection and a refresh attempt for both clients, offline verification of the JWT against Hydra's JWKS (as an API that never calls Hydra would do), and a fresh authorization request to see whether Hydra prompts for login and consent.

`run.sh` starts Kratos on 127.0.0.1:20840 and 20841 and Hydra on 20842 and 20843, runs `offboard.py`, and stops both.

Output (Kratos and Hydra built from the v26.2.0 tags, Python 3.13.5, captured 2026-11-29; a second run differed only in random IDs, token values, and the JWT expiry being 3600 instead of 3601 seconds away):

```text
== Before: Asha (Kratos identity beec8185-f658-4bc5-939f-a98abc3d34ea)
  Kratos: state=active, credentials=['password', 'totp'], whoami with her session token -> 200
  Hydra: remembered consents for clients ['analytics-app', 'reports-app']
  reports-app: access_token ory_at_sNROaKZ... (introspect active=True), refresh_token ory_rt_6VjsYuw...
  analytics-app: access_token eyJhbGciOiJSUz... (introspect active=True), refresh_token ory_rt_HFdnVhN...
  analytics-app JWT: signature valid=True, sub=beec8185-f658-4bc5-939f-a98abc3d34ea, exp in 3601 s

== Offboarding, in order
  Kratos: state=inactive (no new logins)         -> HTTP 200
  Kratos: delete all sessions                    -> HTTP 204
  Kratos: delete the TOTP credential             -> HTTP 204
  Hydra: revoke consent sessions, all clients    -> HTTP 204
  Hydra: revoke login sessions                   -> HTTP 204
  total time: 0.06 s

== After: what still works?
  Kratos whoami with the old session token -> 401
  Kratos credentials left: ['password']
  reports-app: introspect access token -> active=False; refresh -> HTTP 400 invalid_grant
  analytics-app: introspect access token -> active=False; refresh -> HTTP 400 invalid_grant
  analytics-app JWT checked offline by an API that never calls Hydra: signature valid=True, exp in 3601 s  <- still accepted until it expires
  a new authorization request for reports-app: login prompt shown, consent screen shown
```

### Reading the output

**Kratos.** The session token is dead (`401`), and only the password credential is left. The password stays because the admin API refuses to remove the last first-factor credential ("You cannot remove the last first factor credential." in `deleteIdentityCredentials`, `identity/handler.go`); the identity is inactive, and deleting it after the retention period removes the password too ([[01 - Joiner, Mover, Leaver]]). Removing TOTP matters for the re-enable case: a rehire or a mistaken re-activation must enrol fresh factors.

**Hydra consent revocation killed the tokens.** Both access tokens introspect as `active=False` and both refresh tokens fail with `invalid_grant`. In Hydra v26.2.0, revoking a subject's consent sessions deletes the access and refresh token rows tied to those consents: `revokeConsentSession` in `persistence/sql/persister_consent.go` collects the consent request IDs and deletes matching rows from the access-token and refresh-token tables. This is the call that ends OAuth access.

**Hydra login session revocation did not touch tokens.** `RevokeSubjectLoginSession` in the same file only deletes `LoginSession` rows (the "remember me" state at Hydra). What it changed is visible in the last line: a new authorization request now shows both the login prompt and the consent screen. Without it, Hydra could skip login for the next authorization while the user's Hydra login session lasted. Consistent with [[08 - Logout in Hydra]], logout-style session revocation alone leaves tokens alive.

**The JWT survives.** The `analytics-app` access token is a signed JWT. Introspection at Hydra says inactive, but an API that only verifies the signature against Hydra's JWKS still accepts it, with about an hour left. No call to Hydra can change that; only expiry can, or a resource server that introspects or checks a deny-list.

**Speed.** The five identity-side steps took 0.06 s. Emergency termination is not limited by these APIs; it is limited by whether the pipeline calls them at once.

> [!danger] Production-critical: JWT access-token lifetime is your worst-case offboarding time
> For any API that verifies JWT access tokens offline, a revoked user keeps access until `exp`. Keep JWT access tokens short (minutes, not hours), make high-risk APIs introspect (or use opaque tokens), and consider a deny-list keyed on `sub` or `jti` for emergency terminations.

## How it looks in Ory

| What to end | Ory call (v26.2.0) | Notes |
|---|---|---|
| New Kratos logins | `PATCH /admin/identities/{id}` `/state` to `inactive` | Reversible; hides sessions |
| Kratos sessions | `DELETE /admin/identities/{id}/sessions` | Returns 404 if there were none; treat as done |
| A single Kratos session | `DELETE /admin/sessions/{id}` | For targeted revocation |
| Factors and federated links | `DELETE /admin/identities/{id}/credentials/{type}`: `totp`, `lookup_secret` and `webauthn` always; `password`, `oidc` and `saml` (with `?identifier=`) only while another first factor remains; any other type (passkeys, for example) answers "Credentials type ... cannot be deleted" (`deleteIdentityCredentials`) | Keeps a re-enabled identity from using old factors; for undeletable types, delete the identity |
| OAuth grants and their tokens | `DELETE /admin/oauth2/auth/sessions/consent?subject={id}&all=true` (or `&client=` for one app) | Deletes the consents and the access and refresh tokens issued from them |
| Hydra login state | `DELETE /admin/oauth2/auth/sessions/login?subject={id}` | Forces login next time; does not revoke tokens |
| Tokens of OAuth clients the user owned | Delete or rotate those clients (`DELETE /admin/clients/{id}`) | `client_credentials` tokens are not tied to the user's subject ([[06 - Client Credentials]]) |
| Permissions | Delete the user's Keto relation tuples ([[07 - Fine-Grained Permissions with Keto]]) | Otherwise a re-created identity with the same ID would inherit them |
| Everything else | Your own systems | API keys, SSH keys, cloud roles, SaaS accounts |

> [!warning] Trap: Kratos and Hydra do not talk to each other about leavers
> Deleting Kratos sessions does not revoke Hydra tokens, and revoking Hydra consents does not end Kratos sessions. An offboarding that calls only one of them leaves the other side's access alive. The same applies to every app that keeps its own session after an OIDC login ([[09 - Single Logout and Its Limits]]).

All of these are admin APIs without built-in authentication in v26.2.0 ([[10 - Admin APIs and Identity Management]]). The offboarding job needs network access to them and its own credential at the proxy in front of them.

## In the homelab

When the capstone puts Kratos and Hydra in front of Grafana, Airflow and the other tools, offboarding a person means: the Kratos and Hydra calls above, plus each tool's own session (Grafana keeps its own session after an OIDC login) and any API tokens created inside the tools. Write that list down per tool. Running it against the real cluster is an action for you, not something this chapter does.

## Failure modes

| Symptom | Likely cause |
|---|---|
| A leaver's CLI keeps working for weeks | Refresh token not revoked: only Kratos was offboarded |
| A leaver's API calls work for an hour after offboarding | JWT access tokens verified offline; lifetime too long |
| A re-enabled account logs in with the old TOTP | Factors not removed at offboarding |
| Hydra issues new tokens without a login prompt after "revocation" | Only consents revoked, login session still remembered; or only login session revoked and the app holds a refresh token |
| A leaver still has access to one SaaS tool | That tool is not provisioned by SCIM and no one owns its manual checklist |
| A former employee's nightly job still runs | Ownership of scheduled jobs and service credentials not transferred |
| Offboarding script reports failure for users without sessions | Kratos returns 404 from session deletion when there were none |

## Debugging

- **Test with the person's real credentials** (in a test tenant, or with a test user): replay their session token, introspect their access token, try their refresh token, verify their JWT offline. The demo's "After" section is that checklist.
- **List remaining grants**: `GET /admin/oauth2/auth/sessions/consent?subject={id}` in Hydra; `GET /admin/identities/{id}/sessions` in Kratos.
- **Check JWT `exp`** of the last tokens issued to the user to know your worst case.
- **Correlate with audit logs** to prove when each step happened ([[07 - Audit Trails and Identity Events]]).

## When to use which offboarding depth

| Situation | Depth |
|---|---|
| Voluntary leaver, planned date | Full sequence, scheduled for the end of the last day; ownership transfer before |
| Involuntary or hostile termination | Full sequence triggered immediately, before the person is told; rotate shared secrets the same day; deny-list JWTs |
| Suspected account compromise, person still employed | Steps 2, 4, 5 (sessions and tokens) and a credential reset; keep the account enabled for recovery |
| Leave of absence | `state=inactive` only, or plus session revocation; keep factors |
| Contractor end date | Automatic full sequence on the date, from the contract system |

## Key takeaways

- A leaver holds many kinds of access; disabling the account ends only the next login.
- Order matters: block logins, end sessions, remove factors, revoke grants and tokens, then downstream, secrets and ownership, then verify.
- In Hydra v26.2.0, consent revocation deletes access and refresh tokens; login-session revocation only forces a new login.
- Kratos and Hydra must both be called; neither propagates to the other.
- Self-contained JWT access tokens survive revocation until `exp`; keep them short or introspect.
- Verify offboarding with the person's real credentials, and record the evidence.

## Common misconceptions

- **"Revoking the refresh token logs them out everywhere."** It stops new access tokens; existing JWT access tokens keep working until they expire, and app sessions are separate.
- **"Logging the user out of the identity provider revokes their tokens."** In Hydra, login-session revocation does not touch tokens.
- **"Disabled accounts are safe to keep with their factors."** A mistaken re-enable brings everything back.
- **"Offboarding is an identity-provider task."** API keys, SSH keys, SaaS accounts, shared secrets and owned resources live elsewhere.
- **"It takes days, so speed does not matter."** The identity-side steps take under a second; emergencies need them immediately.

## Self-check questions

1. List six kinds of access a leaver may still hold after their account is disabled.
2. Why does the sequence block new logins before deleting sessions?
3. Which Hydra call made both refresh tokens fail, and what does it delete in the database?
4. What did revoking Hydra login sessions change in the output?
5. Why was the `analytics-app` JWT still accepted offline, and what are three ways to limit that window?
6. Why remove the TOTP credential from an identity that is already inactive?

> [!success]- Answers
> 1. Any six of: identity-provider sessions, app sessions, refresh tokens, access tokens (including JWTs), remembered consents, second factors, API keys, OAuth clients they own, SSH keys, cloud credentials, knowledge of shared secrets, SaaS accounts.
> 2. So the person cannot start a new session between the session deletion and the rest of the cleanup.
> 3. `DELETE /admin/oauth2/auth/sessions/consent?subject=...&all=true`. It deletes the consent sessions and the access-token and refresh-token rows whose request IDs belong to those consents (`revokeConsentSession`).
> 4. A new authorization request showed the login prompt (and consent screen) instead of silently reusing a remembered Hydra login.
> 5. It is self-contained: an API that verifies only the signature and `exp` never asks Hydra whether it was revoked. Limit the window with short lifetimes, introspection (or opaque tokens) for sensitive APIs, and a deny-list of `sub` or `jti` for emergency terminations.
> 6. If the identity is re-enabled (rehire, mistake, attacker with admin access), old factors would work again. Removing them forces fresh enrolment.

## Exercises

1. Add a third OAuth client using the `client_credentials` grant owned by Asha (store her ID in the client's metadata). Show that the offboarding above leaves its tokens alive, then add the step that fixes it.
2. Change Hydra's access-token lifetime to five minutes (`ttl.access_token`) and measure the new worst case for the JWT.
3. Add a tiny resource server that verifies JWTs offline and also checks a deny-list file of `sub` values; add Asha to it during offboarding and show her JWT is now rejected.
4. Turn the "After" checks into a separate `verify_offboarding.py` that takes only the identity ID and the tokens, and exits non-zero if anything still works.

## What changed in your mental model?

Before: offboarding is disabling the account. After: it is a sequence across several systems, each holding a different kind of access. Kratos sessions, Hydra consents and Hydra login sessions are separate levers with separate effects, and self-contained JWTs are outside anyone's reach until they expire. The identity-side steps are fast; completeness and verification are the hard parts.

## Can you explain this to a teammate?

Your security lead asks "if we fire someone at 10:00, when do they lose access?" Answer in two minutes using the output: what ends at 10:00:00.06, what lasts until the JWT expires, and what depends on downstream checklists.

## Red-team this design

> Offboarding calls Kratos `DELETE /admin/identities/{id}` and nothing else. Hydra issues JWT access tokens valid for 24 hours and refresh tokens valid for 90 days. Internal APIs verify JWTs offline. Personal API tokens are stored in each app. A weekly job deletes Keto tuples for identities that no longer exist.

What can go wrong?

> [!success]- Discussion
> - **Hydra untouched:** consents and refresh tokens remain; the leaver's CLI refreshes for 90 days, because Hydra does not know the Kratos identity is gone.
> - **24-hour JWTs offline:** even after Hydra is fixed, APIs accept the last token for up to a day.
> - **App API tokens:** each app keeps working tokens; nobody revokes them.
> - **Keto lag:** for up to a week the tuples exist. If an identity is ever re-created with the same ID (imports, restores), it inherits them.
> - **No verification and no audit:** nobody knows any of this happened until an incident.

## Common interview and system-design question

*"Design an offboarding process that removes all access within five minutes."* A strong answer names the triggers (HR, emergency button), the ordered identity-side steps (block login, end sessions, remove factors, revoke OAuth grants and tokens, revoke identity-provider login state), short JWT lifetimes or introspection to bound token survival, downstream deprovisioning via SCIM and APIs with a checklist for the rest, rotation of shared secrets, ownership transfer, and automated verification with an audit trail. Strong candidates mention signals such as CAEP session-revoked events to tell downstream apps immediately ([[07 - Audit Trails and Identity Events]]).

## What to build next

Continue with [[07 - Audit Trails and Identity Events]] to record and broadcast each of these steps. For the machine side of the same problem, see [[13 - Threat Model - API Keys and Service Accounts]].

**Next:** [[07 - Audit Trails and Identity Events]]
