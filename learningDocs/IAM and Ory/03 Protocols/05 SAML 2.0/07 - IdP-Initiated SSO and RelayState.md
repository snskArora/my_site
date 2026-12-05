#iam-ory #protocols

# IdP-initiated SSO and RelayState

> [!abstract] What you will learn
> - What IdP-initiated (unsolicited) SSO is, why enterprises like it (portal tiles), and what the profile allows.
> - Why an SP that matches responses to requests rejects IdP-initiated logins by default, shown with Keycloak 26.8.2 and `crewjam/saml` v0.6.3.
> - How RelayState works without a request, and why an SP must refuse off-site RelayState values (open redirect).
> - The login CSRF (cross-site request forgery) attack: Mallory injects her own unsolicited response into Asha's browser and Asha ends up logged in as Mallory, captured end to end.
> - What a replay cache fixes (reuse) and what it does not (the injection itself).
> - How to give users portal tiles without accepting unsolicited responses.

## The problem

Many companies give employees a portal: Okta's dashboard, Microsoft's My Apps, Keycloak's account console. The user clicks a tile and lands in the application, logged in. Under the hood, the IdP sends a `Response` to the SP that the SP never asked for. That is IdP-initiated SSO, and the profile permits it: "An identity provider MAY initiate this profile by delivering an unsolicited `<Response>` message to a service provider" ([saml-profiles-2.0-os §4.1.5](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)).

The cost is that the SP loses the check that ties a response to a login this browser started. [[06 - SP-Initiated SSO Annotated]] showed the SP storing its request ID in a signed cookie and requiring `InResponseTo` to match. An unsolicited response "MUST NOT contain an InResponseTo attribute" (§4.1.5). With nothing to match, the SP accepts any valid response that reaches its ACS, no matter who put it there.

## What changes without a request

| Check | SP-initiated | IdP-initiated |
|---|---|---|
| `InResponseTo` matches a request started by this browser | Yes | Impossible: no request |
| Signature, issuer, audience, `Recipient`, `Destination`, time window | Yes | Yes |
| Replay protection | Request ID is consumed once; assertion ID cache optional | Only an assertion ID cache |
| Where to go after login | Saved in the SP's own state | RelayState from the IdP (or from whoever posted the form) |

The profile on RelayState in unsolicited responses: the IdP "MAY include a binding-specific 'RelayState' parameter that indicates, based on mutual agreement with the service provider, how to handle subsequent interactions with the user agent. This MAY be the URL of a resource at the service provider", and the SP "SHOULD be prepared to handle unsolicited responses by designating a default location" (§4.1.5).

## Seeing it: six scenarios

The demo uses the shared harness (`demos/03-protocols/05-00-saml-lab/`: Keycloak 26.8.2 distribution on OpenJDK 21, Go SP on `github.com/crewjam/saml` v0.6.3, Python 3.13 scripted browsers). Keycloak's client gets an IdP-initiated SSO URL name (`saml_idp_initiated_sso_url_name=app`), so visiting `/realms/example/protocol/saml/clients/app` logs the user in and posts an unsolicited response to the SP, with a configured RelayState. Users: Asha (the victim) and Mallory (`mallory@example.net`, a legitimate user of the same IdP who is the attacker).

1. Asha uses the IdP link; the SP runs with defaults.
2. The same with the SP's `AllowIDPInitiated` option.
3. Keycloak's RelayState set to `https://evil.example/phish`.
4. Mallory logs in with her own browser via the IdP link, stops before the form is posted (keeping the response), then makes Asha's browser post it, twice. In real life this is a page on Mallory's site with an auto-submitting form.
5. The same attack against an SP with a replay cache.
6. IdP-initiated off again; Mallory tries the same with a response from an SP-initiated login of hers.

`run.sh` (excerpt; the helpers in `idpinit.py` drive the browsers):

