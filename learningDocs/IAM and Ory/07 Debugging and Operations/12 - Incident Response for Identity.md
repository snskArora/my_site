#iam-ory #ops #kratos

# Incident response for identity

> [!abstract] What you will learn
> - Why identity incidents differ from other incidents: every credential is a bearer credential held in several places, the identity system is also your investigation tool, and a restore from backup resurrects revoked access.
> - The response loop from NIST (the US National Institute of Standards and Technology) SP 800-61 Revision 3 (detect, contain, eradicate, recover, learn) applied to identities, sessions, tokens, keys and secrets.
> - Every containment lever in Kratos and Hydra v26.2.0, what each one ends, and what it leaves alive.
> - Playbooks for leaked passwords, a stolen session, a compromised upstream identity provider, leaked secrets and signing keys, secrets found in logs, and revoking a user everywhere.
> - A captured run of three incidents against Kratos: a replayed session token that changes the victim's password, a compromised IdP whose sessions survive removing it, and a "revoke other sessions" hook that protects the attacker.
> - What to prepare before the first incident, in general and in the homelab.

## The problem

At 02:10 Asha writes that she can no longer log in: her password "stopped working". At 02:25 the logs show her account changing its password from an address nobody recognises. Somewhere, Mallory holds something that lets her act as Asha. It could be Asha's password from another site's breach, a copy of her session cookie, a refresh token in a stolen laptop's keychain, or the upstream identity provider itself. Each of those lives in a different place, is ended by a different call, and leaves different evidence.

The pressure in an identity incident pulls in two directions. You want to end Mallory's access immediately, which means revoking things. You also want to know what she did, which means keeping the records that revocation and cleanup tend to destroy. And the identity system you are about to change is the same system you need for investigating. This chapter gives you the levers, the order to pull them in, and playbooks for the incidents that actually happen. [[06 - Offboarding Done Completely]] already covers ending a person's access in the planned case; here the person may be the victim, the attacker may still be active, and the thing to end may not be a person at all.

## What makes identity incidents different

- **Credentials are bearer credentials, held in many places.** A session token, an access token, a refresh token or an API key is the user for as long as it is valid ([[08 - Open Redirects, Fixation, Hijacking and Replay]]). They live in browsers, phones, CLIs, CI systems and other services. You cannot reach those copies; you can only make the server stop accepting them.
- **Changing the password is not containment.** A password change does not end existing sessions or tokens unless something explicitly revokes them. The demo below shows a password change that leaves the attacker's session working.
- **Some credentials cannot be revoked.** A self-contained JWT (JSON Web Token) access token that an API checks offline stays valid until `exp`, whatever you do at the issuer ([[10 - Tokens vs Sessions]]).
- **Two systems, no shared memory.** Kratos sessions and Hydra grants are independent. Revoking one does nothing to the other ([[06 - Offboarding Done Completely]]).
- **The evidence is thin.** Kratos and Hydra emit identity events only as OpenTelemetry span events, admin calls carry no actor, and two important revocations emit no event at all ([[11 - Observability for Identity]]). What you did not collect before the incident does not exist during it.
- **Restore is a security event.** A database restore brings back revoked sessions, deleted users and removed permissions ([[10 - Databases, Migrations and Backups]]). Recovering from an incident by restoring a backup can undo your containment.

## The response loop

