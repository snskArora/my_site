#iam-ory #protocols

# Assertions, subjects, NameID and conditions

> [!abstract] What you will learn
> - The anatomy of a real SAML assertion issued by Keycloak 26.8.2, element by element, and what each element promises.
> - `Subject`, `NameID` and `SubjectConfirmation`: who the assertion is about, and how the SP confirms that the browser presenting it is allowed to.
> - `Conditions`: the validity window and the audience restriction, and how the SP must evaluate them.
> - `AuthnStatement` and `AttributeStatement`: how and when the user authenticated, and what the IdP says about them.
> - The NameID formats (persistent, transient, email, unspecified), measured on two SPs and two logins each, and which one to key accounts on.
> - The SAML equivalents of the JWT claims you already know.

## The problem

In [[11 - JWT Anatomy]] you learned to read a token as a set of claims: `iss`, `sub`, `aud`, `exp`, `iat`. A SAML assertion carries the same kind of information, but spread across nested XML elements with their own names and rules, and with more options: several identifier formats, conditions that must be evaluated, separate validity windows for the assertion and for its delivery. An SP that reads the wrong field, or keys its user accounts on the wrong identifier, ends up merging two people into one account or locking a user out after an IdP change.

This chapter reads one real assertion end to end and then measures what identifier each NameID format gives two different SPs.

## The assertion, annotated

This assertion is from the capture in [[06 - SP-Initiated SSO Annotated]] (Keycloak 26.8.2, captured 2026-11-29; the signature is shortened, and IDs and timestamps change every run):

```xml
<saml:Assertion ID="ID_233b6048-f49d-401d-a336-7f619f90d53b" IssueInstant="2026-11-29T03:52:03.093Z" Version="2.0">
  <saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer>
  <dsig:Signature xmlns:dsig="http://www.w3.org/2000/09/xmldsig#">...</dsig:Signature>
  <saml:Subject>
    <saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient">G-667da592-008c-4397-bdf4-1a658f6f60bc</saml:NameID>
    <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
      <saml:SubjectConfirmationData InResponseTo="id-8a72dc6ebe236def54c513e9e27d69e50c96b116" NotOnOrAfter="2026-11-29T03:57:01.093Z" Recipient="http://app.example.com:20610/saml/acs"/>
    </saml:SubjectConfirmation>
  </saml:Subject>
  <saml:Conditions NotBefore="2026-11-29T03:52:01.093Z" NotOnOrAfter="2026-11-29T03:53:01.093Z">
    <saml:AudienceRestriction>
      <saml:Audience>http://app.example.com:20610/saml/metadata</saml:Audience>
    </saml:AudienceRestriction>
  </saml:Conditions>
  <saml:AuthnStatement AuthnInstant="2026-11-29T03:52:03.096Z" SessionIndex="cJOHyCzDLKgDfPBezG0588NL::e137eb99-b193-4865-85d2-9a5aada2142e" SessionNotOnOrAfter="2026-11-29T13:52:03.096Z">
    <saml:AuthnContext>
      <saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:unspecified</saml:AuthnContextClassRef>
    </saml:AuthnContext>
  </saml:AuthnStatement>
  <saml:AttributeStatement>
    <saml:Attribute FriendlyName="givenName" Name="givenName" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:basic">
      <saml:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">Asha</saml:AttributeValue>
    </saml:Attribute>
    <saml:Attribute FriendlyName="groups" Name="groups" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:basic">
      <saml:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">engineering</saml:AttributeValue>
    </saml:Attribute>
    <saml:Attribute FriendlyName="email" Name="email" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:basic">
      <saml:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">asha@example.com</saml:AttributeValue>
    </saml:Attribute>
  </saml:AttributeStatement>
</saml:Assertion>
```

```mermaid
flowchart TB
    A["Assertion: ID, IssueInstant, Version"] --> I["Issuer: who says it"]
    A --> S["Signature: integrity and origin"]
    A --> SU["Subject: who it is about"]
    SU --> N["NameID: identifier and format"]
    SU --> SC["SubjectConfirmation bearer: who may present it, where, until when, for which request"]
    A --> C["Conditions: validity window and audience"]
    A --> AS["AuthnStatement: when and how the user logged in, IdP session index"]
    A --> AT["AttributeStatement: facts about the user"]
```

### The envelope: `ID`, `IssueInstant`, `Version`, `Issuer`