```bash
register() {
  python3 "$LAB/setup.py" client http://app.example.com:20610/saml/metadata saml.encrypt=false \
    saml_idp_initiated_sso_url_name=app "$@" > /dev/null
}
splog() { echo "   SP log: $(tail -1 "$RUN/app.log")"; }

echo "== 1. Asha starts at the IdP; SP accepts only responses to its own requests (default)"
sp_start app 20610
register saml_idp_initiated_sso_relay_state=/hello
python3 idpinit.py visit; splog

echo "== 2. Same, SP started with AllowIDPInitiated"
sp_stop_all; sp_start app 20610 -allow-idp-initiated
python3 idpinit.py visit; splog

echo "== 3. IdP configured with an absolute RelayState pointing off-site"
register saml_idp_initiated_sso_relay_state=https://evil.example/phish
python3 idpinit.py visit; splog

echo "== 4. Mallory captures her own unsolicited response and injects it into Asha's browser"
register saml_idp_initiated_sso_relay_state=/hello
python3 idpinit.py inject; grep -c ACCEPTED "$RUN/app.log" | sed 's/^/   assertions accepted so far: /'

echo "== 5. Same attack, SP with a replay cache"
sp_stop_all; : > "$RUN/app.log"; sp_start app 20610 -allow-idp-initiated -replay-cache
python3 idpinit.py inject; splog

echo "== 6. IdP-initiated off again: Mallory tries an SP-initiated response of hers instead"
sp_stop_all; : > "$RUN/app.log"; sp_start app 20610
python3 idpinit.py inject-solicited; splog
```

The attack in `idpinit.py` is two small functions:

```python
def capture(user, password, start):
    """Mallory logs in with her own browser and keeps the response instead of posting it."""
    b = lab.Browser(log=quiet, user=user, password=password)
    b.stop_before = ACS
    b.go(start)
    m = b.messages[-1]
    return {"SAMLResponse": m["raw"], **({"RelayState": m["relay"]} if m["relay"] else {})}


def inject(fields, label):
    """Mallory's page auto-submits the captured response from Asha's browser."""
    asha = lab.Browser(log=quiet)
    status, _ = asha.go(ACS, "POST", fields)
    print(f"   {label}: Asha's browser posts it to /saml/acs and lands on HTTP {status}; then GET /hello -> {hello(asha)}")
```

Output (Keycloak 26.8.2, crewjam/saml v0.6.3, Python 3.13, captured 2026-11-29):

```text
== 1. Asha starts at the IdP; SP accepts only responses to its own requests (default)
 1. GET  http://idp.example.com:20600/realms/example/protocol/saml/clients/app
    -> 200
    (login page: the browser submits Asha's username and password)
 2. POST http://idp.example.com:20600/realms/example/login-actions/authenticate?session_code=ca9jtrjbeSjLa4_swT7BEjJ...
    -> 200
    (auto-submitting form carries SAMLResponse to http://app.example.com:20610/saml/acs)
 3. POST http://app.example.com:20610/saml/acs
    -> 403
   Response has InResponseTo: False, RelayState='/hello'
   final: 403 Forbidden
   SP log: [app] REJECTED /saml/acs: `InResponseTo` does not match any of the possible request IDs (expected [])
== 2. Same, SP started with AllowIDPInitiated
 1. GET  http://idp.example.com:20600/realms/example/protocol/saml/clients/app
    -> 200
    (login page: the browser submits Asha's username and password)
 2. POST http://idp.example.com:20600/realms/example/login-actions/authenticate?session_code=sqdVR4ONZAIlZGjlNFKB7US...
    -> 200
    (auto-submitting form carries SAMLResponse to http://app.example.com:20610/saml/acs)
 3. POST http://app.example.com:20610/saml/acs
    -> 302 Location: /hello
 4. GET  http://app.example.com:20610/hello
    -> 200
   Response has InResponseTo: False, RelayState='/hello'
   final: 200 hello from app.example.com
   SP log: [app] ACCEPTED assertion ID_6574a80b-ea83-4061-8798-907ad2f7a56d for NameID "G-707dc2f5-d1cb-458f-a5a1-3c1dcecb14cb"
== 3. IdP configured with an absolute RelayState pointing off-site
 1. GET  http://idp.example.com:20600/realms/example/protocol/saml/clients/app
    -> 200
    (login page: the browser submits Asha's username and password)
 2. POST http://idp.example.com:20600/realms/example/login-actions/authenticate?session_code=5mfyB54FXZGL3uLeymNTTHl...
    -> 200
    (auto-submitting form carries SAMLResponse to http://app.example.com:20610/saml/acs)
 3. POST http://app.example.com:20610/saml/acs
    -> 302 Location: /
 4. GET  http://app.example.com:20610/
    -> 200
   Response has InResponseTo: False, RelayState='https://evil.example/phish'
   final: 200 app.example.com: logged in
   SP log: [app] ACCEPTED assertion ID_c2a57100-94e8-437c-8c2e-4a91eadd4df4 for NameID "G-6b72d9b3-0e03-41ad-9da0-c06fe160ff81"
== 4. Mallory captures her own unsolicited response and injects it into Asha's browser
   unsolicited response, first use: Asha's browser posts it to /saml/acs and lands on HTTP 200; then GET /hello -> 200 email = mallory@example.net
   same response again (replay): Asha's browser posts it to /saml/acs and lands on HTTP 200; then GET /hello -> 200 email = mallory@example.net
   assertions accepted so far: 4
== 5. Same attack, SP with a replay cache
   unsolicited response, first use: Asha's browser posts it to /saml/acs and lands on HTTP 200; then GET /hello -> 200 email = mallory@example.net
   same response again (replay): Asha's browser posts it to /saml/acs and lands on HTTP 403; then GET /hello -> 302
   SP log: [app] REJECTED /saml/acs: assertion "ID_e50567e2-1af5-40c6-ab2b-9aa7181c4c56": assertion has already been used
== 6. IdP-initiated off again: Mallory tries an SP-initiated response of hers instead
   Mallory's SP-initiated response: Asha's browser posts it to /saml/acs and lands on HTTP 403; then GET /hello -> 302
   SP log: [app] REJECTED /saml/acs: `InResponseTo` does not match any of the possible request IDs (expected [])
```