NIST SP 800-61 Revision 3 (April 2025) replaced the old four-phase incident life cycle with the six Functions of the Cybersecurity Framework 2.0. Incident response proper is Detect, Respond and Recover; Govern, Identify and Protect are the preparation around it ([NIST SP 800-61r3 §2.1](https://doi.org/10.6028/NIST.SP.800-61r3), Table 1 maps the old phases). Three of its outcomes matter most here. Containment "refers to preventing the expansion of an incident" (RS.MI-01). Eradication "may be necessary to eliminate persistence mechanisms and entry points, such as deleting malware, disabling breached user accounts, and identifying and mitigating all exploited vulnerabilities" (RS.MI-02). And incident data is evidence whose "integrity and provenance are preserved" (RS.AN-07), even when nobody will go to court.

For identity, the loop looks like this:

```mermaid
flowchart TD
    D["Detect<br>events, alerts, a user report"] --> S["Scope<br>which identities, sessions, tokens, clients, keys"]
    S --> P["Preserve<br>export events, logs, session and identity records"]
    P --> C["Contain<br>revoke sessions and grants, block the entry point"]
    C --> E["Eradicate<br>remove persistence: changed credentials, new factors, new clients, leaked secrets"]
    E --> R["Recover<br>let real users back in through a channel the attacker does not control"]
    R --> V["Verify<br>every old credential fails, every legitimate path works"]
    V --> L["Learn<br>missing signals, missing levers, slow steps"]
    L -.-> D
```

**Preserve comes before contain, but only by minutes.** Export what you will need (the identity record with its credential timestamps, the session list with devices, the event stream for the window) and then revoke. Deleting an identity to "contain" it destroys its credentials, sessions and history in one call; disable it instead (`state: inactive`) and delete it when the investigation is closed.

## The levers

Every containment action in Kratos and Hydra v26.2.0, with its scope and what it leaves behind. All are admin API calls without built-in authentication ([[10 - Admin APIs and Identity Management]]); the responder needs a path to them that is itself authenticated and logged.

| Lever | Call | Ends | Leaves alive |
|---|---|---|---|
| Disable an identity | `PATCH /admin/identities/{id}` with `/state` = `inactive` | New logins, and existing Kratos sessions on their next check (`Session.IsActive` requires an active identity, `session/session.go`) | Hydra grants and tokens; app sessions downstream |
| Revoke one Kratos session | `DELETE /admin/sessions/{id}` | That session, cookie and token alike | The identity's other sessions |
| Revoke all Kratos sessions of an identity | `DELETE /admin/identities/{id}/sessions` | Every Kratos session of that identity | Hydra grants; any credential the attacker changed or added |
| Remove a factor or federated link | `DELETE /admin/identities/{id}/credentials/{type}` | TOTP (time-based one-time password), lookup codes and WebAuthn always; password, OIDC (OpenID Connect) and SAML (Security Assertion Markup Language) only while another first factor remains ([[06 - Offboarding Done Completely]]) | Sessions already issued |
| Let the real user reset | `POST /admin/recovery/code` or `/admin/recovery/link` | Nothing by itself; gives the user a way back in | Everything; pair it with session revocation |
| Revoke OAuth grants | `DELETE /admin/oauth2/auth/sessions/consent?subject=…&all=true` (or `&client=`) | Consents and the opaque access and refresh tokens issued from them | JWT access tokens checked offline, until `exp` |
| Revoke Hydra login state | `DELETE /admin/oauth2/auth/sessions/login?subject=…` | Silent re-authorization at Hydra | Every token |
| Kill a client's access tokens | `DELETE /admin/oauth2/tokens?client_id=…` | Access tokens of that client in Hydra's store | Refresh tokens; JWTs checked offline |
| Rotate or delete a client | `PUT` or `DELETE /admin/clients/{id}` | Future use of the leaked client secret; deleting also removes the client's stored tokens (`ON DELETE CASCADE`, [[06 - Client Credentials]]) | After a rotation, every token already issued; after a deletion, JWT access tokens checked offline, until `exp` |
| Remove an upstream IdP | Delete it from `selfservice.methods.oidc.config.providers` and roll out | New logins through that IdP | Every session it already created (demo, part 2) |
| Rotate Kratos `secrets.cookie` | Replace the list ([[08 - Session Loss After Deployment and Other Production Surprises]]) | Every browser session cookie and continuity cookie encrypted with the old secret, and outstanding recovery and verification codes and links, once the old secret is out of the list | Session tokens used by API clients; the session rows themselves |
| Rotate Kratos `secrets.cipher` | Replace the list | Readability of data encrypted with it: the OIDC `state` parameter and the upstream ID, access and refresh tokens stored in OIDC credentials (`selfservice/strategy/oidc/strategy.go`) | Nothing is re-encrypted; old stored tokens become unreadable |
| Rotate Hydra `secrets.system` | New secret first, old kept ([[07 - Hydra JWKS and Key Rotation]]) | Protection of the stored signing keys and sessions by the old secret, once removed | Data encrypted with the old secret fails to decrypt (500s) if you remove it too early |
| Rotate Hydra signing keys | Create a new key, then delete the old one from the set ([[07 - Hydra JWKS and Key Rotation]]) | Trust in tokens signed by the old key, at every verifier that refetches the JWKS (JSON Web Key Set) | Verifiers with long JWKS caches; refreshed tokens carry the old `kid` (ory/hydra#3573) |
| Block at the edge | Gateway or WAF (web application firewall) rule by address, path or header | Traffic you can describe | Anything from addresses you cannot |

> [!warning] Trap: the graceful rotation keeps the leaked secret valid
> The three-deploy rotation from [[08 - Session Loss After Deployment and Other Production Surprises]] exists so that nobody is logged out: the old secret keeps decoding for the waiting period. When the old secret has leaked, that waiting period is the attacker's window. In an incident you may choose the one-step rotation (new secret only), accept that everyone logs in again, and announce it. That is a decision about blast radius, not a mistake.

## Playbooks

Each playbook lists signals, then containment, eradication, recovery and verification. The signals come from [[11 - Observability for Identity]]; they are only as good as what you collected.

### Leaked passwords and credential stuffing

**Signals.** A spike in `code="400"` on `POST /self-service/login`, `LoginFailed` events spread over many identities from few sources (or from many sources with the same user agent), followed by `LoginSucceeded` for some of the targeted identities. Users reporting logins they did not make. Your identifier showing up in a breach corpus.

**Contain.** Block the sources at the edge where you can. For every identity with a `LoginSucceeded` inside the attack window: revoke its Kratos sessions and its Hydra consents. Do not wait to be sure; a revoked session costs one login.

**Eradicate.** Kratos v26.2.0 has no "must change password at next login" flag. The options are to send the user an admin recovery code or link so they set a new password themselves, or to set a new password through the admin API and tell them. Check each affected identity for persistence: a TOTP or WebAuthn factor enrolled during the window, a new linked social login, a changed email trait (credential and trait timestamps are on the identity record). Enable the breached-password check if it is off (`selfservice.methods.password.config.haveibeenpwned_enabled`, on by default in v26.2.0, [[04 - Registration and Login]]).

**Recover and verify.** Old password fails, old sessions fail, the user logs in through the recovery flow. Rate-limit the login endpoint at the edge if the attack continues ([[01 - Threat Model - Password Authentication]]).

### A stolen session or token

**Signals.** The user reports actions they did not take. `SettingsSucceeded` or `IdentityUpdated` for an identity, from a source that does not match its sessions. `SessionChecked` events for one session from two places at once. Do not expect Kratos's session device list to show the thief: it is written only when a session is activated by a login (including refresh and step-up), a registration or a recovery (`SetSessionDeviceInformation`, called from `ActivateSession` in `session/manager_http.go`), and never when an existing token is used. Part 1 of the demo shows the stolen token in use and the device list unchanged.

**Contain.** Revoke the session, and in practice all sessions of the identity: you rarely know which session was copied, and a session copied once may have been copied twice. Revoke the identity's Hydra consents too, because a stolen Kratos session can authorize OAuth clients without a password prompt. For a stolen refresh token, revoking the consent for that client ends it; for a stolen JWT access token, only `exp` ends it unless the API introspects.

**Eradicate.** A fresh stolen session is a privileged session: Kratos lets it change the password and add factors without re-entering the old password until `selfservice.flows.settings.privileged_session_max_age` passes (1 hour by default). Assume Mallory used it. Compare the credential timestamps on the identity with the time of the theft, remove factors you did not expect, and reset the password through recovery. Find out how the session leaked: XSS, cross-site scripting ([[07 - XSS, Clickjacking and CSP]]), a token in a URL or a log ([[06 - Reading Ory Logs and Errors]]), malware on the device.

**Recover and verify.** Every old session token and cookie returns 401, the user's recovery works, the Hydra grant is gone (`invalid_grant` on refresh).

> [!danger] Production-critical: "revoke other sessions" helps whoever changes the password
> Kratos's `revoke_active_sessions` hook revokes every session of the identity **except the one that made the change** (`RevokeSessionsIdentityExcept` in `selfservice/hook/session_destroyer.go`). After a password change in settings, that protects a user who changes their password because someone else knows it. When the attacker holds the session and changes the password, the hook logs the real user out everywhere and keeps the attacker in (demo, part 3). Configure it on settings and recovery anyway, because it is right for the common case, but never treat a password change as containment: containment is an admin revocation of **all** sessions.

### A compromised upstream identity provider

A federated IdP (a customer's Okta, a social login, Keycloak, Polis for SAML) can assert any subject and any email it likes. If it is compromised, every identity linked to it is exposed, and it can also create new identities through registration.

**Signals.** The IdP's operator tells you, or you see `LoginSucceeded` with `SelfServiceSSOProviderUsed` for that provider at unusual times or for unusual identities, or `RegistrationSucceeded` through it for addresses you do not expect.

**Contain.** Remove the provider from Kratos's configuration and roll out, so no new logins arrive through it. Then revoke the sessions it already created: removing the provider does **not** end them (demo, part 2). Kratos has no "revoke by provider" call, but every session records how it was authenticated (`authentication_methods[].provider`), so list active sessions with `GET /admin/sessions?active=true&expand=identity` (paginated) and revoke each one whose methods include that provider. Revoke the affected identities' Hydra consents, which Kratos's revocation does not touch.

**Eradicate.** List identities with an OIDC identifier for that provider (`<provider id>:<subject>`, [[07 - Social Sign-In and Account Linking]]). For each, decide whether it may continue with another method. An identity that only ever used that IdP has no usable password (the demo's Ravi has a password entry, created from the schema's identifier marking, without a hash), so it needs a recovery code or a new provider link. Look for identities registered through the provider during the compromise window (`created_at`), and for factors added to linked identities during it. Rotate the client secret Kratos uses at that IdP. For SAML through Polis, also check which certificate the connection trusts ([[01 - Ory Polis - Enterprise SSO as OAuth]]).

**Recover.** Re-enable the provider only after its operator confirms recovery, ideally with a new client registration and a new client secret, and with a re-verification step for identities that were linked during the window.

### Leaked secrets and signing keys

| What leaked | What an attacker can do with it | Response |
|---|---|---|
| Kratos `secrets.cookie` | Decrypt captured session cookies, which gives the session token inside (`CookieManager` in `driver/registry_default.go`); with a database copy, it is also the key of the HMACs Kratos stores in place of recovery, verification and one-time codes (`persistence/sql/persister_hmac.go`, `persister_code.go`), and six-digit codes are quick to try offline | One-step rotation if cookies or the database may also have been captured; revoke sessions if they were |
| Kratos `secrets.cipher` together with a database copy | Read the upstream ID, access and refresh tokens stored in OIDC credentials | Rotate it, then revoke the upstream tokens at each IdP where possible; the stored copies become unreadable to Kratos too |
| Kratos database copy | Session tokens are stored as they are, so every live session is stolen; password hashes can be cracked offline | Revoke every session of every identity (iterate the admin API), force password resets for weak hashes, rotate the secrets |
| Hydra `secrets.system` with a database copy | Decrypt the stored private signing keys, then mint tokens Hydra's verifiers accept | Rotate `secrets.system` and the signing keys; revoke all consents if tokens could have been minted |
| Hydra signing key | Mint ID and access tokens for any subject and client | New key, delete the old one from the set, make every verifier refetch the JWKS; plan for refresh chains keeping the old `kid` (ory/hydra#3573, fixed only in an Ory Enterprise License build) and force re-login by revoking consents |
| An OAuth client secret | Get tokens as that client (client credentials) or redeem stolen codes | Rotate the secret (`PUT /admin/clients/{id}`), delete its tokens (`DELETE /admin/oauth2/tokens?client_id=`), revoke consents for that client |
| Oathkeeper introspection client secret (from its startup log) | Call introspection as Oathkeeper | Rotate the client secret at Hydra and in Oathkeeper's configuration, then run Oathkeeper at `warn` ([[06 - Reading Ory Logs and Errors]]) |

The refresh caveat deserves one more sentence. After a Hydra signing-key rotation in v26.2.0, every refresh chain that predates the rotation keeps producing tokens whose header names the old key ([ory/hydra#3573](https://github.com/ory/hydra/issues/3573)). Verifiers that select keys by `kid` reject them. In an incident that is acceptable, even useful: revoke the consents and let every user authorize again.

### Secrets found in logs

When a log store turns out to contain credentials ([[11 - Observability for Identity]] lists the known Ory paths):

1. **Restrict access first**, then find out who could read it and since when.
2. **Revoke what is still valid.** Session cookies from `received_cookies`: decrypt nothing, just revoke every session of the identities involved. One-time codes from `message_subject`: recovery and verification codes expire (recovery flows after 1 hour by default), but check whether any were used, by whom, and revoke the sessions they produced. Client secrets from Oathkeeper's startup dump: rotate.
3. **Stop the source** (Fluent Bit filters, log levels, the courier's own level in the Helm chart).
4. **Decide about the stored copies.** Deleting log lines is evidence destruction during an investigation; restricting access and setting an expiry may be the better answer. Record what you decided and why.

### Revoking a user everywhere

The full sequence, and why its order matters, is in [[06 - Offboarding Done Completely]]. In an incident the order changes in one respect: disable and revoke first (block new logins, revoke Kratos sessions, revoke Hydra consents and login state), and only then remove factors, because removal destroys timestamps you may need. After that come the parts no identity provider can reach: application sessions created after an OIDC login ([[09 - Single Logout and Its Limits]]), API keys and personal access tokens inside each application, OAuth clients the user owned, and JWT access tokens until they expire. Keep JWT access-token lifetimes short precisely so that this last item is minutes, not hours.

## Seeing it: three incidents against Kratos

The demo runs Kratos v26.2.0 with a SQLite file, so that its data survives the restarts an incident causes, and a second process, Hydra v26.2.0, as `idp.example.com`, the upstream OpenID Connect provider that Kratos's `generic` OIDC provider trusts. Curl plays the browsers; the IdP's login and consent screens are replaced by direct calls to the IdP's admin API, which is exactly the power a compromised IdP gives its attacker.

The upstream provider in `kratos.yml`, and the two overlay files the incident uses:

```yaml
# kratos.yml (excerpt)
selfservice:
  methods:
    oidc:
      enabled: true
      config:
        providers:
          - id: idp
            provider: generic
            client_id: kratos
            client_secret: u24-demo-idp-client-secret
            issuer_url: http://127.0.0.1:22940/
            mapper_url: file://./idp.jsonnet
            scope: [openid, email]

# idp-removed.yml: the compromised IdP is removed from the provider list
selfservice:
  methods:
    oidc:
      config:
        providers: []

# revoke-on-password-change.yml
selfservice:
  flows:
    settings:
      after:
        password:
          hooks:
            - hook: revoke_active_sessions
```

Kratos is started as `kratos serve -c kratos.yml [-c overlay.yml ...] --dev`, so an incident change is one extra file in the rollout, not an edit of the main configuration. A condensed outline of `run.sh` (134 lines in `demos/07-ops/12-incident-response/`; output handling left out, not runnable as shown):

```bash
# 1. Stolen session
read -r ASHA PHONE <<< "$(register asha@example.com)"                 # phone session
read -r C LAPTOP   <<< "$(login_pw asha@example.com "$PW" -A "$FIREFOX")"
whoami_tok "$LAPTOP" -A "$EVIL" -H 'True-Client-IP: 198.51.100.66'     # Mallory replays it
sessions_of "$ASHA"                                                    # what Kratos recorded
F=$(curl -s -H "X-Session-Token: $LAPTOP" $KP/self-service/settings/api | j 'd["id"]')
curl -H "X-Session-Token: $LAPTOP" -X POST "$KP/self-service/settings?flow=$F" \
  -d '{"method":"password","password":"mallory owns this account now"}'
curl -X DELETE "$KA/admin/identities/$ASHA/sessions"                   # contain
curl -X POST $KA/admin/recovery/code -d '{"identity_id":"'"$ASHA"'","expires_in":"15m"}'
# 2. Compromised IdP
oidc_login "$RAVI_JAR" ravi-at-idp ravi@example.com                    # Ravi
oidc_login "$MAL_JAR"  ravi-at-idp ravi@example.com                    # Mallory, via the IdP
start_kratos idp-removed.yml
curl -s "$KA/admin/sessions?active=true&expand=identity"               # filter provider == idp
curl -X DELETE "$KA/admin/sessions/$SID"                               # for each one
# 3. Part 1 again with revoke-on-password-change.yml
```

`oidc_login` does what a browser would: it creates a Kratos browser login flow, submits `method=oidc, provider=idp` with the CSRF (cross-site request forgery) token, follows Kratos's `redirect_browser_to` to the IdP (with PKCE, Proof Key for Code Exchange, which Kratos adds on its own), accepts login and consent at the IdP's admin API with the given subject and email claim, and follows the redirects back to Kratos's callback until Kratos sends the browser to the app.

Output (Kratos built from the v26.2.0 tag with SQLite support, reporting `master`; Hydra v26.2.0; captured 2026-11-29). Two consecutive runs were identical except for identity and session IDs and the timestamps in the evidence line, which are random or time-dependent:

```text
kratos master (SQLite file), upstream IdP: hydra v26.2.0

== 1. Stolen session: Mallory replays Asha's session token, then changes her password
  Asha registers on her phone: identity 85d44ac2..., phone session token ory_st...
  Asha logs in on her laptop: HTTP 200, laptop session token ory_st...
  Mallory replays the laptop token from her own machine: whoami HTTP 200
  What Kratos recorded about Asha's sessions:
    session 41731f9b... active=True device ip=127.0.0.1:<port> ua=Mozilla/5.0 (X11; Linux x86_64; rv:140.0
    session 7003d6ca... active=True device ip=127.0.0.1:<port> ua=Mozilla/5.0 (Linux; Android 16; Pixel 9)
  Mallory changes the password with the stolen token: HTTP 200
  Asha logs in with her password: HTTP 400
  still valid after the password change: laptop token HTTP 200, phone token HTTP 200
  evidence, from the identity: identity created 16:01:50.469, password credential updated 16:01:50.584
  contain: DELETE /admin/identities/{id}/sessions HTTP 204
  after containment: laptop token HTTP 401, phone token HTTP 401
  recover: POST /admin/recovery/code -> code of 6 digits, link to http://127.0.0.1:22939/recovery, valid 15m

== 2. Compromised upstream IdP: idp.example.com can assert any subject
  Ravi signs in through the IdP: signed in, redirected to the app
  Mallory, controlling the IdP, asserts Ravi's subject from her browser: signed in, redirected to the app
  Mallory's Kratos session belongs to: ravi@example.com via oidc:idp
  provider removed from the configuration, Kratos restarted
  existing sessions: Ravi HTTP 200, Mallory HTTP 200
  a new login through the IdP: HTTP 404: OpenID Connect Provider "idp" is unknown or has not been configured
  sessions whose authentication used provider idp:
    082c7cad... ravi@example.com -> DELETE /admin/sessions/{id} HTTP 204
    819a79a3... ravi@example.com -> DELETE /admin/sessions/{id} HTTP 204
  after revocation: Ravi HTTP 401, Mallory HTTP 401
  identities still linked to the IdP (for follow-up):
    2bfcfd4f... ravi@example.com oidc identifiers=['idp:ravi-at-idp'], password entry with a hash: False

== 3. The same stolen-session attack with revoke_active_sessions after a password change
  Mallory changes the password with the stolen laptop token: HTTP 200
  after the hook: laptop token (Mallory's copy) HTTP 200, Asha's phone token HTTP 401
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

**Part 1, the replay is invisible.** Mallory's `whoami` with Asha's laptop token, from another user agent and with a forged client address, returned 200. Kratos's record of Asha's sessions afterwards shows exactly the two devices that existed before: the phone that registered and the laptop that logged in. Device information is written when a session is activated, not when it is used, so the session list cannot tell you that a token was stolen. The signals for this incident must come from somewhere else: `SessionChecked` events with their `ClientIP`, your edge's logs, or the user.

**Part 1, the password change is not containment.** With the stolen token, Mallory changed the password through an ordinary settings flow (200): the session was minutes old, inside the 1-hour privileged window, so Kratos asked for no old password. Asha's password then failed (400). Both of Asha's sessions, including the one Mallory holds, were still valid afterwards. The only evidence on the identity record is the password credential's `updated_at`, about 0.1 s after the identity's creation in this fast run; in a real incident it is the time to compare with the suspected theft, together with the `SettingsSucceeded` event if you export events.

**Part 1, containment and recovery.** One admin call revoked both sessions (204, then 401 for both tokens). The admin recovery code (six digits, 15 minutes, with a link to the recovery UI) is how Asha gets back in without knowing the password Mallory set. Deliver it through a channel Mallory does not control: the code is returned to the admin, not mailed.

**Part 2, a compromised IdP logs in as anyone.** The IdP asserted Ravi's subject for Mallory's browser, and Kratos gave her a session for Ravi's identity, authenticated by `oidc:idp`. Kratos has no way to tell that this assertion is false: it verified the IdP's signature, which is exactly what a compromised IdP can still produce.

**Part 2, removing the provider stops only new logins.** After the overlay removed `idp` and Kratos restarted, a new login through it failed with 404 "OpenID Connect Provider "idp" is unknown or has not been configured", but Ravi's and Mallory's existing sessions both still returned 200. A session is a database row; it does not check whether the method that created it is still configured. Listing active sessions and filtering on `authentication_methods[].provider` found both, and revoking each ended them. The follow-up list shows Ravi's identity with its OIDC identifier `idp:ravi-at-idp` and a password entry without a hash: Ravi has no other way in until he gets a recovery code or a new provider.

**Part 3, the hook protects the attacker.** With `revoke_active_sessions` on password changes, Mallory's password change with the stolen laptop token revoked Asha's phone session (401) and kept the laptop session, Mallory's copy, alive (200). The same hook would have been correct if Asha had changed her password because Mallory knew it. Which is why containment is always an admin revocation of every session, and the hook is only a default for the common case.

## How it looks in Ory

| Incident need | Kratos and Hydra v26.2.0 | Gap to fill |
|---|---|---|
| Know where a session is used | Device recorded at activation only | Edge logs; `SessionChecked` events with a trustworthy client IP ([[11 - Observability for Identity]]) |
| Revoke all sessions created through one IdP | No such call; sessions record `authentication_methods[].provider` | A script over `GET /admin/sessions` (the demo's filter) |
| Revoke every session of every identity | No such call | Iterate identities with the admin API, or rotate `secrets.cookie` for browser sessions plus revoke API sessions |
| Force a password reset | No flag | Admin recovery code or link, or set a new password via the admin API |
| Admin actions with an actor | No authentication, no actor | The authenticating proxy in front of the admin APIs ([[12 - Threat Model - Privileged and Admin Users]]) |
| Tell downstream apps | Back-channel logout from Hydra for OIDC clients ([[08 - Logout in Hydra]]); no CAEP (Continuous Access Evaluation Profile) or Shared Signals | Your own signalling ([[07 - Audit Trails and Identity Events]]) |
| End JWT access tokens now | Not possible | Short lifetimes, introspection for high-risk APIs |
| Re-sign refreshed tokens after key rotation | Refreshed tokens keep the old `kid` | Revoke consents after a key rotation |

> [!info] Standard versus implementation
> The response loop and its vocabulary come from NIST SP 800-61r3. Token revocation semantics come from RFC 7009 and introspection from RFC 7662 ([[09 - Introspection and Revocation]]). The device list behaviour, the `revoke_active_sessions` semantics, the missing "revoke by provider" call and the surviving sessions after a provider is removed are Ory Kratos v26.2.0 behaviour, read from the source and captured above.

## In the homelab

Nothing runs Ory in the homelab yet, so this is preparation for the capstone ([[13 - Operating Identity in the Homelab]]), written as things to have before the first incident:

- **A responder's path to the admin APIs** that does not exist for anyone else: for example a `kubectl port-forward` to the admin services with your own kubeconfig, never a public route. Write the exact commands into the runbook.
- **The scripts from this chapter**, adapted: revoke all sessions of an identity, revoke all sessions created through a provider, revoke a subject's Hydra consents, rotate a client secret. Test them on the [[Lab 00 - Environment Setup]] cluster, not first during an incident.
- **Secrets you can rotate in one step**: `secrets.cookie`, `secrets.cipher`, `secrets.system` and the OAuth client secrets in one Kubernetes Secret per service, provided by you (not generated by the Helm chart, [[09 - Running Ory on Kubernetes]]), with the current values backed up together with the database ([[10 - Databases, Migrations and Backups]]).
- **Evidence that outlives the incident.** VictoriaLogs keeps 14 days and has no backups today; if identity events go there, an incident found late has no evidence. The retention decision from [[11 - Observability for Identity]] is also an incident-response decision.
- **An alert that wakes you.** The lab has no alerting yet (`todo.md`). Until it does, every playbook above starts with a user report.
- **Grafana and Airflow keep their own sessions** after an OIDC login. Revoking a user in Kratos and Hydra does not log them out of those tools; list how to end each tool's sessions.

If you ever run identity for an organisation in India, incident reporting duties may apply: the CERT-In directions of 28 April 2022 require covered entities to report the incidents listed in their Annexure I, which include "Identity Theft, spoofing and phishing attacks" and "Unauthorised access of IT systems/data", "within 6 hours of noticing such incidents" ([CERT-In Directions under section 70B(6)](https://www.cert-in.org.in/PDF/CERT-In_Directions_70B_28.04.2022.pdf), paragraph (ii)). Whether they apply to you is a legal question; [[09 - India Context for Identity Systems]] covers the context.

## Failure modes

| Symptom | Likely cause |
|---|---|
| The attacker is still active after the user changed their password | Password change does not revoke sessions; or `revoke_active_sessions` kept the attacker's session |
| Sessions from a compromised IdP still work after it was removed | Removing a provider stops new logins only |
| The user is locked out after containment | Their only factor was the removed IdP or a factor you deleted; send a recovery code |
| An API still accepts the attacker's token after all revocations | JWT access token validated offline; wait for `exp` or make the API introspect |
| OAuth clients keep working after Kratos sessions were revoked | Hydra consents not revoked |
| Revoked sessions are back the next morning | Someone restored a backup taken before the revocation |
| Nobody can say who made an admin change during the incident | Admin API reachable without an authenticating, logging proxy |
| Everyone was logged out during a secret rotation | One-step rotation, intended or not ([[08 - Session Loss After Deployment and Other Production Surprises]]) |
| Tokens from refresh fail everywhere after a key rotation | Refreshed tokens keep the old `kid` (ory/hydra#3573) |
| The investigation has no events for the first days | Events kept only in a short-retention store, or sampled ([[11 - Observability for Identity]]) |

## Debugging

Verification is the debugging of incident response: assume each step failed until you have seen it work.

1. **Test every credential you know about after containment**: each session token or cookie with `whoami`, each refresh token at `/oauth2/token`, each opaque access token at introspection, each client secret with a client-credentials request. Expect 401, `invalid_grant`, `active=false` and `invalid_client`.
2. **Test the legitimate path** too: the user's recovery code works, the re-enabled provider logs in, other users are unaffected.
3. **Re-list after a delay.** Sessions created between your listing and your revocation are not covered. List again after containment, and again after the provider is gone.
4. **Compare timestamps**: identity `updated_at`, credential `created_at` and `updated_at`, session `authenticated_at`, against the incident window.
5. **Keep a timeline as you go**: every command, its output and the time. It is the evidence of what you did, and the input to the lessons learned.

## When to use which lever

| Incident | First action | Then |
|---|---|---|
| One user's password leaked, no sign of use | Recovery code to the user | Revoke sessions if any login happened from unknown sources |
| Password used by the attacker | Revoke all Kratos sessions and Hydra consents of the identity | Check for added factors, recovery code |
| Session or token stolen | Revoke all sessions and consents of the identity | Find the leak (XSS, logs, device), check settings changes |
| Upstream IdP compromised | Remove the provider and roll out | Revoke its sessions by provider, review linked and newly registered identities |
| Kratos database copied | Revoke all sessions everywhere | Rotate secrets, force password resets, notify users |
| Hydra signing key or `secrets.system` leaked | Rotate the key and the secret | Revoke all consents, make verifiers refetch the JWKS |
| OAuth client secret leaked | Rotate the secret | Delete its tokens, revoke consents for the client |
| Credentials found in logs | Restrict log access | Revoke or rotate what is still valid, stop the source |
| Insider or admin path abused | Cut the admin path (network policy, proxy) | Treat every admin change in the window as suspect; [[12 - Threat Model - Privileged and Admin Users]] |

## Key takeaways

- Identity credentials are bearer credentials held in many places; containment means making the server reject them, everywhere they are checked.
- Preserve evidence for minutes, then contain. Disable identities instead of deleting them during an investigation.
- A password change is not containment. Kratos's `revoke_active_sessions` keeps the session that made the change, which may be the attacker's.
- Kratos records a session's device only when the session is activated (login, registration, recovery), so a replayed token leaves no device trace.
- Removing an upstream IdP stops new logins only; revoke its existing sessions by filtering on `authentication_methods[].provider`.
- Kratos and Hydra must both be addressed, and JWT access tokens survive until `exp`.
- Secret rotation in an incident may need to be one-step, trading a global logout for closing the leaked secret's window.

## Common misconceptions

- **"Reset the password and the account is safe."** Existing sessions and tokens keep working.
- **"Kratos's session list shows where a session is used."** It shows where it was created or refreshed.
- **"Disabling the IdP logs out its users."** Their sessions are rows in Kratos's database and stay valid.
- **"Revoking at the identity provider revokes everywhere."** Hydra grants, application sessions, API keys and offline-checked JWTs each need their own step.
- **"Restoring yesterday's backup is a clean recovery."** It also restores yesterday's revoked sessions and the attacker's access.
- **"Rotate secrets gracefully, always."** The graceful rotation keeps a leaked secret valid for the waiting period.

## Self-check questions

1. In part 1, why did Kratos's session list not show Mallory, and what would?
2. Why did Asha's password change in part 1 leave Mallory in, and why did the hook in part 3 not fix it?
3. After removing the compromised provider in part 2, why did both sessions still work, and how did the demo find them?
4. What does `PATCH /admin/identities/{id}` with `state: inactive` end, and what does it leave alive?
5. A Hydra signing key has leaked. List the steps and the v26.2.0 caveat that affects refresh tokens.
6. Why might you choose a one-step rotation of `secrets.cookie` in an incident, and what does it cost?

> [!success]- Answers
> 1. Kratos writes device information when a session is activated (login, refresh, step-up), not when an existing session token is used, so the replay changed nothing in the session record. `SessionChecked` span events carry the client address of each check (as trustworthy as the edge's header handling), and the edge's own access logs show the second user agent and address.
> 2. A settings-flow password change does not revoke any session unless a hook does. The `revoke_active_sessions` hook revokes every session except the current one, and the current one was Mallory's stolen token, so it logged Asha's phone out and kept Mallory in. Containment requires an admin revocation of all sessions.
> 3. Sessions are database rows; Kratos does not re-check whether the method that created them is still configured. The demo listed active sessions with the identity expanded and selected those whose `authentication_methods` contained `provider: idp`, then revoked each with `DELETE /admin/sessions/{id}`.
> 4. It blocks new logins and makes existing Kratos sessions inactive on their next check, because a session is active only if its identity is. It leaves Hydra consents, refresh tokens and opaque access tokens, offline-checked JWTs, and application sessions alive.
> 5. Create a new signing key, delete the leaked one from the key set, make every verifier refetch the JWKS (or wait out its cache), and revoke consents if tokens may have been minted. In v26.2.0, refresh chains that started before the rotation keep putting the old `kid` in new tokens (ory/hydra#3573), so verifiers reject them; revoking consents and forcing re-authorization handles that too.
> 6. Because the graceful three-deploy rotation keeps the old secret valid for the waiting period, which is the attacker's window if the secret leaked. The cost is that every browser session cookie stops working and every user logs in again; API session tokens are not affected and need revocation if they may be stolen.

## Exercises

1. Extend part 1 of the demo with a TOTP enrolment by Mallory using the stolen session, then write the eradication step that finds and removes it by comparing credential timestamps with the incident window.
2. Write a script that revokes every session of every identity through the admin API with pagination, run it against the demo's Kratos with 500 identities, and measure how long it takes.
3. Add a Hydra OAuth client to part 2: Mallory, logged in through the compromised IdP, authorizes it and gets a refresh token. Extend containment until the refresh token fails, and record which call ended it.
4. Run part 1 with tracing to the bridge from [[11 - Observability for Identity]] and find the events that would have detected the theft. Which field would you alert on, and how trustworthy is it in your edge configuration?
5. Write the one-page runbook for "upstream IdP compromised" for your own setup: who decides, which commands, which communication, which verification. Time a dry run.

## What changed in your mental model?

Before: an account compromise is fixed by resetting the password, and disabling the bad identity provider closes the door. After: the attacker's foothold is whatever credential the server still accepts, and a password change, a disabled provider and even a "revoke other sessions" hook can leave it in place. Response is a loop of scoping, preserving, revoking everywhere the credential is checked, removing persistence, and verifying each step by trying the old credentials. The quality of that loop is decided before the incident, by which signals you collect and which levers you have scripted.

## Can you explain this to a teammate?

A teammate says: "Asha's account was hijacked, but she has changed her password and we turned on revoke-other-sessions, so we are fine." In two minutes, using parts 1 and 3 of the demo, explain why that may leave the attacker in, what containment actually is, and what you would check on Asha's identity record afterwards.

## Red-team this design

> The team's identity incident runbook: (1) ask the user to change their password; (2) if an upstream IdP is involved, set its `enabled` flag to false in Kratos's configuration; (3) to be safe, restore the Kratos database from last night's backup; (4) delete the affected identity so the attacker cannot use it; (5) rotate `secrets.cookie` with the standard three-deploy procedure; (6) close the ticket once the user confirms they can log in. Admin calls are made with curl from the on-call engineer's laptop over a public route to the admin API "protected by an obscure path".

What can go wrong?

> [!success]- Discussion
> - **Password change first:** existing sessions and tokens survive it; with `revoke_active_sessions`, the attacker's session can be the one that survives.
> - **Disabling the IdP:** stops new logins only; sessions it created stay valid until revoked by provider.
> - **Restoring last night's backup:** resurrects sessions and tokens revoked since then, and any attacker access that existed at backup time, and destroys evidence of what happened today.
> - **Deleting the identity:** destroys credential timestamps, sessions and the link to events, while doing nothing to Hydra grants or downstream app sessions. Disable it during the investigation.
> - **Three-deploy rotation:** keeps the leaked secret valid for the waiting period. Rotate in one step if the secret leaked.
> - **Closing when the user can log in:** verifies the legitimate path only. Every old credential must be tested and fail.
> - **Public admin route with an obscure path:** the admin API has no authentication, so anyone who finds the path is an admin, and nothing records who acted during the incident.
> - **Missing entirely:** Hydra consent revocation, evidence preservation, checking for added factors, and JWT access-token expiry.

## Common interview and system-design question

*"A user's session was hijacked in your system. Walk me through your response."* A strong answer scopes first (which sessions, which tokens, which clients, since when), preserves the identity and session records and the event stream, then contains by revoking every session of the identity and every OAuth grant, not by changing the password. It looks for persistence created with the stolen session (password change, new factors, new linked logins, OAuth authorizations) and removes it, recovers the user through a channel the attacker does not control, and verifies by trying every old credential. It names the limits: JWT access tokens until `exp`, application sessions downstream, backups that resurrect revoked state. With Ory, strong candidates mention that Kratos's device list does not show token reuse, that `revoke_active_sessions` keeps the current session, and that Kratos and Hydra must be revoked separately.

## What to build next

Do exercise 5 for the homelab's planned setup, then script the three containment calls (all sessions of an identity, all sessions of a provider, all consents of a subject) and keep them next to the runbook. Then read [[00 - How These Threat Models Work]]: Module 08's threat models turn each of these incidents into the attack vectors, controls and detection signals you design for in advance.

**Next:** [[00 - How These Threat Models Work]]
