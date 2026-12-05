#iam-ory #protocols #kratos

# Audit trails and identity events

> [!abstract] What you will learn
> - What an identity audit trail must answer (who did what, to whom, when, from where, with what result) and how it differs from debug logs and metrics.
> - The events worth recording across the lifecycle: registration, login success and failure, factor changes, admin changes, session revocation, deletion.
> - Where Ory Kratos v26.2.0 actually records identity events: JSON log lines and OpenTelemetry (OTel) span events, not a dedicated audit log, captured against a real instance with Jaeger.
> - The gaps that matter: no event for admin session revocation, no actor for admin API calls, and a client IP taken from request headers without a proxy check.
> - How to normalise those sources into audit records you can query and keep.
> - How identity events travel between organisations: Security Event Tokens (SET, RFC 8417), the OpenID Shared Signals Framework (SSF), CAEP (Continuous Access Evaluation Profile) and SCIM events (RFC 9967).

## The problem

Every chapter in this sub-module ended with "and record it". When Asha's access is questioned six months later, someone will ask: when was she created, by whom, what changed when she moved, when were her sessions revoked, and did anyone log in as her after that? When Mallory guesses passwords, someone will ask which accounts were targeted and from where. A regulator or auditor will ask whether offboarding happened within the policy window ([[06 - Offboarding Done Completely]]).

Those questions need an audit trail: a durable, queryable, tamper-evident record of security-relevant actions. Debug logs are not one. They change format between versions, mix noise with signal, are rotated after days, and often miss the one field you need (the actor). This chapter looks at what Kratos actually emits, what is missing, and how to build a trail from it. Then it looks outward, at how identity events are shared with other systems in near real time ([[02 - Authentication, Authorization and Auditing]] covers the basics of the third "A").

## What an audit record needs

| Field | Question | Example |
|---|---|---|
| Time | When? | `2026-11-29T10:16:27Z`, from a synchronised clock |
| Event type | What happened? | `LoginFailed`, `IdentityUpdated`, `SessionRevoked` |
| Actor | Who did it? | Asha herself, Ravi through the admin API, an automated lifecycle job, or "unauthenticated" |
| Subject | To whom? | Asha's identity ID |
| Outcome | Did it work? | success, failure, and the reason |
| Source | From where? | Client IP *as seen by a trusted proxy*, user agent, request ID |
| Correlation | What else belongs to it? | Trace ID, flow ID, session ID |
| Change | What changed? | Before and after values for admin changes, minus secrets |

