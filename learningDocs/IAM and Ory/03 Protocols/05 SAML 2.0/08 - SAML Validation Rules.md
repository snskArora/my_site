#iam-ory #protocols

# SAML validation rules

> [!abstract] What you will learn
> - The complete list of checks an SP must run on every SAML response, and which spec section requires each one.
> - What each check looks like when it fails, using one real Keycloak 26.8.2 response run through `crewjam/saml` v0.6.3 under a fake clock and altered settings.
> - How clock skew really behaves: which timestamp fails first, and why a freshly generated IdP certificate made a 170-second skew fatal.
> - Which signature layouts are acceptable (response signed, assertion signed, or both) and why stripping all signatures must fail.
> - Where the specification and the library differ (replay detection, unknown conditions, certificate expiry), and what to configure.
> - A checklist to review any SAML SP implementation against.

## The problem

A SAML response is attacker-reachable input: anyone can post anything to the ACS URL. The signature only proves that the IdP produced some XML at some point. Whether that XML is meant for this SP, for this login, right now, is decided by a dozen further checks, and every one of them has been skipped by some real implementation. The attacks in earlier chapters each exploit a missing check: signature wrapping exploits checking one element and using another ([[02 - XML and XML Signatures for Non-XML People]]), login CSRF (cross-site request forgery) exploits the missing request binding ([[07 - IdP-Initiated SSO and RelayState]]), and replay exploits missing ID tracking.

This chapter lists all the checks and fails each one on purpose against one captured response.

## The checklist

The Web Browser SSO profile says the SP "MUST" ([saml-profiles-2.0-os §4.1.4.3](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf), as amended by errata E26):

- "Verify any signatures present on the assertion(s) or the response"
- "Verify that the Recipient attribute in the bearer `<SubjectConfirmationData>` matches the assertion consumer service URL to which the `<Response>` or artifact was delivered"
- "Verify that the NotOnOrAfter attribute in the bearer `<SubjectConfirmationData>` has not passed, subject to allowable clock skew between the providers"
- "Verify that the InResponseTo attribute in the bearer `<SubjectConfirmationData>` equals the ID of its original `<AuthnRequest>` message, unless the response is unsolicited"
- "Verify that any assertions relied upon are valid in other respects", and "each assertion, if more than one is present, MUST be evaluated independently"

Collected from all the sections that apply, an SP's full list is:

| # | Check | Source |
|---|---|---|
| 1 | Parse safely: no DTDs or external entities, size limits | [[02 - XML and XML Signatures for Non-XML People]] |
| 2 | A signature from the IdP's metadata key protects each assertion used (on the assertion or on the response) | profiles §4.1.4.5 as amended by errata E26 |
| 3 | Use only the elements the verified signature covers | xmldsig best practices; [[02 - XML and XML Signatures for Non-XML People]] |
| 4 | `Destination` of a signed response equals the URL it was received at | bindings §3.5.5.2 |
| 5 | `InResponseTo` equals a request this browser started (or is absent and unsolicited responses are allowed) | profiles §4.1.4.3 |
| 6 | `Issuer` equals the IdP entity ID; `StatusCode` is `Success` | profiles §4.1.4.2; core §3.2.2 |
| 7 | Bearer `SubjectConfirmationData`: `Recipient`, `NotOnOrAfter`, `InResponseTo` | profiles §4.1.4.3 |
| 8 | `Conditions`: `NotBefore`, `NotOnOrAfter`, with limited skew; unknown conditions mean reject | core §2.5.1.1, §2.5.1.2 |
| 9 | `AudienceRestriction` contains this SP's entity ID | core §2.5.1.4 |
| 10 | Assertion ID not seen before, kept until it expires | profiles §4.1.4.5 |
| 11 | Authentication context meets policy, if the SP requires one | [[03 - Assertions, Subjects, NameID and Conditions]] |

## Seeing it: one response, seventeen verdicts