A second run gave the same accept and reject pattern; assertion IDs, NameIDs and session codes are random per run.

## Reading the output

**1. Rejected by default.** Keycloak's response carried no `InResponseTo`, as §4.1.5 requires, and RelayState `/hello`. The SP had no outstanding requests for this browser ("expected []") and refused. `crewjam/saml` leaves `AllowIDPInitiated` off unless you set it. That is the safe default.

**2. Accepted when allowed.** With `AllowIDPInitiated`, the SP adds "no request" to the set of acceptable `InResponseTo` values (an empty string, in `samlsp/middleware.go`), and Asha lands on `/hello`, the RelayState. Every other check (signature, issuer, audience, `Recipient`, `Destination`, times) still ran.

**3. Off-site RelayState ignored.** The response was accepted, but the SP redirected to `/`, its default location, not to `https://evil.example/phish`. The comment in `crewjam/saml`'s middleware says why: "The RelayState of an unsolicited response comes from the IdP, or from whoever posted the form, so only follow it to a path on this site." Its `isLocalRedirect` accepts only absolute paths, and refuses scheme-qualified URLs, protocol-relative `//host` and backslash tricks. An SP that followed RelayState blindly would turn every IdP-initiated login into a redirect to an attacker's page, with the user believing they just came from the company portal ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).

**4. Login CSRF succeeds, and so does the replay.** Mallory logged in herself and kept her response. Asha's browser, with no session at the SP, posted it. The SP had no way to tell that Asha never asked to log in: the response was genuine, correctly signed, for the right audience, and unsolicited responses are allowed. Asha is now logged in at `app` as `mallory@example.net`. Anything she uploads, types or connects goes into Mallory's account, which Mallory can read later. The same response worked a second time: without a replay cache `crewjam/saml` does not remember used assertion IDs, although the profile says the SP "MUST ensure that bearer assertions are not replayed, by maintaining the set of used ID values" for as long as they are valid ([saml-profiles §4.1.4.5](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)). The counter of 4 is two from scenarios 2 and 3 plus the two injections.

**5. A replay cache blocks reuse, not injection.** With `ReplayCache` set, the second use was refused with "assertion has already been used". The first use still logged Asha in as Mallory. Mallory only needs a fresh response per victim, and she can get one any time by clicking the portal link.

**6. SP-initiated only: injection fails.** With `AllowIDPInitiated` off, Mallory's SP-initiated response carries an `InResponseTo` for a request that lives in a tracking cookie in *her* browser. Asha's browser has no such cookie, so the SP refused it. This is the check that SP-initiated SSO buys you.

> [!info] Standard versus implementation: replay
> The profile makes replay detection a MUST for POST-delivered bearer assertions (§4.1.4.5). `crewjam/saml` v0.6.3 does it only when `ReplayCache` is set; its option comment says "If nil, assertions are not checked for replay". In SP-initiated flows the consumed tracking cookie limits reuse in the same browser, but a captured response can still be replayed into a browser that holds the matching cookie. Turn the replay cache on, and share it across instances when the SP runs on several servers.

> [!danger] Production-critical: unsolicited responses enable login CSRF
> Any user of the IdP (a contractor, a disgruntled employee, a compromised account) can log any other user of the same SP into the attacker's account, by getting the victim's browser to post a captured unsolicited response. Signature validation does not help: the response is genuine. Disable IdP-initiated SSO at the SP unless there is a business requirement, and use the tile pattern below instead.