`ID` must be unique with negligible collision probability ([saml-core-2.0-os §1.3.4](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)); SPs record it to detect replays ([[08 - SAML Validation Rules]]). `IssueInstant` is in UTC. `Issuer` is the IdP's entity ID, and in the Web Browser SSO profile "Each assertion's `<Issuer>` element MUST contain the unique identifier of the issuing identity provider" ([saml-profiles-2.0-os §4.1.4.2](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)). The SP compares it with the entity ID in the metadata it trusts. Core is careful to add that it "defines no particular relationship between the entity represented by this element and the signer of the assertion" (§2.3.3): the SP must link the two itself, by verifying with the key published for that issuer.

### `Subject`

The `Subject` holds an identifier and one or more `SubjectConfirmation` elements. SAML defines three confirmation methods ([saml-profiles §3](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)): holder-of-key (the presenter proves possession of a key), sender-vouches, and **bearer**: whoever holds the assertion may present it. Browser SSO uses bearer, the same model as a bearer access token ([[10 - Tokens vs Sessions]]). Because possession is enough, the profile pins down where and when it may be presented. The bearer `SubjectConfirmationData` "MUST contain ... a Recipient attribute containing the service provider's assertion consumer service URL and a NotOnOrAfter attribute"; it "MUST NOT contain a NotBefore attribute"; and if the response answers an `AuthnRequest`, "the InResponseTo attribute MUST match the request's ID" (§4.1.4.2). Errata E52 clarified that this `NotOnOrAfter` "limits the window during which the assertion can be confirmed by the relying party" ([Errata 05, E52](https://docs.oasis-open.org/security/saml/v2.0/errata05/os/saml-v2.0-errata05-os.html)).

| `SubjectConfirmationData` attribute | Value here | The SP checks |
|---|---|---|
| `Recipient` | `http://app.example.com:20610/saml/acs` | Equals the ACS URL it was delivered to |
| `NotOnOrAfter` | IssueInstant + about 5 minutes | Not passed, allowing for clock skew |
| `InResponseTo` | `id-8a72...` | Equals the ID of an `AuthnRequest` this browser started |

### `Conditions`

"Conditions that MUST be evaluated when assessing the validity of and/or when using the assertion" ([saml-core §2.3.3](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)). The evaluation rules are strict: if any condition is invalid the assertion is Invalid; if one "cannot be evaluated, or if an element is encountered that is not understood", it is Indeterminate; and "An assertion that is determined to be Invalid or Indeterminate MUST be rejected" (§2.5.1.1).

- **`NotBefore` / `NotOnOrAfter`.** `NotOnOrAfter` "specifies the time instant at which the validity interval has ended", so the instant itself is already invalid (§2.5.1.2). Here the window is `03:52:01.093` to `03:53:01.093`: Keycloak backdated `NotBefore` two seconds before `IssueInstant` and set a 60-second window.
- **`AudienceRestriction`.** "evaluates to Valid if and only if the SAML relying party is a member of one or more of the audiences specified" (§2.5.1.4). The audience is the SP's entity ID, not its URL. This is SAML's `aud`.
- Other conditions exist: `OneTimeUse` and `ProxyRestriction` (§2.5.1.5, §2.5.1.6). An SP that does not understand one must, by §2.5.1.1, reject the assertion. `crewjam/saml` v0.6.3 ignores unknown conditions unless `RejectUnknownConditions` is set, a deliberate deviation documented in its option comment ("It is off by default").

> [!info] Standard versus implementation: two windows that disagree
> Core says the `SubjectConfirmationData` window "SHOULD fall within the overall assertion validity period as specified by the `<Conditions>` element's NotBefore and NotOnOrAfter attributes" ([saml-core §2.4.1.2](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)). In this Keycloak 26.8.2 capture the confirmation window ends at `03:57:01`, four minutes after the conditions window ends at `03:53:01`. An SP must therefore check both: the effective deadline is the earlier one, plus whatever clock skew it allows.

### `AuthnStatement`

The IdP's statement "that the assertion subject was authenticated by a particular means at a particular time" (§2.7.2).

| Attribute | Value here | Meaning |
|---|---|---|
| `AuthnInstant` | `03:52:03.096Z` | When Asha authenticated. With SSO this can be hours earlier than `IssueInstant`; it is SAML's `auth_time` |
| `SessionIndex` | `cJOH...::e137...` | Names the IdP session; needed for single logout ([[09 - Single Logout and Its Limits]]). The profile requires it if the IdP supports single logout (§4.1.4.2) |
| `SessionNotOnOrAfter` | IssueInstant + 10 hours | When the IdP considers the session over. The SP "SHOULD" discard its session at that time (saml-profiles §4.1.4.3) |
| `AuthnContextClassRef` | `...ac:classes:unspecified` | How she authenticated. Keycloak sent `unspecified` although she typed a password. An SP that needs proof of MFA must request a class and check it; see [[05 - Session Lifetimes, Reauthentication and Step-Up]] |

### `AttributeStatement`

Each `Attribute` has a `Name`, an optional `FriendlyName` and a `NameFormat`. Keycloak used the `basic` format with simple names (`email`, `givenName`, `groups`), because the demo's protocol mappers were configured that way. Federations usually use the `uri` format with standard object identifier names, defined by the X.500/LDAP attribute profile ([saml-profiles §8.2](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)). Match on `Name` plus `NameFormat`; `FriendlyName` is a display label.

> [!warning] Trap: attribute order and repetition
> Across two runs of the demo, Keycloak emitted the same three attributes in a different order. With Keycloak's default `role_list` client scope it also emits one separate `Attribute` element named `Role` per role instead of one multi-valued attribute (seen in an early run before the demo removed that scope). Code that takes "the first `email` attribute" or assumes one element per name breaks on real IdPs. Collect all values for a name.

### SAML versus JWT claims

| JWT / OIDC claim | SAML equivalent |
|---|---|
| `iss` | `Issuer` |
| `sub` | `Subject/NameID` (and its `Format`, `NameQualifier`, `SPNameQualifier`) |
| `aud` | `Conditions/AudienceRestriction/Audience` |
| `exp` | `Conditions/@NotOnOrAfter` and bearer `SubjectConfirmationData/@NotOnOrAfter` |
| `nbf` | `Conditions/@NotBefore` |
| `iat` | `@IssueInstant` |
| `jti` | `@ID` |
| `nonce` | `SubjectConfirmationData/@InResponseTo` (binds to the request) |
| `auth_time` | `AuthnStatement/@AuthnInstant` |
| `acr` | `AuthnContextClassRef` |
| `sid` | `AuthnStatement/@SessionIndex` |
| Other claims | `AttributeStatement` |

## NameID formats

The identifier in `NameID` comes with a `Format` URI ([saml-core §8.3](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)):

| Format | Spec says | Use |
|---|---|---|
| `persistent` (`urn:oasis:names:tc:SAML:2.0:nameid-format:persistent`) | "a persistent opaque identifier for a principal that is specific to an identity provider and a service provider", built from "pseudo-random values that have no discernible correspondence with the subject's actual identifier"; "a non-public, pair-wise pseudonym"; at most 256 characters (§8.3.7) | The right key for an account at the SP |
| `transient` (`...:2.0:nameid-format:transient`) | "an identifier with transient semantics" that "SHOULD be treated as an opaque and temporary value" (§8.3.8) | One session only; never key accounts on it |
| `emailAddress` (`...:1.1:nameid-format:emailAddress`) | Content is an RFC 2822 `addr-spec` (§8.3.2) | Readable, but emails change and get reassigned |
| `unspecified` (`...:1.1:nameid-format:unspecified`) | "The interpretation of the content of the element is left to individual implementations" (§8.3.1) | Whatever the IdP puts there, often a username |

The SP asks for a format with `NameIDPolicy` in its `AuthnRequest` and lists acceptable ones in its metadata; the IdP decides. Persistent identifiers carry privacy rules too: they "MUST NOT be shared in clear text with providers other than the providers that have established the shared identifier" and "MUST NOT appear in log files or similar locations without appropriate controls" (§8.3.7).

## Seeing it: what each SP sees, per format

The run below uses the shared harness (`demos/03-protocols/05-00-saml-lab/`: Keycloak 26.8.2 from the official distribution on OpenJDK 21 at `idp.example.com:20600`, and two copies of a Go SP built on `github.com/crewjam/saml` v0.6.3 at `app.example.com:20610` and `app2.example.com:20611`; all hostnames resolve to 127.0.0.1 inside the scripts). For each of Keycloak's four NameID settings, it registers both SPs with that format (forcing it over the SP's request for `transient`), then logs Asha in twice to each SP with a fresh browser each time.

`run.sh`:

```bash
#!/usr/bin/env bash
# One user, two SPs, four NameID formats, two logins each: which identifier
# does each SP see?
set -u
cd "$(dirname "$0")"
source ../05-00-saml-lab/env.sh
trap cleanup EXIT
rm -rf "$RUN"
kc_start > /dev/null
sp_start app 20610
sp_start app2 20611
for fmt in persistent transient email username; do
  for sp in app.example.com:20610 app2.example.com:20611; do
    python3 "$LAB/setup.py" client "http://$sp/saml/metadata" saml.encrypt=false \
      saml_name_id_format=$fmt saml_force_name_id_format=true > /dev/null
  done
  python3 nameids.py "$fmt"
done
```

`nameids.py`:

```python
import re
import sys
sys.path.insert(0, "../05-00-saml-lab")
import lab

fmt = sys.argv[1]
print(f"== Keycloak client setting saml_name_id_format={fmt}")
for sp in ("http://app.example.com:20610", "http://app2.example.com:20611"):
    for login in (1, 2):
        b = lab.Browser(log=lambda *a: None)
        b.go(sp + "/hello")
        xml_text = next(m["xml"] for m in b.messages if m["kind"] == "SAMLResponse")
        tag = re.search(r"<saml:NameID([^>]*)>([^<]*)</saml:NameID>", xml_text)
        attrs = dict(re.findall(r'(\w+)="([^"]*)"', tag.group(1)))
        quals = {k: v for k, v in attrs.items() if k != "Format"}
        print(f"   {sp[7:]:<24} login {login}: {tag.group(2):<40} Format=...{attrs['Format'].split(':nameid-format:')[-1]}" + (f" {quals}" if quals else ""))
```

Output (Keycloak 26.8.2, crewjam/saml v0.6.3, Python 3.13, captured 2026-11-29):

```text
== Keycloak client setting saml_name_id_format=persistent
   app.example.com:20610    login 1: G-10bcab33-07a8-4ae4-91df-85bcd5924d97   Format=...persistent
   app.example.com:20610    login 2: G-10bcab33-07a8-4ae4-91df-85bcd5924d97   Format=...persistent
   app2.example.com:20611   login 1: G-67f57e0f-106b-41b1-9b25-7220cf7619ef   Format=...persistent
   app2.example.com:20611   login 2: G-67f57e0f-106b-41b1-9b25-7220cf7619ef   Format=...persistent
== Keycloak client setting saml_name_id_format=transient
   app.example.com:20610    login 1: G-a10e4bdb-82a7-4573-9808-6dea7467bf2a   Format=...transient
   app.example.com:20610    login 2: G-36fa1895-5e4a-4fb7-ae5e-b6dd17accdb6   Format=...transient
   app2.example.com:20611   login 1: G-2c1ad1af-cfbe-4797-8210-12655f04d375   Format=...transient
   app2.example.com:20611   login 2: G-e0cef017-1144-431b-9ebc-05e1917aa79d   Format=...transient
== Keycloak client setting saml_name_id_format=email
   app.example.com:20610    login 1: asha@example.com                         Format=...emailAddress
   app.example.com:20610    login 2: asha@example.com                         Format=...emailAddress
   app2.example.com:20611   login 1: asha@example.com                         Format=...emailAddress
   app2.example.com:20611   login 2: asha@example.com                         Format=...emailAddress
== Keycloak client setting saml_name_id_format=username
   app.example.com:20610    login 1: asha                                     Format=...unspecified
   app.example.com:20610    login 2: asha                                     Format=...unspecified
   app2.example.com:20611   login 1: asha                                     Format=...unspecified
   app2.example.com:20611   login 2: asha                                     Format=...unspecified
```

A second run produced the same shape with different random values: every `G-` value changes between runs because the realm is created fresh, and transient values change on every login.

### Reading the output

- **Persistent is stable per SP and different between SPs.** `app` saw `G-10bc...` on both logins, `app2` saw `G-67f5...`. That is the pair-wise pseudonym §8.3.7 describes: `app` and `app2` cannot correlate Asha by comparing identifiers. It is the right key for her account.
- **Transient changes on every login.** Four logins, four values. An SP that keyed accounts on a transient NameID would create a new account per login. Use it when the SP needs no memory of the user, or keys on an attribute instead.
- **Email is the same everywhere and readable.** Easy to integrate, but SPs can correlate Asha, and the account breaks when her address changes or is reused for another employee.
- **Keycloak's "username" setting sends `unspecified`.** The value `asha` is the username, but the format URI says nothing about it. An SP cannot know what an `unspecified` value means without out-of-band agreement.
- **No qualifiers.** Keycloak sent no `NameQualifier` or `SPNameQualifier` on any format; the spec allows omitting them when the issuer and audience make them implied (§8.3.7). Store the identifier together with the issuer's entity ID, so two IdPs that happen to issue the same value cannot collide.

> [!danger] Production-critical: key accounts on (issuer, persistent NameID)
> The account key at an SP should be the pair of the IdP's entity ID and a persistent NameID (or another stable, non-reassignable identifier the IdP guarantees). Linking accounts by email from an assertion has the same risks as linking by an unverified email claim in OIDC ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]).

## How it looks in Ory

In the open-source stack, Ory Polis receives the assertion and maps it to OAuth/OIDC claims for Kratos: the subject becomes the OIDC `sub` that Kratos stores as `<provider id>:<subject>` ([[09 - Identity Providers and the Role Map]]), and attributes become profile claims that a Kratos Jsonnet mapper turns into traits ([[01 - Ory Polis - Enterprise SSO as OAuth]]). That makes the NameID format decision directly visible in Kratos: a transient NameID would create a new Kratos identity per login.

> [!question] Verify against current documentation
> Which assertion field Polis uses as the OIDC `sub` (NameID or a mapped attribute), and how it handles transient NameIDs, is release-specific. Check the Polis documentation for the version you deploy, and test with a transient-format IdP before going live.

## Failure modes

| Symptom | Likely cause |
|---|---|
| A new account is created on every login | Accounts keyed on a transient NameID |
| Two people share one account | Accounts keyed on email or `unspecified` usernames that were reassigned, or on NameID without the issuer |
| A user loses their account after the IdP migrated | IdP changed the persistent identifier algorithm or switched format; plan migrations with the customer |
| All assertions rejected as "audience mismatch" | IdP configured with the SP's URL instead of its entity ID |
| Assertions accepted that should have expired | SP checks only one of the two `NotOnOrAfter` windows |
| SP ignores an MFA requirement | `AuthnContextClassRef` never requested or never checked |

## Debugging

- Decode an assertion and fill in the JWT-to-SAML table above for it. Most bugs are a field read from the wrong place.
- Check the `NameID` `Format` first. If it is `unspecified`, ask the IdP owner what the value is.
- Log in twice in fresh browsers and compare NameIDs, as the demo does, before deciding what to key on.
- Compare all four timestamps (`IssueInstant`, `Conditions` window, confirmation `NotOnOrAfter`, `SessionNotOnOrAfter`) with the SP's clock.

## When to use which NameID format

| Need | Format |
|---|---|
| Stable account at one SP, privacy between SPs | `persistent` |
| No account, or account keyed on an attribute the IdP guarantees stable | `transient` |
| Legacy SP that only understands email login names | `emailAddress`, with an employee ID attribute as the real key |
| Partner insists on usernames | `unspecified`, with a written agreement on what the value means |

## Key takeaways

- An assertion has an envelope (`ID`, `IssueInstant`, `Issuer`, `Signature`), a `Subject`, `Conditions` and statements.
- Browser SSO uses bearer confirmation, pinned by `Recipient`, `NotOnOrAfter` and `InResponseTo` in `SubjectConfirmationData`.
- `Conditions` gives a validity window and an audience (the SP's entity ID); an invalid or not-understood condition means reject.
- Keycloak 26.8.2 issued a 60-second conditions window but a 5-minute confirmation window; check both.
- `AuthnStatement` carries `AuthnInstant`, `SessionIndex`, `SessionNotOnOrAfter` and the authentication context; Keycloak sent `unspecified` for a password login.
- Persistent NameIDs were stable per SP and different between SPs; transient changed on every login. Key accounts on (issuer, persistent NameID).

## Common misconceptions

- **"NameID is the username."** Only for some formats. Persistent and transient are deliberately opaque.
- **"The assertion's validity window is `Conditions`."** There are two windows, and the profile also requires the confirmation window.
- **"Audience is the ACS URL."** It is the SP's entity ID; the ACS URL is checked as `Recipient`.
- **"Unknown conditions can be ignored."** The core spec says reject; libraries that ignore them deviate.

## Self-check questions

1. What is the SAML equivalent of `aud`, `exp`, `nonce` and `auth_time`?
2. Which three attributes must a bearer `SubjectConfirmationData` carry in an SP-initiated login, and what does the SP check for each?
3. What does §2.5.1.1 say an SP must do with an assertion containing a condition it does not understand?
4. In the demo, why did `app` and `app2` see different persistent NameIDs for Asha, and why is that useful?
5. What goes wrong if an SP keys accounts on a transient NameID?
6. Why should an SP store the issuer together with the NameID?

> [!success]- Answers
> 1. `AudienceRestriction/Audience`; `Conditions/@NotOnOrAfter` together with the bearer confirmation `NotOnOrAfter`; `SubjectConfirmationData/@InResponseTo`; `AuthnStatement/@AuthnInstant`.
> 2. `Recipient` (equals the ACS URL it arrived at), `NotOnOrAfter` (not passed, with skew), `InResponseTo` (equals an outstanding request ID started by this browser).
> 3. Treat it as Indeterminate and reject it.
> 4. Persistent identifiers are pair-wise: the IdP generates a different pseudonym per SP, so SPs cannot correlate the user by identifier.
> 5. Each login yields a new value, so each login creates a new account and the user's data is lost between sessions.
> 6. Identifier values are only unique per issuer; two IdPs can issue the same value for different people.

## Exercises

1. Add an `AuthnContextClassRef` check to the Go SP (`RequestedAuthnContext` plus `ValidateAuthnContextClassRef` in `crewjam/saml`) asking for `PasswordProtectedTransport`, and see what happens with Keycloak's `unspecified`.
2. Configure a Keycloak protocol mapper that sends an employee number attribute with the `uri` NameFormat and an OID name. Update the SP to read it by `Name` and `NameFormat`.
3. Register `app2` with the same entity ID as `app` (two ACS URLs under one client) and compare persistent NameIDs. Explain the result in terms of §8.3.7.

## What changed in your mental model?

Before: an assertion is SAML's ID token, with a username in it. After: it is a structured statement with a confirmation method, two time windows, an audience, an authentication event and attributes, and its identifier comes in formats with very different stability and privacy properties. Which identifier you key accounts on is a design decision with consequences for merging, lockout and privacy.

## Can you explain this to a teammate?

A teammate wants to key SAML users on the email attribute "because it's what we show in the UI". Using the NameID demo output, explain in two minutes what persistent identifiers give you that email does not, and what to keep email for.

## Red-team this design

> A SaaS app accepts SAML from 40 customer IdPs. It creates or finds the local user by the `NameID` value alone, whatever the format. It checks `Conditions/@NotOnOrAfter` but not the `SubjectConfirmationData`. It reads the user's role from the first `Attribute` whose `FriendlyName` is `role`. Unknown conditions are ignored. `AuthnContextClassRef` is logged but not checked, although the contract says admin users must use MFA.

What can go wrong?

> [!success]- Discussion
> - **NameID without issuer:** customer A's IdP can issue a NameID equal to a user at customer B (for example `admin` in `unspecified` format) and log in as that user. Key on (issuer, NameID) and scope each IdP to its own tenant.
> - **Any format:** transient formats create new accounts per login; email and username formats allow takeover after reassignment.
> - **Only one time window:** the confirmation window and `Recipient` and `InResponseTo` are part of what makes a bearer assertion safe to accept ([[08 - SAML Validation Rules]]).
> - **`FriendlyName` matching, first value only:** an IdP can send several `role` attributes or a different `Name` with the same friendly label. Match on `Name` and `NameFormat`, collect all values, and map roles per tenant.
> - **Ignoring unknown conditions:** violates §2.5.1.1 and can accept assertions the IdP meant to restrict (for example `OneTimeUse`).
> - **MFA unenforced:** request an authentication context and reject assertions that do not satisfy it for admin access.

## Common interview and system-design question

*"How do you map SAML users to local accounts in a multi-tenant SaaS?"* A strong answer keys accounts on the tenant's IdP entity ID plus a persistent NameID (or an agreed immutable attribute such as an employee ID), never on email or transient values; explains why persistent identifiers are pair-wise; treats attributes as profile data refreshed on each login; restricts each IdP to its tenant's users; checks both validity windows, the audience and the authentication context; and plans for IdP migrations that change identifiers.

## What to build next

Read [[04 - Metadata and Certificates]] to see where the keys that verify these assertions come from, and how to rotate them without an outage.

**Next:** [[04 - Metadata and Certificates]]