The demo uses the shared harness (`demos/03-protocols/05-00-saml-lab/`: Keycloak 26.8.2 distribution on OpenJDK 21, Go SP on `github.com/crewjam/saml` v0.6.3, Go 1.27.4, Python 3.13). `capture.py` logs Asha in through the SP and stops before the browser posts the response, keeping the response and the `AuthnRequest` ID. It does this twice: once with the signing Keycloak derived from the SP's metadata (response and assertion), once with Keycloak set to sign only the response. Then `validate/main.go` feeds the captured XML to `crewjam/saml`'s `ParseXMLResponse` in a loop, changing one thing per case: the SP's clock (a fake clock set relative to `IssueInstant`), the pending request IDs, the SP's entity ID or ACS URL, the XML itself, or the replay cache.

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
source ../05-00-saml-lab/env.sh
trap cleanup EXIT
rm -rf "$RUN"
kc_start > /dev/null
sp_start app 20610
python3 "$LAB/setup.py" client http://app.example.com:20610/saml/metadata saml.encrypt=false > /dev/null
python3 capture.py "$RUN/both-signed"
python3 "$LAB/setup.py" client http://app.example.com:20610/saml/metadata saml.encrypt=false saml.assertion.signature=false > /dev/null
python3 capture.py "$RUN/response-signed"
(cd validate && go run . "$RUN/idp-metadata.xml" "$RUN/both-signed" "$RUN/response-signed")
```

The heart of `validate/main.go`, one `ServiceProvider` per case:

```go
func run(c tc, issued time.Time) {
	acsURL, _ := url.Parse(acs)
	if c.acs != "" {
		acsURL, _ = url.Parse(c.acs)
	}
	sp := saml.ServiceProvider{EntityID: entityID, AcsURL: *acsURL, IDPMetadata: md, Clock: dsig.NewFakeClockAt(issued.Add(c.offset))}
	sp.IgnoreCertificateExpiry = c.noCert
	if c.entity != "" {
		sp.EntityID = c.entity
	}
	if c.replay {
		cache.Clock = sp.Clock
		sp.ReplayCache = cache
	}
	a, err := sp.ParseXMLResponse([]byte(c.xml), c.reqIDs, *acsURL)
	...
}
```

and the edits, done on the raw XML text:

```go
	sigs := sig.FindAllStringIndex(both, -1)
	noRespSig := both[:sigs[0][0]] + both[sigs[0][1]:]
	noSigs := sig.ReplaceAllString(both, "")
	tampered := strings.Replace(both, "asha@example.com", "ravi@example.com", 1)
```

Output (Keycloak 26.8.2, crewjam/saml v0.6.3, Go 1.27.4, captured 2026-11-29):

```text
Response IssueInstant 2026-11-29T03:52:32.913Z; Conditions 2026-11-29T03:52:30.911Z .. 2026-11-29T03:53:30.911Z; SubjectConfirmationData NotOnOrAfter 2026-11-29T03:57:30.911Z
IdP signing certificate valid from 2026-11-29T03:50:50Z
crewjam/saml allows MaxClockSkew=3m0s, MaxIssueDelay=1m30s