## Tiles without unsolicited responses

Most portals can link to a URL instead of posting a response. Point the tile at the SP's login entry point (for this demo SP, any protected path such as `/hello`). The SP then runs a normal SP-initiated login. The IdP already has a session from the portal, so the round trip is invisible to the user ([[06 - SP-Initiated SSO Annotated]], hops 2 and 3 without the password). Some IdPs call these "bookmark" applications.

```mermaid
sequenceDiagram
    participant B as Browser
    participant IdP as IdP portal
    participant SP as SP
    B->>IdP: Click tile
    IdP-->>B: 302 to https://app/hello (just a link)
    B->>SP: GET /hello
    SP-->>B: 302 to IdP with AuthnRequest, tracking cookie set
    B->>IdP: AuthnRequest (portal session exists, no password)
    IdP-->>B: Form with Response, InResponseTo set
    B->>SP: POST /saml/acs, tracking cookie matches
```

If an SP must accept unsolicited responses (some vendor portals cannot do anything else), limit the damage:

- Accept only local-path RelayState, or better, a fixed set of known keys mapped to URLs.
- Turn on a shared replay cache.
- Show who is logged in prominently, so a victim of login CSRF notices.
- Some SPs answer an unsolicited response by immediately starting an SP-initiated login (bounce back to the IdP with an `AuthnRequest`), so only solicited responses create sessions. This costs one extra round trip.

## How it looks in Ory

In the open-source stack, customer IdPs talk SAML to Ory Polis, and Polis talks OIDC to Kratos ([[01 - Ory Polis - Enterprise SSO as OAuth]]). OIDC has no unsolicited response at all: an authorization response without a matching `state` and PKCE (Proof Key for Code Exchange) verifier is rejected ([[03 - Authorization Code Flow with PKCE]]). The closest OIDC equivalent of a portal tile is third-party-initiated login (`initiate_login_uri`), where the portal only asks the client to start a normal flow, exactly the tile pattern above ([[05 - Enterprise SSO with SAML and OIDC]]).

> [!question] Verify against current documentation
> Whether Polis accepts IdP-initiated SAML logins, and how it turns one into an OIDC flow toward Kratos, is version-specific. Check the Polis documentation and test login CSRF against your deployment before enabling it.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Portal tile gives "InResponseTo does not match" or "unsolicited response" | SP rejects IdP-initiated SSO (correct default); switch the tile to a bookmark link |
| Tile works, but users land on the home page | RelayState missing, not echoed, or not a local path |
| Users report being logged in as someone else | Login CSRF via unsolicited responses, or a shared device |
| A captured response works repeatedly | No replay cache, or a per-instance cache behind a load balancer |
| After login, users end up on a phishing page | SP follows absolute RelayState URLs |

## Debugging

- Check `InResponseTo` on the response and on the assertion's `SubjectConfirmationData`: absent means unsolicited.
- Check the RelayState in the posted form and where the SP redirected afterwards (hop 3 `Location` in the demo).
- To test login CSRF, capture a response from one account and post it from a fresh browser, as `idpinit.py` does; the SP must refuse it.
- Post the same response twice to test replay protection.

## When to use IdP-initiated SSO

| Situation | Choice |
|---|---|
| Portal can link to a URL | Bookmark link to the SP, SP-initiated login |
| Vendor portal can only post responses, low-risk app | Allow unsolicited, local RelayState only, shared replay cache, visible identity |
| High-risk app (finance, admin) | Do not accept unsolicited responses |
| Federation with many IdPs | SP-initiated with discovery ([[01 - Why Enterprises Still Use SAML]]) |

## Key takeaways

- IdP-initiated SSO posts an unsolicited `Response` with no `InResponseTo`; the profile allows it, and `crewjam/saml` rejects it unless `AllowIDPInitiated` is set.
- Without a request to match, the SP cannot tell whether this browser started a login, so any valid response posted to the ACS creates a session.
- Mallory's own unsolicited response, posted from Asha's browser, logged Asha in as `mallory@example.net`; a replay cache stopped only the second use.
- With IdP-initiated off, the same attack using an SP-initiated response failed, because the request state lives in a cookie in Mallory's browser.
- RelayState in unsolicited responses is attacker-controllable; `crewjam/saml` follows only local paths and sent the user to `/` instead of `evil.example`.
- Give users portal tiles by linking to the SP, which then runs SP-initiated SSO.

## Common misconceptions

