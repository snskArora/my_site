#iam-ory #protocols

# Single logout and its limits

> [!abstract] What you will learn
> - What SAML single logout (SLO) promises: one logout ends the IdP session and every SP session created from it.
> - How front-channel SLO works: the browser carries `LogoutRequest` and `LogoutResponse` messages from SP to SP through the IdP, captured between Keycloak 26.8.2 and two `crewjam/saml` v0.6.3 SPs.
> - How back-channel SLO works: the IdP calls each SP directly over SOAP (XML messaging over HTTP).
> - What happens when one SP is down during logout, in both modes, and why the result differs.
> - Why Keycloak reported `Success` while one SP stayed logged in, and what the spec's `PartialLogout` status is for.
> - How to design logout so that its failures are visible and limited.

## The problem

SSO makes login cheap: one password, many applications. Users then expect logout to be equally global. But after login there are several independent sessions: the IdP's own session and one session per SP, each with its own cookie and lifetime ([[06 - SP-Initiated SSO Annotated]]). Clearing one of them does nothing to the others. [[06 - Logout and Why It Is Hard]] explained the general problem; SAML is the protocol that tried hardest to solve it, with a full single logout protocol ([saml-core-2.0-os §3.7](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)) and profile ([saml-profiles-2.0-os §4.4](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)). This chapter shows where it works and where it quietly does not.

## How SAML single logout works

The core spec: "The single logout protocol provides a message exchange protocol by which all sessions provided by a particular session authority are near-simultaneously terminated" (§3.7). The vocabulary:

- **Session authority:** the IdP, which issued the authentication statements.
- **Session participant:** each SP that created a session from one of those assertions.
- `LogoutRequest` names the user (`NameID`) and the IdP session (`SessionIndex`, from the assertion's `AuthnStatement`, see [[03 - Assertions, Subjects, NameID and Conditions]]).
- `LogoutResponse` reports a status.

The rules that matter:

- An SP where the user starts single logout "MUST send a `<LogoutRequest>` message to the session authority" (§3.7).
- The IdP then "SHOULD" send a `LogoutRequest` to each other participant and terminate its own session (§3.7.3.2).
- A participant that receives a `LogoutRequest` "MUST authenticate the message", then "MUST invalidate the principal's session(s)" it refers to (§3.7.3.1).
- The IdP's top-level status code "indicates the state of the logout operation only with respect to the session authority itself". If not all participants confirm, the IdP "MUST include in its `<LogoutResponse>` message a second-level status code of `urn:oasis:names:tc:SAML:2.0:status:PartialLogout`" (§3.7.3.2).

Front-channel or back-channel is a binding choice. With HTTP-Redirect or HTTP-POST, the browser carries every message, visiting each SP in turn. With SOAP, the IdP calls each SP's `SingleLogoutService` directly ([[05 - Bindings - Redirect, POST and Artifact]]).

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as app (SP 1)
    participant I as IdP
    participant C as app2 (SP 2)
    B->>A: GET /logout
    A-->>B: 302 LogoutRequest to IdP (app's session ended)
    B->>I: LogoutRequest from app
    alt front-channel
        I-->>B: Form posting LogoutRequest to app2
        B->>C: POST /saml/slo
        C-->>B: 302 LogoutResponse to IdP
        B->>I: LogoutResponse from app2
    else back-channel
        I->>C: SOAP LogoutRequest
        C-->>I: SOAP LogoutResponse
    end
    I-->>B: Form posting LogoutResponse to app
    B->>A: POST /saml/slo (status)
```

## Seeing it: four logouts

The demo uses the shared harness (`demos/03-protocols/05-00-saml-lab/`: Keycloak 26.8.2 distribution on OpenJDK 21, two Go SPs on `github.com/crewjam/saml` v0.6.3, `app` on port 20610 and `app2` on 20611, Python 3.13 scripted browser whose cookie jar is saved between steps). Asha logs in to `app` (password) and then to `app2` (silently, through the IdP session), then logs out at `app`:

- **A.** Front-channel SLO with both SPs up.
- **B.** Front-channel SLO with `app2` stopped during logout, then restarted.
- **C.** Back-channel SOAP SLO with both SPs up (Keycloak's per-client `frontchannelLogout=false`; SPs started with `-soap-slo` to accept SOAP logout, and `-insecure-soap` because the lab uses plain HTTP).
- **D.** Back-channel SLO with `app2` stopped.

After each logout the script checks both SPs (`GET /hello` without following redirects) and lists Keycloak's session cookies.

`run.sh` (scenarios B and D):

```bash
echo "== B. Front-channel SLO, app2 down during logout"
: > "$RUN/app.log"; : > "$RUN/app2.log"
python3 slo.py login "$ST" > /dev/null
kill "${PIDS[2]}"; wait "${PIDS[2]}" 2>/dev/null
echo "-- app2 stopped; Asha clicks logout in app"; python3 slo.py logout "$ST"
sp_start app2 20611
echo "-- app2 back up; state"; python3 slo.py status "$ST"
python3 slo.py reopen "$ST"
...
echo "== D. Back-channel SLO, app2 down during logout"
python3 slo.py login "$ST" > /dev/null
kill "${PIDS[2]}"; wait "${PIDS[2]}" 2>/dev/null
echo "-- app2 stopped; Asha clicks logout in app"; python3 slo.py logout "$ST"
echo "   Keycloak log: $(grep 'Logout failed' "$RUN/keycloak.log" | tail -1 | sed 's/.*WARN/WARN/' | cut -c1-200)"
sp_start app2 20611 -soap-slo -insecure-soap
echo "-- app2 back up"; python3 slo.py status "$ST"
```

Output, scenario A logout (Keycloak 26.8.2, crewjam/saml v0.6.3, captured 2026-11-29; message lines cut to their key elements, query strings shortened):

```text
-- state before logout
   -> app.example.com: logged in
   -> app2.example.com: logged in
   IdP session cookies in the browser: KEYCLOAK_IDENTITY, KEYCLOAK_SESSION
-- Asha clicks logout in app
 1. GET  http://app.example.com:20610/logout
    -> 302 Location: http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJPRits8EIVfxehesSzLsiwSw88...
 2. GET  http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJPRits8EIVfxehesSzLsiwSw88f2hp2S9uUX...
    -> 200
    (auto-submitting form carries SAMLRequest to http://app2.example.com:20611/saml/slo)
 3. POST http://app2.example.com:20611/saml/slo
    -> 302 Location: http://idp.example.com:20600/realms/example/protocol/saml?SAMLResponse=fJJPi9swEMW%2FitHd1h%2F%2F...
 4. GET  http://idp.example.com:20600/realms/example/protocol/saml?SAMLResponse=fJJPi9swEMW%2FitHd1h%2F%2FiS1iQ2koGL...
    -> 200
    (auto-submitting form carries SAMLResponse to http://app.example.com:20610/saml/slo)
 5. POST http://app.example.com:20610/saml/slo
    -> 302 Location: /
 6. GET  http://app.example.com:20610/
    -> 200
   SAMLRequest via HTTP-Redirect to http://idp.example.com:20600/realms/example/protocol/saml
      <samlp:LogoutRequest ... ID="id-8748ea445d2930c06a8fe89a299c83e160e300bc" ...>
      <saml:NameID NameQualifier="http://idp.example.com:20600/realms/example" SPNameQualifier="http://app.example.com:20610/saml/metadata" Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient">G-608...</saml:NameID>
      <samlp:SessionIndex xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">kpHbaCcMZcgraDth7S1f4IZz::c2af1675-ee8e-47cb-b47a-3400c9da30d6</samlp:SessionIndex>
   SAMLRequest via HTTP-POST to http://app2.example.com:20611/saml/slo
      <samlp:LogoutRequest ... Destination="http://app2.example.com:20611/saml/slo" ID="ID_c4eff819-21e8-47f..." ...>
      <saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient">G-dca377dd-6665-46fb-9793-e26fc9520a15</saml:NameID>
      <samlp:SessionIndex>kpHbaCcMZcgraDth7S1f4IZz::bb1b9572-521f-43fd-aee0-4250d5ea2390</samlp:SessionIndex>
   SAMLResponse via HTTP-Redirect to http://idp.example.com:20600/realms/example/protocol/saml
      <samlp:LogoutResponse ... ID="id-0fe4e5518e59c87b53c4c50b70604601a8369e8d" InResponseTo="ID_c4eff819-2..." ...>
      <samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/>
   SAMLResponse via HTTP-POST to http://app.example.com:20610/saml/slo
      <samlp:LogoutResponse ... Destination="http://app.example.com:20610/saml/slo" ID="ID_0fa34f1d-58e5-41b..." ...>
      <samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/>
-- state after logout
   -> app.example.com: not logged in
   -> app2.example.com: not logged in
   IdP session cookies in the browser: none
   [app] SLO endpoint received POST SAMLResponse
   [app2] SLO endpoint received POST SAMLRequest
```

Output, scenario B:

```text
-- app2 stopped; Asha clicks logout in app
 1. GET  http://app.example.com:20610/logout
    -> 302 Location: http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJNvi9QwEMa%2FSsn7bJP03zbcF...
 2. GET  http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJNvi9QwEMa%2FSsn7bJP03zbcFoRVKZziuSK...
    -> 200
    (auto-submitting form carries SAMLRequest to http://app2.example.com:20611/saml/slo)
 3. POST http://app2.example.com:20611/saml/slo
    -> connection failed: [Errno 111] Connection refused
-- app2 back up; state
   -> app.example.com: not logged in
   -> app2.example.com: logged in
   IdP session cookies in the browser: KEYCLOAK_IDENTITY, KEYCLOAK_SESSION
-- Asha opens app2/hello again
 1. GET  http://app2.example.com:20611/hello
    -> 200
   final: 200 hello from app2.example.com
-- Asha opens app/hello again
 2. GET  http://app.example.com:20610/hello
    -> 302 Location: http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJLfbts8DMVfRdC9Ldn501ioDeR...
 3. GET  http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJLfbts8DMVfRdC9Ldn501ioDeRr8GEBui1os...
    -> 200
    (auto-submitting form carries SAMLResponse to http://app.example.com:20610/saml/acs)
 4. POST http://app.example.com:20610/saml/acs
    -> 302 Location: /hello
 5. GET  http://app.example.com:20610/hello
    -> 200
   final: 200 hello from app.example.com
```

Output, scenarios C and D (state and key log lines; the logout hops are the same as A without the visit to `app2`):

```text
== C. Back-channel SLO (SOAP), both SPs up
-- state after logout
   -> app.example.com: not logged in
   -> app2.example.com: not logged in
   IdP session cookies in the browser: none
   [app] SLO endpoint received POST SAMLResponse
   [app2] SLO endpoint received POST SOAP
-- Asha opens app2/hello again
 ...
    (login page: the browser submits Asha's username and password)
 ...
   final: 200 hello from app2.example.com
== D. Back-channel SLO, app2 down during logout
   SAMLResponse via HTTP-POST to http://app.example.com:20610/saml/slo
      <samlp:LogoutResponse ... Destination="http://app.example.com:20610/saml/slo" ID="ID_45be0438-54eb-4fa..." ...>
      <samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/>
   Keycloak log: WARN  [org.keycloak.protocol.saml.SamlProtocol] (executor-thread-1) Logout failed for client http://app2.example.com:20611/saml/metadata: jakarta.xml.soap.SOAPException: org.apache.http.NoHttpResponse
-- app2 back up
   -> app.example.com: not logged in
   -> app2.example.com: logged in
   IdP session cookies in the browser: none
```

A second run gave the same four outcomes; IDs, NameIDs, session indexes and query strings are random per run.

## Reading the output

**A: it works when everyone is reachable.** `app` ended its own session and sent a signed `LogoutRequest` by redirect, naming Asha's NameID and the `SessionIndex` from its assertion. Keycloak returned a page that posted a `LogoutRequest` to `app2`; `app2` ended its session and redirected back with a `LogoutResponse` (`Success`); Keycloak ended its own session (its cookies are gone) and posted the final `LogoutResponse` to `app`. Six browser requests for two SPs: each extra SP adds a round trip through the browser. Note the two `SessionIndex` values share a prefix (`kpHbaCcM...`, the IdP session) and differ after `::` (one per client).

**B: one dead SP stops the chain, and the IdP session survives.** The browser could not reach `app2`, so the chain ended at hop 3 with a connection error. In a real browser, the user sees an error page from `app2`'s host. Nothing came back to Keycloak, so Keycloak never finished: its cookies were still there. When `app2` came back, Asha was still logged in there (her `app2` session cookie was never cleared). And opening `app` again logged her straight back in **without a password** (hops 2 to 4, no login page), because the IdP session was alive. From Asha's point of view, she clicked logout and nothing really happened.

**C: back-channel works without the browser's help.** Keycloak called `app2` over SOAP ("SLO endpoint received POST SOAP"), and the browser only travelled between `app` and the IdP. Afterwards, `app2` required the password again: the IdP session and both SP sessions were gone.

**D: back-channel with a dead SP fails silently.** Keycloak logged `WARN ... Logout failed for client http://app2.example.com:20611/saml/metadata`, ended its own session, and told `app` the logout was a top-level `Success`. When `app2` came back, Asha was still logged in there. The `LogoutResponse` carried no second-level status: the `StatusCode` element is empty (`<samlp:StatusCode .../>`), with no nested `PartialLogout`.

> [!info] Standard versus implementation: PartialLogout
> Core §3.7.3.2 says the top-level `Success` is correct here (Keycloak did end its own session), but that when not all participants confirm, the IdP "MUST include ... a second-level status code of `urn:oasis:names:tc:SAML:2.0:status:PartialLogout`". Keycloak 26.8.2 did not include it in scenario D, so `app` had no way to warn Asha that she was still logged in elsewhere. The only trace was a WARN line in Keycloak's log.

## Why SLO is fragile

- **Front-channel depends on every SP, in sequence, in one browser tab.** Any SP that is down, slow, throwing an error, or blocked by the browser breaks the chain for all SPs after it, and usually leaves the IdP session alive. A user who closes the tab half way has the same effect.
- **Front-channel needs cookies on cross-site requests.** The IdP's page posts a `LogoutRequest` to each SP; the SP can only end the session it can identify. Implementations that rely on the SP's session cookie being sent with that cross-site request break under SameSite and third-party cookie restrictions ([[09 - Third-Party Cookies and Browser Privacy Changes]]). SAML's design avoids part of this by naming the session in the message (`NameID` plus `SessionIndex`), so the SP can end it server-side, but only if it keeps a server-side record or revocation list. `crewjam/saml` v0.6.3 keeps an in-memory session revocation store for this purpose (`SessionRevocations`, per instance).
- **Back-channel needs network reachability from IdP to every SP**, server-side session state at every SP (a SOAP call carries no browser cookies), and an IdP that reports failures. In D, the failure was reported only to a log file.
- **SP sessions are often not the only state.** Tokens issued by the SP to its own front end or APIs survive a SAML logout unless the SP revokes them too ([[10 - Tokens vs Sessions]]).

> [!danger] Production-critical: do not promise global logout
> On a shared or lost device, the security property users need is "nobody can use my sessions after I log out". SAML SLO does not guarantee it: scenarios B and D left a live session at `app2` while reporting nothing to the user. Keep SP session lifetimes short, terminate IdP sessions centrally when an account is disabled, and treat SLO as best effort.

## How it looks in Ory

The open-source Ory stack has no SAML session participants of its own: Ory Polis translates customer SAML logins into OAuth/OIDC for Kratos ([[01 - Ory Polis - Enterprise SSO as OAuth]]). Logout across applications then follows the OIDC mechanisms: Hydra's front-channel and back-channel logout to OAuth clients, and Kratos ending its own session ([[08 - Logout in Hydra]], [[07 - Session Management and Logout in OIDC]]). They share SAML's limits: front-channel logout depends on the browser reaching every client, and back-channel depends on every client being reachable and keeping server-side sessions.

> [!question] Verify against current documentation
> Whether Polis propagates a customer IdP's SAML `LogoutRequest` into a Kratos session revocation, or initiates SAML SLO toward the customer IdP when the user logs out of Kratos, is release-specific. Check the Polis documentation for the version you deploy.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Logout ends on an error page from another application | Front-channel chain broke at an unreachable or failing SP |
| User logs out, then gets back in without a password | IdP session survived because the chain did not complete |
| One application still logged in after "successful" logout | Back-channel call failed; IdP returned `Success` without `PartialLogout` |
| SP ignores the IdP's `LogoutRequest` | Signature check failed, `NameID` or `SessionIndex` does not match stored session, or SP keeps no server-side session record |
| Logout works on one SP instance only | Per-instance session revocation store behind a load balancer |
| SLO works in testing, fails in production browsers | SP relies on its cookie on the cross-site logout POST |

## Debugging

- Capture the logout chain as for login ([[04 - Reading SAML Messages]]), and check that every `LogoutRequest` gets a `LogoutResponse`.
- Compare the `NameID` and `SessionIndex` in the IdP's `LogoutRequest` with what the SP stored at login.
- Read the IdP's logs for logout failures; in Keycloak, `Logout failed for client` at WARN level.
- After logout, test every SP and the IdP from the same browser, as `slo.py status` does, rather than trusting the final page.

## When to use which logout design

| Situation | Design |
|---|---|
| Few SPs, all reliable, users on own devices | Front-channel SLO, short SP sessions |
| Many SPs, server-side sessions everywhere, IdP can reach SPs | Back-channel SLO, monitor failures, short SP sessions |
| Shared or kiosk devices | Short sessions everywhere, forced IdP reauthentication, and do not rely on SLO |
| Account disabled or compromised | Central IdP session termination plus SP session revocation via admin APIs or provisioning, not user-driven SLO |
| SP cannot keep server-side sessions | Local logout only, with honest wording ("you are logged out of this application") |

## Key takeaways

- SAML SLO ends the IdP session and every SP session created from it, using `LogoutRequest` messages that name the user and `SessionIndex`.
- Front-channel SLO worked with both SPs up, but one unreachable SP broke the chain, left `app2` logged in and the IdP session alive, so `app` logged Asha back in without a password.
- Back-channel SOAP SLO worked with both SPs up; with `app2` down, Keycloak logged a WARN, returned `Success` without `PartialLogout`, and `app2` stayed logged in.
- The spec requires `PartialLogout` as a second-level status when participants do not confirm; Keycloak 26.8.2 omitted it.
- SLO needs server-side session records at each SP, reachable endpoints and failure reporting; treat it as best effort and keep sessions short.

## Common misconceptions

- **"A Success LogoutResponse means the user is logged out everywhere."** The top-level status covers only the IdP's own session.
- **"Logging out of the IdP logs you out of the applications."** Only if every SP is told and acts on it.
- **"Back-channel logout is reliable."** It removes the browser from the chain, not the network or the SPs' own failures.
- **"SLO protects shared devices."** Short sessions and forced reauthentication do; SLO is best effort.

## Self-check questions

1. Which two identifiers in a `LogoutRequest` let an SP find the session to end?
2. In scenario B, why could Asha log back in to `app` without a password?
3. Why did `app2` stay logged in after scenario D, although Keycloak said `Success`?
4. What does §3.7.3.2 say the top-level status code of the IdP's `LogoutResponse` represents?
5. Why does back-channel logout require server-side session state at the SP?
6. Name two measures that limit the damage when SLO fails.

> [!success]- Answers
> 1. The `NameID` (with format and qualifiers) and the `SessionIndex` from the assertion's `AuthnStatement`.
> 2. The front-channel chain broke before reaching Keycloak again, so Keycloak never ended its session; `app` started a new SP-initiated login and the IdP answered silently.
> 3. Keycloak's SOAP call to `app2` failed (`NoHttpResponse`). Keycloak ended its own session, returned a top-level `Success`, and did not include `PartialLogout`, so nobody acted on the failure.
> 4. The state of the logout only with respect to the session authority itself.
> 5. A SOAP call from the IdP carries no browser cookies, so the SP must look up and revoke the session by `NameID` and `SessionIndex` on the server.
> 6. Short SP session lifetimes; central IdP session termination on account changes; monitoring IdP logout failures; honest logout wording.

## Exercises

1. Make the Go SP show a warning when the final `LogoutResponse` has a non-`Success` top-level status or a `PartialLogout` second-level status. Test it by making `app2` return an error status.
2. Run two instances of `app2` behind a small proxy and repeat scenario C. Does the back-channel logout reach the instance holding Asha's session? Explain with `crewjam/saml`'s per-instance revocation store.
3. In scenario B, close the "tab" after hop 2 instead of stopping `app2`. Record which sessions survive.
4. Configure Keycloak's SSO session idle timeout to 2 minutes and repeat scenario B. How long is Asha able to log back in silently?

## What changed in your mental model?

Before: SAML has single logout, so logout is solved. After: SLO is a chain of independent session terminations, each of which can fail, with failures that are easy to miss: a broken front-channel chain leaves the IdP session alive, and a failed back-channel call is reported to a log rather than to the user. Short sessions and central revocation are the real controls.

## Can you explain this to a teammate?

A support ticket says "user logged out, but colleague opened the app on the same PC an hour later and was in". Using scenarios B and D, explain in two minutes how that happens with SAML SLO and what to change.

## Red-team this design

> A hospital uses SAML SSO for 25 clinical applications on shared workstations. Logout is a front-channel SLO button in each application. SP sessions last 12 hours to avoid interrupting clinicians. The IdP's logout result is not checked. Some applications are hosted by vendors and occasionally down.

What can go wrong?

> [!success]- Discussion
> - **Broken chains on a shared device:** any one unavailable vendor application stops the chain; the IdP session and later SP sessions survive, and the next clinician at the workstation acts as the previous one, possibly for hours.
> - **12-hour sessions:** turn every SLO failure into a long exposure.
> - **No result check:** nobody notices failures.
> - **Fix:** short idle timeouts at every SP and the IdP, tap-badge or forced reauthentication at session switch, back-channel logout with monitored failures where vendors support it, and a workstation-level "end session" that clears the browser profile.

## Common interview and system-design question

*"How does SAML single logout work, and would you rely on it?"* A strong answer explains session authority and participants, `LogoutRequest` with `NameID` and `SessionIndex`, front-channel versus back-channel, the meaning of the top-level status and `PartialLogout`, and the failure cases (unreachable SPs, broken browser chains, cookie restrictions, per-instance session state). It concludes that SLO is best effort, and that short sessions, central revocation and monitoring carry the security requirement.

## What to build next

Read [[10 - SAML vs OIDC]] to compare the same login in both protocols, measured side by side, and decide which to use for a new integration.

**Next:** [[10 - SAML vs OIDC]]