Properties of the trail as a whole: append-only (writers cannot edit history), retained for the period policy requires, protected from the people it audits (Ravi should not be able to delete the record of Ravi's change), and free of secrets (no passwords, tokens or full session cookies).

### Events worth recording

| Lifecycle stage | Events |
|---|---|
| Joiner | Identity created (by whom: self-service, admin, SCIM receiver), verification completed |
| Authentication | Login succeeded, login failed (with the identifier tried), MFA challenge failed, account locked |
| Credentials | Password changed or reset, factor enrolled or removed, recovery used |
| Mover | Traits or admin metadata changed (before and after), group membership changed |
| Sessions | Session issued, refreshed, revoked (by the user or an admin) |
| Leaver | Identity disabled, sessions revoked, factors removed, tokens revoked, identity deleted |
| Admin | Every admin API call, with the calling principal |

## Seeing it: what Kratos records

The demo runs Kratos v26.2.0 with JSON logs at `info` level and OTel tracing exported over OTLP (the OpenTelemetry protocol) to Jaeger v2, a tracing backend:

```yaml
log:
  level: info
  format: json
  leak_sensitive_values: false
tracing:
  provider: otel
  service_name: kratos
  providers:
    otlp:
      server_url: 127.0.0.1:20853
      insecure: true
      sampling:
        sampling_ratio: 1
```

`audit.py` (Python 3.13, standard library) generates activity, then reads both sources:

1. Asha registers; Mallory guesses her password once; Asha logs in. Both login requests carry `X-Forwarded-For: 203.0.113.7`, set by the script, to see what Kratos does with the header.
2. Ravi's script, through the admin API, moves her to Treasury, revokes her sessions and deletes her.
3. It prints the relevant JSON log lines, then queries Jaeger's API (`/api/v3/traces?query.service_name=kratos&...`) and prints every span event.
4. It normalises the important events into the audit record shape above.
5. It writes the admin session revocation as a CAEP session-revoked SET payload.

`run.sh` starts Jaeger (`docker.io/jaegertracing/jaeger:2.23.0`, OTLP/HTTP on 127.0.0.1:20853, query API on 20854) with the `docker` CLI (rootless Podman users set `DOCKER_HOST` to the Podman socket), starts Kratos on 20850 and 20851, runs `audit.py`, and removes the container on exit.

Output (Kratos built from the v26.2.0 tag, Jaeger 2.23.0, Python 3.13.5, captured 2026-11-29; a second run differed only in random IDs, trace IDs, ephemeral client ports, timestamps and the SET's `jti`):

```text
== 1. Activity
  Asha registers                      -> 200
  Mallory guesses Asha's password     -> 400
  Asha logs in                        -> 200
  Ravi's script moves her to Treasury -> 200 (admin API)
  Ravi's script revokes her sessions  -> 204 (admin API)
  Ravi's script deletes her identity  -> 204 (admin API)

== 2. What the JSON log says (info level, default settings)
  {"level": "info", "msg": "A new identity has registered using self-service registration.", "audience": "application", "identity_id": "72e13958-2f92-4d37-88e0-e8261414fc24", "request": "POST /self-service/registration from 127.0.0.1:52478"}
  {"level": "info", "msg": "Encountered self-service login error.", "audience": "application", "request": "POST /self-service/login from 127.0.0.1:52496"}
  {"level": "info", "msg": "Identity authenticated successfully and was issued an Ory Kratos Session Token.", "audience": "application", "identity_id": "72e13958-2f92-4d37-88e0-e8261414fc24", "session_id": "efa22e7e-be58-46c6-ad67-137ea3ec2b71", "request": "POST /self-service/login from 127.0.0.1:52516"}

== 3. What the span events say (exported over OTLP to Jaeger)
  RegistrationInitiated  span=GET /self-service/registration/api           {"ClientIP": "127.0.0.1:52476", "FlowID": "daa41e49-3900-4e72-9f4b-3f06eb56921d", "SelfServiceFlowType": "api"}
  IdentityCreated        span=persistence.sql.CreateIdentities             {"ClientIP": "127.0.0.1:52478", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24", "SelfServiceFlowName": "registration", "SelfServiceStrategyUsed": "registration"}
  RegistrationSucceeded  span=HookExecutor.PostRegistrationHook            {"ClientIP": "127.0.0.1:52478", "FlowID": "daa41e49-3900-4e72-9f4b-3f06eb56921d", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24", "SelfServiceFlowName": "registration", "SelfServiceFlowType": "api", "SelfServiceMethodUsed": "password", "SelfServiceSSOProviderUsed": "", "SelfServiceStrategyUsed": "registration"}
  SessionIssued          span=persistence.sql.UpsertSession                {"ClientIP": "127.0.0.1:52478", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24", "SelfServiceFlowName": "registration", "SelfServiceStrategyUsed": "registration", "SessionAAL": "aal1", "SessionID": "51eecb34-9eb3-4c82-bf95-7b899f711284"}
  LoginSucceeded         span=selfservice.hook.SessionIssuer.ExecutePostRegistrationPostPersistHook {"ClientIP": "127.0.0.1:52478", "FlowID": "daa41e49-3900-4e72-9f4b-3f06eb56921d", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24", "LoginRequestedAAL": "", "LoginRequestedPrivilegedSession": false, "SelfServiceFlowName": "registration", "SelfServiceFlowType": "api", "SelfServiceMethodUsed": "", "SelfServiceSSOProviderUsed": "", "SelfServiceStrategyUsed": "registration", "SessionID": "51eecb34-9eb3-4c82-bf95-7b899f711284"}
  LoginInitiated         span=selfservice.flow.login.createNativeLoginFlow {"ClientIP": "127.0.0.1:52490", "FlowID": "cc8ca3a1-3576-46ed-b723-f5e826f40407", "FlowRefresh": false, "FlowRequestedAAL": "aal1", "SelfServiceFlowType": "api"}
  LoginFailed            span=selfservice.flow.login.ErrorHandler.WriteFlowError {"ClientIP": "203.0.113.7", "ErrorReason": "the provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number", "FlowID": "cc8ca3a1-3576-46ed-b723-f5e826f40407", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24", "LoginRequestedAAL": "aal1", "LoginRequestedPrivilegedSession": false, "Reason": "the provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number", "SelfServiceFlowName": "login", "SelfServiceFlowType": "api", "SelfServiceMethodUsed": "password", "SelfServiceStrategyUsed": "login"}
  LoginInitiated         span=selfservice.flow.login.createNativeLoginFlow {"ClientIP": "127.0.0.1:52506", "FlowID": "f8d06912-c307-434d-a60d-b15ad168a33e", "FlowRefresh": false, "FlowRequestedAAL": "aal1", "SelfServiceFlowType": "api"}
  SessionIssued          span=persistence.sql.UpsertSession                {"ClientIP": "203.0.113.7", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24", "SelfServiceFlowName": "login", "SelfServiceStrategyUsed": "login", "SessionAAL": "aal1", "SessionID": "efa22e7e-be58-46c6-ad67-137ea3ec2b71"}
  LoginSucceeded         span=HookExecutor.PostLoginHook                   {"ClientIP": "203.0.113.7", "FlowID": "f8d06912-c307-434d-a60d-b15ad168a33e", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24", "LoginRequestedAAL": "aal1", "LoginRequestedPrivilegedSession": false, "SelfServiceFlowName": "login", "SelfServiceFlowType": "api", "SelfServiceMethodUsed": "password", "SelfServiceSSOProviderUsed": "", "SelfServiceStrategyUsed": "login", "SessionID": "efa22e7e-be58-46c6-ad67-137ea3ec2b71"}
  IdentityUpdated        span=persistence.sql.UpdateIdentity               {"ClientIP": "127.0.0.1:55020", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24"}
  IdentityDeleted        span=persistence.sql.DeleteIdentity               {"ClientIP": "127.0.0.1:55042", "IdentityID": "72e13958-2f92-4d37-88e0-e8261414fc24"}

== 4. One normalized audit record per event
  {"time": "2026-11-29T10:16:27Z", "event": "RegistrationSucceeded", "actor": "72e13958-2f92-4d37-88e0-e8261414fc24", "subject": "72e13958-2f92-4d37-88e0-e8261414fc24", "outcome": "success", "client_ip": "127.0.0.1:52478", "method": "password", "trace_id": "3d6ad39fd6098bb4aa7baf89bf836286"}
  {"time": "2026-11-29T10:16:27Z", "event": "LoginFailed", "actor": "unauthenticated", "subject": "72e13958-2f92-4d37-88e0-e8261414fc24", "outcome": "failure", "client_ip": "203.0.113.7", "method": "password", "reason": "the provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number", "trace_id": "2a404c69a95eea8a3103086326e60440"}
  {"time": "2026-11-29T10:16:28Z", "event": "LoginSucceeded", "actor": "72e13958-2f92-4d37-88e0-e8261414fc24", "subject": "72e13958-2f92-4d37-88e0-e8261414fc24", "outcome": "success", "client_ip": "203.0.113.7", "method": "password", "trace_id": "0199972efb80ca41f9e71746e91754f8"}
  {"time": "2026-11-29T10:16:28Z", "event": "IdentityUpdated", "actor": "admin-api (unauthenticated)", "subject": "72e13958-2f92-4d37-88e0-e8261414fc24", "outcome": "success", "client_ip": "127.0.0.1:55020", "trace_id": "89aec501e774cf49bc0e47dd1ff8cfc9"}
  {"time": "2026-11-29T10:16:28Z", "event": "IdentityDeleted", "actor": "admin-api (unauthenticated)", "subject": "72e13958-2f92-4d37-88e0-e8261414fc24", "outcome": "success", "client_ip": "127.0.0.1:55042", "trace_id": "9394c301fac7d4cf118469d4a108c2a4"}

== 5. Admin session revocation as a Security Event Token payload (CAEP session-revoked), unsigned
  (Kratos emitted no span event for DELETE /admin/identities/{id}/sessions, so the record comes from the caller)
{
  "iss": "https://auth.example.com/",
  "jti": "95f84d96-3f41-4a21-9395-3bd70f4cbb11",
  "iat": 1795947395,
  "aud": "https://app.example.com/",
  "sub_id": {
    "format": "opaque",
    "id": "72e13958-2f92-4d37-88e0-e8261414fc24"
  },
  "events": {
    "https://schemas.openid.net/secevent/caep/event-type/session-revoked": {
      "event_timestamp": 1795947388,
      "initiating_entity": "admin",
      "reason_admin": {
        "en": "Offboarding"
      }
    }
  }
}
```

### Reading the output

**The JSON log is thin.** Three `info` lines for six actions. The failed login names no identity and no identifier ("Encountered self-service login error."), and the admin update, session revocation and deletion produced no `info` line at all. The `request` field shows the TCP peer (`127.0.0.1:...`), not the forwarded address. Every line has `"audience": "application"`; none has `"audience": "audit"`.

**There is an audit logger, but nothing uses it.** Kratos's registry defines `Audit()`, which returns the logger `WithField("audience", "audit")` (`driver/registry_default.go`), and no code in v26.2.0 calls it. Do not plan an audit pipeline around filtering for `audience=audit`.

**Span events are the real event stream.** Kratos defines its identity events as OTel span events in `x/events/events.go` (`RegistrationSucceeded`, `LoginFailed`, `IdentityUpdated`, `IdentityDeleted`, `SessionRevoked` and others, 28 in total) and attaches them to the trace of the request. With tracing exported, the failed login carries the identity ID and the reason, and the admin update and deletion are recorded. Each event has a trace ID that links it to the HTTP request and database spans around it.

**Admin session revocation left no event.** `SessionRevoked` is emitted only from the self-service logout handler (`selfservice/flow/logout/handler.go`, two call sites). `DELETE /admin/identities/{id}/sessions` produced nothing, in the logs or the traces. Offboarding's most important step must therefore be recorded by the caller, which is what section 5 does.

**The client IP comes from request headers.** Both logins show `ClientIP: 203.0.113.7`, the value the script put in `X-Forwarded-For`. Kratos's `ClientIP` function (`oryx/httpx/client_info.go`) takes, in order, `True-Client-IP`, `Cf-Connecting-IP`, `X-Real-IP`, then `X-Forwarded-For`, and only falls back to the TCP peer when none is present. It does not check whether the request came through a trusted proxy. Mallory can write any address into her own audit records unless a proxy in front of Kratos overwrites those headers. This is the same trusted-header behaviour that [[05 - Sessions, Cookies and Tokens in Kratos]] showed for session device records.

**Admin calls have no actor.** The admin API has no authentication of its own, so Kratos cannot know whether Ravi, a lifecycle job or Mallory made the change. The normalised record says `admin-api (unauthenticated)`, honestly. The actor must come from the authenticating proxy in front of the admin API, logged there and joined by time or request ID.

**Normalised records.** Section 4 keeps one record per meaningful event, in the shape from the table above. The failed login's actor is `unauthenticated` even though the span event carries Asha's identity ID: that ID is the *subject* Mallory targeted, not the actor.

> [!warning] Trap: traces are sampled and short-lived
> OTel traces are designed for debugging, and tracing backends usually sample and keep data for days. If span events are your audit source, export them with a sampling ratio of 1 to a pipeline that copies identity events into durable, append-only storage, separate from the tracing backend's retention.

## How it looks in Ory

| Audit need | Kratos v26.2.0 | What to add |
|---|---|---|
| Self-service events (registration, login, recovery, settings) | Span events with identity, flow and method; some `info` log lines | Export traces, extract events, store durably |
| Failed logins with target | `LoginFailed` span event with `IdentityID` when the identifier exists | Rate and pattern alerts ([[11 - Observability for Identity]]) |
| Admin changes | `IdentityCreated`, `IdentityUpdated`, `IdentityDeleted` span events, no actor, no before and after | Authenticating proxy logs the principal; the lifecycle job logs its intent and the diff |
| Admin session revocation | No event | The caller records it (and can emit a CAEP SET) |
| Trustworthy client IP | Taken from headers without proxy validation | A proxy that strips and sets `X-Forwarded-For`, `X-Real-IP`, `True-Client-IP` and `Cf-Connecting-IP` |
| Hydra OAuth events | Hydra emits its own span events (for example `ConsentRevoked` in `revokeOAuth2ConsentSessions`, `consent/handler.go`) | Same pipeline |

## Identity events between organisations

An audit trail looks backwards. Some events also need to reach *other* systems now: when Ravi revokes Asha's sessions, every app that trusts the identity provider should drop its own session for her ([[09 - Single Logout and Its Limits]]). Several standards build on one envelope.

**Security Event Tokens (RFC 8417).** A SET is a JWT whose `events` claim holds one or more event types. "A SET describes statements of fact from the perspective of an issuer about a subject" ([RFC 8417 §1](https://www.rfc-editor.org/rfc/rfc8417#section-1)). It is a statement of fact, not a command; the receiver decides what to do. SETs are delivered by HTTP push ([RFC 8935](https://www.rfc-editor.org/rfc/rfc8935)) or poll ([RFC 8936](https://www.rfc-editor.org/rfc/rfc8936)).

**Subject identifiers (RFC 9493).** The `sub_id` object says who the event is about in a declared format (`email`, `iss_sub`, `opaque`, and others). Section 5 of the demo uses `opaque` with the Kratos identity ID ([RFC 9493 §3.2.4](https://www.rfc-editor.org/rfc/rfc9493#section-3.2.4)).

**OpenID Shared Signals Framework 1.0.** SSF defines how a transmitter and receiver set up streams, discover each other's configuration and choose push (`urn:ietf:rfc:8935`) or poll (`urn:ietf:rfc:8936`) delivery. It requires that "a claim named sub_id MUST be used to describe the primary subject of the event" ([SSF 1.0](https://openid.net/specs/openid-sharedsignals-framework-1_0-final.html)).

**CAEP 1.0** defines session and access events on top of SSF. Session Revoked "signals that the session identified by the subject has been revoked" ([CAEP 1.0 §3.1](https://openid.net/specs/openid-caep-1_0-final.html#section-3.1)), with optional `event_timestamp`, `initiating_entity` (one of `admin`, `user`, `policy`, `system`) and a localisable `reason_admin` (§2). Other CAEP events cover credential changes, assurance-level changes and device compliance. **RISC 1.0** (published as final in August 2025) covers account-level events such as account disabled or credential compromise.

**SCIM events (RFC 9967, May 2026)** carry SCIM provisioning changes as SETs (`urn:ietf:params:scim:event:prov:create:notice`, `...:patch:...`, `...:delete`, `...:activate`, `...:deactivate`) and feed events. Its introduction states the same principle: "instead of interpreting SETs as commands, each Event Receiver is able to determine the best local follow-up action to take within its own context" ([RFC 9967 §1](https://www.rfc-editor.org/rfc/rfc9967#section-1)).

> [!info] Standard versus implementation
> Neither Kratos nor Hydra v26.2.0 emits or receives SETs, SSF streams or CAEP events. To use them with the Ory stack, the lifecycle job (or a small service reading Kratos span events) signs and sends SETs, and receivers you control act on them. The payload in section 5 is unsigned; a real SET is a JWT signed with the transmitter's key and typed `secevent+jwt`.

## In the homelab

The homelab already has observability components in the capstone plan ([[11 - Observability for Identity]]). For identity, the minimum is: Kratos tracing exported with a sampling ratio of 1, a job that copies identity span events to durable log storage, and a reverse proxy that sets the client IP headers. Which backends to use, and whether to deploy them, are decisions for you.

## Failure modes

| Symptom | Likely cause |
|---|---|
| "Who deleted this user?" has no answer | Admin API unauthenticated and unlogged at the proxy |
| Failed logins show the attacker's chosen IP | Client IP headers trusted without a proxy that rewrites them |
| No record of offboarding's session revocation | Kratos emits no event for admin session revocation; the caller did not log it |
| Audit events disappear after a week | Span events kept only in the tracing backend |
| Some events missing at random | Trace sampling below 1 |
| Audit trail contains session tokens or passwords | Logging request bodies or headers wholesale; `leak_sensitive_values` turned on |
| Apps keep sessions after central revocation | No signal sent; apps never learn about it |

## Debugging

- **Check that tracing works** before relying on it: run one login and query the tracing backend for `LoginSucceeded`.
- **Compare log and trace** for the same request using the trace ID.
- **Test the client IP** by sending a forged `X-Forwarded-For` through your real proxy and checking the recorded value.
- **Replay an offboarding** in a test environment and check that every step appears in the trail, with an actor.

## When to use which mechanism

| Need | Use |
|---|---|
| Forensics, compliance, "who did what" months later | Durable audit records built from span events plus proxy and job logs |
| Debugging a single request | Traces and debug logs |
| Alerting on attacks | Metrics and log-based alerts on `LoginFailed` and similar ([[11 - Observability for Identity]]) |
| Telling other apps a session was revoked, now | CAEP session-revoked over SSF, or back-channel logout where supported |
| Sharing provisioning changes with other SCIM parties | SCIM events (RFC 9967), or webhooks plus reconciliation ([[04 - Provisioning Strategies]]) |
| Account-level risk between organisations | RISC events |

## Key takeaways

- An audit record needs time, event, actor, subject, outcome, trustworthy source and correlation, stored append-only and without secrets.
- Kratos v26.2.0 records identity events as OTel span events; its JSON logs are thin, and its `Audit()` logger is never used.
- Admin session revocation emits no event, and admin calls have no actor; record both outside Kratos.
- Kratos takes the client IP from request headers without a proxy check; put a header-rewriting proxy in front.
- Traces are sampled and short-lived; copy identity events to durable storage.
- SETs (RFC 8417), SSF, CAEP, RISC and SCIM events (RFC 9967) carry identity events between systems as statements of fact; Ory does not implement them, so your lifecycle job can.

## Common misconceptions

- **"Our logs are our audit trail."** Logs are for operators; an audit trail has a schema, retention, protection and an actor for every action.
- **"Kratos has an audit log."** It has an audit logger that nothing calls; the events are in traces.
- **"The client IP in the log is where the request came from."** In Kratos it is whatever the forwarding headers say.
- **"A SET tells the receiver to do something."** It states a fact; the receiver chooses its action.
- **"Tracing is optional for identity."** In Kratos it is the most complete event source.

## Self-check questions

1. Name the fields an audit record needs and one question each answers.
2. Why does the failed login appear in the span events with an identity ID but not in the JSON log?
3. Which offboarding step left no trace in Kratos, and how does the demo compensate?
4. How did `203.0.113.7` get into the audit records, and what stops Mallory doing the same?
5. Why is the actor for the admin changes "admin-api (unauthenticated)", and where should the real actor come from?
6. What is the difference between an audit record and a CAEP session-revoked SET?

> [!success]- Answers
> 1. Time (when), event type (what), actor (who did it), subject (to whom), outcome (did it work, why not), source (from where), correlation (what else belongs to it), and the change itself (before and after).
> 2. Kratos's `info` log line for login errors carries no identity, while the `LoginFailed` span event (from `x/events/events.go`) includes the identity ID, the reason and the client IP.
> 3. `DELETE /admin/identities/{id}/sessions`: Kratos emits `SessionRevoked` only from self-service logout. The demo records it from the caller as a CAEP session-revoked payload.
> 4. The script sent `X-Forwarded-For: 203.0.113.7`, and Kratos's `ClientIP` trusts forwarding headers without checking the peer. A reverse proxy that strips and rewrites those headers before Kratos stops it.
> 5. The admin API has no authentication, so Kratos does not know who called it. The authenticating proxy in front of the admin API (and the lifecycle job's own logs) must record the principal.
> 6. The audit record is a durable internal record for later questions; the SET is a signed, real-time message to other systems stating that a session was revoked, so they can act.

## Exercises

1. Write a small exporter that reads Kratos span events from Jaeger every minute and appends normalised records to a JSON Lines file with a hash chain (each record includes the hash of the previous one). Show that editing one record breaks the chain.
2. Put a reverse proxy (Caddy or nginx) in front of Kratos's public API that overwrites `X-Forwarded-For` and removes `True-Client-IP`, `Cf-Connecting-IP` and `X-Real-IP`. Rerun the demo through it and show that Mallory's forged IP is gone.
3. Sign the section 5 payload as a real SET (JWT, `typ: secevent+jwt`) and write a receiver that verifies it and drops a local session for the subject.
4. Add the lifecycle job's own records to the trail for the offboarding in [[06 - Offboarding Done Completely]]: one record per step, with the job's identity as actor and the HTTP status as outcome.

## What changed in your mental model?

Before: turn on logging and you have an audit trail. After: an audit trail is a designed artifact with a schema, an actor for every action, trustworthy sources, durability and protection. In Kratos the raw material is the OTel span events, which have real gaps: no admin actor, no event for admin session revocation, and header-derived client IPs. You fill those gaps around Kratos, not inside it. Sharing events with other systems is a separate job for SETs, SSF and CAEP.

## Can you explain this to a teammate?

A compliance auditor asks your team to "turn on Kratos's audit log". Explain in two minutes what Kratos actually offers, what is missing, and the three pieces you would add to satisfy the request.

## Red-team this design

> The team ships Kratos JSON logs at `info` level to a log index kept for 14 days and calls it the audit trail. Tracing is off. Kratos sits directly behind a TCP load balancer. The admin API is reachable from the internal network without a proxy. When a session is revoked centrally, other apps are not told.

What can go wrong?

> [!success]- Discussion
> - **Thin logs:** failed logins have no target, admin changes and session revocations are not logged at all; most audit questions have no answer.
> - **14 days:** incidents are often found months later; the evidence is gone.
> - **Forged IPs:** with no proxy rewriting headers, attackers choose the IP recorded for their own attempts, defeating IP-based investigation and blocking.
> - **No actor:** anyone on the internal network can change or delete users with no record of who did it.
> - **No signals:** apps keep sessions after central revocation, so an offboarded user keeps working in them until their local sessions expire.

## Common interview and system-design question

*"Design the audit and security-event architecture for an identity platform."* A strong answer defines the audit record schema and the event catalogue across the lifecycle, separates audit from debug logging, gets the actor from authenticated admin access, takes client IPs only from trusted proxies, ships events to append-only storage with retention and access controls, and alerts on patterns. It then adds outbound signals (CAEP over SSF, back-channel logout, SCIM events) so relying parties react in near real time. Strong candidates point out where their chosen identity product does not emit an event and how they fill the gap.

## What to build next

This ends the user lifecycle sub-module. The next sub-module turns from people to workloads, starting with [[01 - Machine Identity Basics]]. For the full observability picture, see [[11 - Observability for Identity]].

**Next:** [[01 - Machine Identity Basics]]