- **"A signed response is safe to accept."** The signature proves the IdP issued it, not that this browser asked for it.
- **"A replay cache prevents login CSRF."** It stops reuse; the attacker uses a fresh response.
- **"RelayState is set by the IdP, so it is trusted."** Whoever posts the form chooses it.
- **"IdP-initiated is needed for portal tiles."** A link to the SP gives the same experience.

## Self-check questions

1. What must an unsolicited response not contain, according to §4.1.5?
2. In scenario 1, what did "expected []" mean?
3. Why did scenario 3 land on `/` and not on `https://evil.example/phish`?
4. In scenario 4, what did Mallory need in order to attack Asha, and what did Asha need to do?
5. Why did the replay cache in scenario 5 not prevent the attack?
6. Why did the same attack fail in scenario 6?

> [!success]- Answers
> 1. An `InResponseTo` attribute, on the response or on any bearer `SubjectConfirmationData`.
> 2. The SP had no tracked requests for that browser, so no `InResponseTo` value was acceptable, including an absent one.
> 3. The SP follows unsolicited RelayState only when it is a local absolute path, and otherwise uses its default location.
> 4. Mallory needed an account at the same IdP and a way to make Asha's browser post a form (a link to her page). Asha only had to visit the page.
> 5. It records assertion IDs, so it rejected the reuse, but the first use of a fresh response is accepted, and Mallory can get a fresh response at will.
> 6. The response's `InResponseTo` named a request tracked in Mallory's browser; Asha's browser had no matching tracking cookie, and unsolicited responses were not allowed.

## Exercises

1. Make the SP answer an unsolicited response by starting an SP-initiated login instead of creating a session. Rerun scenario 4 and confirm Asha's browser ends up logged in as Asha (or at the IdP login page), not as Mallory.
2. Replace the local-path RelayState rule with an allowlist of keys (`hello`, `reports`) mapped to paths, and reconfigure Keycloak's IdP-initiated RelayState to use a key.
3. Run two SP instances behind a small proxy, each with its own in-memory replay cache, and show that a replay succeeds when it hits the other instance.
4. Set the Keycloak client's Home URL to `http://app.example.com:20610/hello`, open it from the account console's applications list as a tile would, and capture the resulting flow.

## What changed in your mental model?

Before: IdP-initiated SSO is a convenience variant of the same flow. After: it removes the binding between a login and the browser that started it, which turns any IdP user into a potential login-CSRF attacker against any other. Replay caches and RelayState rules reduce the damage, but only SP-initiated flows restore the binding, and portals can use them through plain links.

## Can you explain this to a teammate?

A product manager asks to "enable IdP-initiated SSO, the customer wants Okta tiles". Using scenarios 4 to 6 of the demo, explain in two minutes what risk that introduces and how to give the customer tiles without it.

## Red-team this design

> An HR application accepts IdP-initiated SSO from customer IdPs. It uses the RelayState as the post-login URL when it starts with the application's hostname. It has a per-instance in-memory replay cache across six instances. When a user already has a session and a new valid response arrives, the application switches the session to the new user silently.

What can go wrong?

> [!success]- Discussion
> - **Login CSRF and session swapping:** any employee of the customer can inject their own response into a colleague's browser. Because existing sessions are silently replaced, even a logged-in victim is switched to the attacker's account (or vice versa), and may enter salary or bank data into it.
> - **Hostname prefix check:** "starts with the hostname" accepts `https://hr.example.com.evil.example/` and similar. Compare parsed origin exactly or accept only paths or keys.
> - **Per-instance replay cache:** a replayed response succeeds with probability 5/6 per attempt. Share the cache (with expiry at the assertion's `NotOnOrAfter`).
> - **Fix:** turn unsolicited responses into SP-initiated logins, never replace an existing session with a different subject without explicit user confirmation, and use a shared replay cache.

## Common interview and system-design question

*"What is the security difference between SP-initiated and IdP-initiated SAML SSO?"* A strong answer explains that IdP-initiated responses have no `InResponseTo`, so the SP cannot bind the response to the browser's own login attempt; describes the login CSRF attack using a legitimate IdP account; notes that a replay cache stops reuse but not injection; covers RelayState open redirects; and recommends SP-initiated flows with portal tiles as plain links, or converting unsolicited responses into SP-initiated logins.

## What to build next

Read [[08 - SAML Validation Rules]] for the complete checklist an SP runs on every response, with each check failed on purpose.

**Next:** [[08 - SAML Validation Rules]]