as received, 1s after issue                                ACCEPT G-5c814b28...
SP clock 80s ahead                                         ACCEPT G-5c814b28...
SP clock 100s ahead                                        REJECT response IssueInstant expired at 2026-11-29 03:54:02.913 +0000 UTC
SP clock 30s behind                                        ACCEPT G-5c814b28...
SP clock 170s behind                                       REJECT cannot validate signature on Response: Cert is not valid at this time
SP clock 170s behind, certificate validity ignored         ACCEPT G-5c814b28...
SP clock 190s behind, certificate validity ignored         REJECT response IssueInstant 2026-11-29 03:52:32.913 +0000 UTC is in the future
no pending request (unsolicited not allowed)               REJECT `InResponseTo` does not match any of the possible request IDs (expected [])
pending request is a different one                         REJECT `InResponseTo` does not match any of the possible request IDs (expected [id-someone-elses-request])
SP has a different entityID (audience)                     REJECT assertion Conditions AudienceRestriction does not contain "http://app2.example.com:20611/saml/metadata"
received at a different ACS URL (Destination)              REJECT `Destination` does not match requested URL or AcsURL (destination "http://app.example.com:20610/saml/acs", requested "http://app2.example.com:20611/saml/acs", acs "http://app2.example.com:20611/saml/acs")
email attribute edited                                     REJECT cannot validate signature on Response: Signature could not be verified
all signatures removed                                     REJECT signature element not present
Response signature removed, Assertion still signed         ACCEPT G-5c814b28...
Keycloak set to sign only the Response                     ACCEPT G-08e3e701...
replay cache on: first use                                 ACCEPT G-5c814b28...
replay cache on: same Response again                       REJECT assertion "ID_e8e49067-0652-40bd-8942-00086880d12e": assertion has already been used
```

A second run gave the same seventeen verdicts with different IDs, timestamps and NameIDs. The certificate-dependent case depends on how long before the login Keycloak generated its realm key: in the captured run the certificate was generated about 100 seconds before the response was issued.

## Reading the output

### Time

The response has four relevant instants: `IssueInstant` `03:52:32.913`, the `Conditions` window `03:52:30.911` to `03:53:30.911` (60 seconds), the bearer confirmation deadline `03:57:30.911` (5 minutes), and the IdP certificate's `notBefore` `03:50:50`. `crewjam/saml` adds two constants: `MaxClockSkew` 180 seconds and `MaxIssueDelay` 90 seconds.

- **80 seconds ahead: accepted.** Already past the `Conditions` `NotOnOrAfter` (`03:53:30.911`, reached at 58 seconds), but within the 180-second skew allowance.
- **100 seconds ahead: rejected by `IssueInstant`,** not by `Conditions`. `crewjam/saml` refuses a response whose `IssueInstant` is more than 90 seconds old ("expired at `03:54:02.913`", exactly `IssueInstant` plus 90 seconds), which is a library policy rather than a spec rule. The SAML specs give no maximum age for `IssueInstant`; they leave validity to `NotOnOrAfter` values and "allowable clock skew between the providers". So the effective lifetime of this response at this SP is 90 seconds, set by the SP, not the 60 seconds or 5 minutes set by the IdP.
- **30 seconds behind: accepted.** `NotBefore` is 2 seconds before `IssueInstant`, and skew covers the rest.
- **170 seconds behind: rejected by the certificate.** The SP's clock read `03:49:42`, before the IdP certificate's `notBefore` of `03:50:50`. The demo created the realm (and Keycloak generated its key and self-signed certificate) about 100 seconds before the login. `crewjam/saml` enforces certificate validity by default, so a slow SP clock plus a fresh certificate gives "Cert is not valid at this time", a message that points nowhere near clocks.
- **170 seconds behind, certificate check off: accepted.** With `IgnoreCertificateExpiry`, the skew allowance carries it.
- **190 seconds behind: rejected,** `IssueInstant` "is in the future" by more than the 180-second skew.

> [!warning] Trap: fresh certificates and slow clocks
> After an IdP rotates to a certificate whose `notBefore` is "now", SPs whose clocks run behind reject every login until their clock passes `notBefore`, even though all SAML timestamps are within skew. IdPs can avoid this by backdating `notBefore` by a few minutes; SPs avoid it with NTP (Network Time Protocol) clock synchronisation. Errata E69 leaves enforcing certificate validity to the relying party ([[04 - Metadata and Certificates]]).

### Request binding, audience and destination

- **No pending request / a different request: rejected.** The `InResponseTo` (both on the response and in the assertion's confirmation data) must match an ID the SP tracked for this browser. This is check 5 and the defence against injected responses.
- **Different entity ID: rejected** with "AudienceRestriction does not contain" `app2`'s entity ID. The same IdP signs assertions for every SP; without this check, an assertion for `app2` would log the user in at `app`, and a malicious `app2` could use assertions it receives to log in elsewhere as the user.
- **Different ACS URL: rejected** on `Destination`. This is the bindings rule that a signed message's `Destination` "MUST" match where it was received (§3.5.5.2). `crewjam/saml` also checks `Recipient` in the confirmation data against the ACS URL.

### Signatures

- **One attribute edited (`asha@` to `ravi@`): rejected,** "Signature could not be verified". The digest of the signed content no longer matches.
- **All signatures removed: rejected,** "signature element not present". An SP that treats "no signature" as "nothing to verify" accepts anything; the profile's "Verify any signatures present" must be read together with §4.1.4.5, which requires every POST-delivered assertion to be protected by a signature.
- **Response signature removed, assertion still signed: accepted.** The assertion's own signature satisfies E26 ("signing each individual `<Assertion>` element or ... signing the `<Response>` element"). The response-level fields (`Destination`, `InResponseTo`, `Status`) are now unsigned, so the SP must rely on the signed assertion's `Recipient` and `InResponseTo` for those checks.
- **Response signed, assertion unsigned (Keycloak setting changed): accepted.** The response signature covers the embedded assertion.

### Replay

With a replay cache, the first use was accepted and the second rejected with "assertion has already been used". Without one, `crewjam/saml` v0.6.3 would accept the same response repeatedly within its time window (as [[07 - IdP-Initiated SSO and RelayState]] showed for unsolicited responses). The profile requires the SP to maintain "the set of used ID values for the length of time for which the assertion would be considered valid based on the NotOnOrAfter attribute in the `<SubjectConfirmationData>`" (§4.1.4.5). Note that for this Keycloak assertion that is 5 minutes, not the 60-second `Conditions` window.

## Standard versus implementation

| Topic | Specification | `crewjam/saml` v0.6.3 default | What to configure |
|---|---|---|---|
| Replay detection | MUST (profiles §4.1.4.5) | Off (`ReplayCache` nil) | Set a shared `ReplayCache` |
| Unknown conditions | MUST reject (core §2.5.1.1) | Ignored | Set `RejectUnknownConditions` |
| Certificate validity | Relying party's choice (errata E69) | Enforced | Keep, and run NTP; `IgnoreCertificateExpiry` only as a deliberate decision |
| Maximum response age | Not specified | 90 s (`MaxIssueDelay`) | Library constant; mind slow login pages |
| Clock skew | "allowable clock skew" | 180 s (`MaxClockSkew`) | Library constant |
| Unsolicited responses | Allowed (profiles §4.1.5) | Rejected unless `AllowIDPInitiated` | Keep rejected |
| SHA-1 signatures | Allowed by SAML 2.0 | Accepted unless `RejectSHA1Signatures` | Set it; [[02 - XML and XML Signatures for Non-XML People]] |

> [!info] Standard versus implementation: Keycloak's two windows
> Keycloak 26.8.2's confirmation `NotOnOrAfter` (5 minutes) lies outside its `Conditions` `NotOnOrAfter` (60 seconds), although core §2.4.1.2 says it "SHOULD fall within" ([[03 - Assertions, Subjects, NameID and Conditions]]). SPs that check only one window get different effective lifetimes from the same assertion.

## How it looks in Ory

In the open-source stack, Ory Polis performs these checks on customer responses before it issues OAuth codes to Kratos ([[01 - Ory Polis - Enterprise SSO as OAuth]]). Kratos then validates Polis's ID token, the OIDC version of the same list: signature, `iss`, `aud`, `exp`, `nonce` ([[02 - ID Tokens and Their Validation]]). Testing your deployment means running this chapter's failure cases against Polis, not just against a library: altered signatures, wrong audience, replays and skewed clocks.

> [!question] Verify against current documentation
> Polis's clock skew, replay handling and certificate expiry behaviour are not listed here because they are release-specific. Measure them with captured responses against your deployed version.

## Failure modes

| Error (as `crewjam/saml` words it) | Check | First thing to look at |
|---|---|---|
| "IssueInstant expired" | Response age | SP clock ahead, or login page left open over 90 s before posting |
| "is in the future" | Time | SP clock behind |
| "Cert is not valid at this time" | Certificate validity | Fresh IdP certificate plus slow SP clock, or expired certificate |
| "`InResponseTo` does not match" | Request binding | Tracking cookie lost, IdP-initiated login, second tab |
| "AudienceRestriction does not contain" | Audience | IdP configured with SP's URL instead of entity ID |
| "`Destination` does not match" | Destination | SP behind a proxy that changes scheme or host; configure the external URL |
| "Signature could not be verified" | Signature | Altered message, or the IdP signs with a key not in the SP's metadata copy |
| "signature element not present" | Signature | IdP signing turned off, or encrypted assertion not decrypted first |
| "assertion has already been used" | Replay | Double form submit, browser back button, or a real replay |

## Debugging

- Log the library's private error (`InvalidResponseError.PrivateErr` in `crewjam/saml`); users only see a generic failure.
- Put the response's four timestamps next to the SP's clock, as the first line of the demo output does.
- Capture a failing response and replay it offline under a fake clock, as `validate/main.go` does, to separate clock problems from configuration problems.
- Compare `Destination`, `Recipient` and `Audience` byte for byte with the SP's configured ACS URL and entity ID (scheme, port, trailing slash).

## When to use which strictness

| Setting | Use when |
|---|---|
| Default `crewjam/saml` plus replay cache, unknown conditions rejected, SHA-1 rejected | Normal production SP |
| `IgnoreCertificateExpiry` | Only after a written decision, for an IdP that cannot rotate in time; set an end date |
| Longer skew (fork or wrapper) | Never as a first response; fix clocks |
| `AllowIDPInitiated` | Only with the safeguards in [[07 - IdP-Initiated SSO and RelayState]] |

## Key takeaways

- An SP must check signatures, destination, request binding, issuer, status, bearer confirmation, conditions, audience and replay, on every response.
- One real response failed in ten different ways, each with a specific `crewjam/saml` error, and passed in seven.
- The effective lifetime was set by the SP's 90-second `IssueInstant` limit, not by Keycloak's 60-second or 5-minute windows.
- A fresh IdP certificate and an SP clock 170 seconds behind caused "Cert is not valid at this time".
- Either the response or the assertion signature is sufficient under errata E26; no signature must always fail.
- `crewjam/saml` v0.6.3 needs `ReplayCache` and `RejectUnknownConditions` set to meet the specification.

## Common misconceptions

- **"If the signature verifies, the response is valid."** It is one of about ten checks.
- **"Clock skew errors always mention time."** A fresh certificate turned skew into a signature error.
- **"The IdP decides how long an assertion is valid."** The SP's own policy can shorten it, and must track replays for as long as it accepts it.
- **"Removing the response signature breaks the response."** Not if the assertion is signed; the SP must then not trust unsigned response-level fields.

## Self-check questions

1. Which five things does profiles §4.1.4.3 say the SP MUST verify?
2. Why did "SP clock 80s ahead" pass although the `Conditions` window had closed?
3. Why did "SP clock 100s ahead" fail, and is that rule in the SAML specification?
4. What made the "170s behind" case fail, and why is the error message misleading?
5. After the response signature is removed but the assertion stays signed, which response fields can no longer be trusted?
6. For how long must this SP remember a Keycloak assertion ID, according to §4.1.4.5?

> [!success]- Answers
> 1. Signatures present on the assertions or the response; bearer `Recipient`; bearer `NotOnOrAfter` (with skew); bearer `InResponseTo` (absent for unsolicited); and that assertions relied upon are valid in other respects.
> 2. `crewjam/saml` allows 180 seconds of clock skew on `NotOnOrAfter`.
> 3. The response's `IssueInstant` was more than 90 seconds old (`MaxIssueDelay`). It is a library policy; the specs set no maximum `IssueInstant` age.
> 4. The SP's clock was before the IdP certificate's `notBefore`, and the library enforces certificate validity. The message says the certificate is invalid, not that the clock is wrong.
> 5. `Destination`, the response's `InResponseTo`, `Status` and anything else outside the signed assertion.
> 6. Until the bearer `SubjectConfirmationData` `NotOnOrAfter`, here 5 minutes after issue.

## Exercises

1. Add cases to `validate/main.go` for: a second, unsigned assertion appended to the response (expect rejection), and `Issuer` changed in the unsigned response with the assertion signed.
2. Set `RejectUnknownConditions`, add a `<saml:OneTimeUse/>` condition to a response (it will break the signature: sign it yourself with a test IdP key, or run it through `crewjam/saml`'s IdP package), and record the verdict with and without the option.
3. Measure how long a real user can leave the Keycloak login page open before posting, and still be accepted. Which limit applies: Keycloak's session code, `MaxIssueDelay`, or `Conditions`?
4. Write the checklist above as test cases for your own SP framework and run them against it.

## What changed in your mental model?

Before: SAML validation is signature verification. After: it is a list of independent checks, each with its own attack if skipped, and the library's defaults, the IdP's timestamps and the SP's clock combine into an effective policy that only testing reveals. A captured response and a fake clock are enough to test all of it offline.

## Can you explain this to a teammate?

A teammate sees "Cert is not valid at this time" only on one SP server after an IdP certificate change. Using the 170-second rows of the demo output, explain in two minutes what is going on and the two ways to fix it.

## Red-team this design

> An SP's ACS handler verifies the first `Signature` element it finds in the document, takes the NameID from the first `Assertion` element, allows 15 minutes of clock skew "because customers' clocks are bad", ignores `Destination` because it sits behind several proxies, and keeps a replay cache of response IDs for 60 seconds.

What can go wrong?

> [!success]- Discussion
> - **First signature, first assertion:** classic signature wrapping: a signed genuine assertion moved elsewhere in the document, and an unsigned forged assertion first ([[02 - XML and XML Signatures for Non-XML People]]). Use only what the verified signature references.
> - **15 minutes of skew:** stretches every captured assertion's usable life and the replay window, while the 60-second replay cache forgets IDs long before the assertions expire. Replay cache retention must cover the full acceptance window, and it should key on assertion IDs, not only response IDs.
> - **No `Destination`:** responses addressed to another SP of the same IdP can be posted here if other checks are loose. Configure the external ACS URL instead.
> - **Fix:** a maintained library with default strictness, a shared replay cache with retention up to the bearer `NotOnOrAfter` plus skew, NTP everywhere, and the failure cases in this chapter as automated tests.

## Common interview and system-design question

*"What must a SAML SP validate on an incoming response?"* A strong answer lists safe parsing, signature verification with the metadata key using only signed content, `Destination`, `InResponseTo` bound to the browser's request, `Issuer` and `Status`, bearer `Recipient` and `NotOnOrAfter`, `Conditions` with bounded skew, audience, replay tracking for the assertion's lifetime, and authentication context if required; mentions XSW and login CSRF as the attacks behind some of them; and notes that libraries differ from the spec on replay, unknown conditions and certificate expiry.

## What to build next

Read [[09 - Single Logout and Its Limits]] to see what happens at the other end of the session, when the user logs out of one SP and expects to be logged out of all.

**Next:** [[09 - Single Logout and Its Limits]]
