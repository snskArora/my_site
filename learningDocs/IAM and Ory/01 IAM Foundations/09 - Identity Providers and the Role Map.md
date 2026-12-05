#iam-ory #foundations

# Identity providers and the role map

> [!abstract] What you will learn
> - The small set of jobs that every identity system has to do, and the many names each protocol gives the same job.
> - What an identity provider, relying party, service provider, OpenID provider, authorization server, client, resource server, directory and federation proxy each are, in one sentence each.
> - The role map: one table that translates OAuth 2.0, OpenID Connect, SAML, LDAP, SCIM, Kerberos and NIST vocabulary onto the same roles.
> - What each role trusts the others for, what it must check itself, and which party nobody trusts.
> - How to tell from a provider's published metadata which roles it plays (with real output from Google, GitLab, GitHub Actions and GitHub).
> - Why the homelab you are about to build is a *federation proxy*, and what that means for its security.
> - Which roles each Ory component plays, and which it does not.

## The problem

Four engineers are in a design review for putting Grafana behind single sign-on.

- One says "Grafana is the **client**."
- One says "Grafana is the **service provider**."
- One says "Grafana is the **relying party**."
- One says "Grafana is a **resource server**."

All four can be right, and all four can be wrong, depending on which protocol they are thinking in. Then someone says "GitHub is our IdP", someone else says "no, Kratos is our IdP", a third says "Hydra is the IdP", and an hour later the team has not agreed on what talks to what.

This is the most common source of confusion in identity work: the protocols were written by different groups, years apart, for different problems, and each one named its roles from scratch. SAML (2005) calls the application a *service provider*. OAuth 2.0 (2012) calls it a *client*. OpenID Connect (2014) calls it a *relying party*. SCIM (2015) uses *service provider* again but for a party on the other end of the arrows. NIST uses *credential service provider*, while the SCIM requirements document uses the same acronym, CSP, for *cloud service provider*. Web security uses CSP for Content Security Policy.

The fix is to learn the roles once, as jobs, and then treat each protocol's terms as local names for those jobs. That is what this chapter does. Every protocol chapter in Module 03 starts by pointing back to the table here.

## The mental model: a conference

Picture a large conference with partner events around the city.

- **The registration desk** checks your government ID once against the attendee list, and prints you a badge with your name, your ticket tier and a hologram. *(Identity provider: authenticates you and issues an assertion.)*
- **The attendee list** is the master record the desk checks against. The organisers' HR team adds and removes names from it as people buy or cancel tickets. *(Directory and provisioning.)*
- **The door staff at each session room** never look at your ID. They check the badge: the hologram is genuine, it is for *this* conference and not last year's, it has not expired, and the tier allows this room. *(Relying party: verifies the assertion, then makes its own decision.)*
- **The room policy** ("workshops need a gold ticket") is written by the organisers; the door staff only apply it. *(Policy decision point and policy enforcement point, from [[02 - Authentication, Authorization and Auditing]].)*
- **A cloakroom ticket** lets your friend collect your coat without being you. It names the coat, not the person. *(OAuth access token: delegated access to one thing.)*
- **A partner event across town** agrees to accept this conference's badges. It has never seen your ID; it trusts the desk. *(Federation, governed by a trust agreement.)*
- **A concierge at a hotel** accepts badges from three different conferences and prints a single hotel badge, so the hotel's own staff only need to recognise one design. *(Federation proxy, also called a broker.)*

Two things in this picture do the most work. First, **the door staff trust the desk, not you**: everything you hand them must be verifiable without taking your word for it. Second, **the badge is not the ID**: the desk saw your ID, the room only sees what the desk chose to print. Each role has a narrow view, and the security of the whole depends on each one checking what it is responsible for.

## The roles, as jobs

Here are the jobs, independent of any protocol. Each one gets a plain definition and the question it answers.

| Role | Plain definition | The question it answers |
|---|---|---|
| **Subject** (user) | The person or workload the identity is about. NIST distinguishes the *subscriber* (has an account) from the *claimant* (is trying to authenticate right now). | "Who is this about?" |
| **User agent** | The software carrying messages for the subject: usually the browser. | None. It only carries messages, and must not be trusted with anything it could alter. |
| **Account store** (NIST: *credential service provider*) | Holds subscriber accounts and the authenticators bound to them. Enrols people, binds passwords, TOTP and passkeys. | "Does this account exist, and which credentials belong to it?" |
| **Verifier** | Checks an authenticator: the password, the TOTP code, the passkey signature. | "Did the claimant just prove control of a credential bound to this account?" |
| **Identity provider** (IdP) | Authenticates the subject and issues an *assertion* about them to other parties. | "Who is this, according to me, and how sure am I?" |
| **Relying party** (RP) | Receives an assertion, verifies it, and creates its own session for the subject. | "Do I accept this IdP's word, for this user, right now?" |
| **Authorization server** (AS) | Issues *access tokens* that let a client application call an API, usually after the user agreed. | "May this application act on this user's behalf, for these purposes?" |
| **Client** | An application that asks the AS for tokens and uses them. | "How do I get permission to call that API?" |
| **Resource server** (RS) | An API that accepts access tokens. | "Does this token let this caller do this?" |
| **Directory** | The authoritative store of people, groups and their attributes, which other systems query or are fed from. | "Who works here, in which team, with which manager?" |
| **Provisioning source and target** | The source pushes account creations, changes and deletions to the target, so accounts exist before (or without) a login. | "Should this account exist at all, and with which attributes?" |
| **Policy decision point** (PDP) and **policy enforcement point** (PEP) | The PDP computes allow or deny; the PEP sits on the request path and applies the answer. | "Is this allowed?" and "Stop it if not." |
| **Federation proxy** (broker) | An RP towards one or more upstream IdPs and an IdP towards downstream RPs. Often translates between protocols. | "Which upstream do I trust for this user, and what do I tell my apps?" |
| **Security token service** (STS) | Validates one security token and issues another, for example to change audience or format ([RFC 8693](https://www.rfc-editor.org/rfc/rfc8693) §1). | "Can you swap this token for one that the next service accepts?" |
| **Federation authority** | Sets up and manages the trust agreements between IdPs and RPs, often by publishing their metadata. | "Which IdPs and RPs belong to this federation, and with which keys?" |

NIST SP 800-63-4 is explicit that the account store, verifier and IdP are functions, not separate products: "the functions of the CSP, verifier, and IdP may be performed by a single entity or distributed across multiple entities" ([SP 800-63-4 §2](https://pages.nist.gov/800-63-4/sp800-63.html)). The same is true of every row in that table. One server can play five roles at once. The roles matter because each one has a different set of checks to perform, and a server that plays five roles has to perform all five sets.

Three distinctions do most of the work:

1. **Authentication versus delegation.** An IdP tells an RP *who the user is*. An AS gives a client *permission to call an API*. These look similar on the wire, because OpenID Connect is built on OAuth 2.0 and one server often does both, but they answer different questions. Treating an OAuth access token as proof of login is one of the classic identity bugs. [[01 - What OIDC Adds to OAuth]] covers it in detail.
2. **Pull versus push of accounts.** An RP learns about a user at login time from an assertion (pull, *just in time*). A provisioning target learns about a user from the source ahead of time, and learns that the user left even if they never log in again (push). The SCIM requirements document draws this line in its introduction: SCIM "provides provisioning and de-provisioning of resources in a separate context from authentication" ([RFC 7642 §1](https://www.rfc-editor.org/rfc/rfc7642#section-1)).
3. **Front channel versus back channel.** Some messages travel through the browser by redirects and form posts (the *front channel*). Others go directly between servers (the *back channel*). Anything in the front channel passes through the least trusted party in the system, which is why it must be signed, bound to the request that started it, or short-lived and redeemed over the back channel.

## The role map

This is the table the rest of the book refers back to. Read across a row to translate a role between protocols. An empty cell means the protocol has no such role, which is itself informative: SAML has no access tokens, OAuth 2.0 has no assertion about the user's login, and LDAP has no notion of one party vouching for a login to another.

| Job | OAuth 2.0 | OpenID Connect | SAML 2.0 | LDAP | SCIM | Kerberos | NIST SP 800-63-4 | Ory (OSS) |
|---|---|---|---|---|---|---|---|---|
| The person | Resource owner ("end-user" when a person) | End-User | Principal, Subject | Entry (the user's DN) | User resource | Client principal | Subscriber, claimant | Identity (Kratos) |
| Holds accounts and credentials | (out of scope) | (inside the OP) | (inside the IdP) | Directory server | Service provider (holds the resources) | KDC principal database | Credential service provider | Kratos |
| Authenticates and vouches for the person | (out of scope) | OpenID Provider (OP) | Identity Provider, asserting party | (none: the server answers a bind, it does not vouch to others) | (none) | KDC: Authentication Service | Identity provider, verifier | Kratos for first-party apps; Hydra as OP to other apps; Polis on behalf of enterprise IdPs |
| Consumes that vouching | (none) | Relying Party (RP) | Service Provider, relying party | LDAP client that binds as the user | (none) | Application server (service) | Relying party | Your apps; Kratos towards GitHub and Google; Polis towards enterprise IdPs |
| Issues delegated access | Authorization server | OP (it is also an AS) | (none) | (none) | (out of scope) | KDC: Ticket-Granting Service | (out of scope) | Hydra; Polis |
| Asks for delegated access | Client | RP (it is also a client) | (none) | (none) | SCIM client (gets its own token out of band) | Client | (out of scope) | OAuth 2.0 clients registered in Hydra |
| Accepts delegated access | Resource server | UserInfo endpoint (an RS on the OP) | (none) | (none) | Service provider (accepts the client's bearer token) | Application server | Identity API | Your APIs, often behind Oathkeeper |
| Pushes account changes | (none) | (none) | (none) | (replication between servers) | SCIM client | (none) | Provisioning models for RP subscriber accounts ([63C Sec. 4.6.3](https://pages.nist.gov/800-63-4/sp800-63c.html#provisioning)) | Polis directory sync receives them; Kratos SCIM server is Network and OEL only |
| The message that carries identity | Access token (not about the user, by design) | ID Token, plus an access token for UserInfo | Assertion, inside a Response | Bind result, then entry attributes | User and Group JSON resources | Ticket | Assertion | Kratos session (cookie or token); Hydra ID and access tokens; Oathkeeper `id_token` mutator output |
| Discovery and metadata | `/.well-known/oauth-authorization-server` ([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)) | `/.well-known/openid-configuration` | Metadata XML | Root DSE | `/ServiceProviderConfig` | DNS SRV records | Trust agreement | Hydra serves OIDC discovery; Polis publishes SAML SP metadata |

The definitions behind each column are short enough to quote:

- **OAuth 2.0** defines four roles: resource owner, resource server, client and authorization server. The authorization server issues "access tokens to the client after successfully authenticating the resource owner and obtaining authorization", and "the interaction between the authorization server and resource server is beyond the scope of this specification" ([RFC 6749 §1.1](https://www.rfc-editor.org/rfc/rfc6749#section-1.1)). That last sentence is why token validation at an API varies so much between products: the core spec never said how it works. [[09 - Introspection and Revocation]] and the JWT access token profile fill the gap.
- **OpenID Connect** defines an OpenID Provider as an "OAuth 2.0 Authorization Server that is capable of Authenticating the End-User and providing Claims to a Relying Party", and a Relying Party as an "OAuth 2.0 Client application requiring End-User Authentication and Claims from an OpenID Provider" ([OIDC Core §1.2](https://openid.net/specs/openid-connect-core-1_0.html#Terminology)). The OIDC roles are OAuth roles with one extra job each.
- **SAML** defines an Identity Provider as "a kind of service provider that creates, maintains, and manages identity information for principals and provides principal authentication to other service providers", and a Service Provider simply as "a role donned by a system entity where the system entity provides services to principals or other system entities" ([SAML 2.0 Glossary](https://docs.oasis-open.org/security/saml/v2.0/saml-glossary-2.0-os.pdf)). In SAML, the IdP is formally a special kind of SP, which is part of why people use "SP" loosely.
- **SCIM** defines its Service Provider as "an HTTP web application that provides identity information via the SCIM protocol", and its Client as "a website or application that uses the SCIM protocol to manage identity data maintained by the service provider" ([RFC 7643 §1.2](https://www.rfc-editor.org/rfc/rfc7643#section-1.2)).
- **LDAP** is plain client and server: "clients performing protocol operations against servers" ([RFC 4511 §3](https://www.rfc-editor.org/rfc/rfc4511#section-3)).
- **Kerberos** puts both of its issuing jobs in one service, the Key Distribution Center: "The initial ticket portion is sometimes referred to as the Authentication Server (or service). The ticket-granting ticket portion is sometimes referred to as the ticket-granting server (or service)" ([RFC 4120 §1.7](https://www.rfc-editor.org/rfc/rfc4120)).
- **NIST** defines federation as authenticating "a subscriber to a relying party (RP) without the RP directly verifying the subscriber's authenticators" ([SP 800-63C-4 Introduction](https://pages.nist.gov/800-63-4/sp800-63c.html)). That phrase is the clearest test of whether something is federation: if the application ever sees the password, it is not federated.

> [!warning] Trap: the same words, pointing in opposite directions
> - **"Service provider" in SAML and in SCIM.** In SAML, the SP is the application that receives assertions, and the IdP is the source of truth. In SCIM, the service provider is the party that *receives* API calls and holds the accounts, and the identity provider is usually the SCIM *client* that calls it. When Okta provisions users into Slack, Okta is the SCIM client and Slack is the SCIM service provider; when the same user logs in, Okta is the SAML IdP and Slack is the SAML SP. The app is "SP" in both, but in SAML the IdP talks to the app through the browser, and in SCIM the IdP calls the app's API directly.
> - **CSP.** Credential service provider (NIST), cloud service provider ([RFC 7642](https://www.rfc-editor.org/rfc/rfc7642)), Content Security Policy (browsers, [[07 - XSS, Clickjacking and CSP]]).
> - **AS.** Authorization server (OAuth) versus Authentication Server (Kerberos). One issues permission to call APIs, the other issues proof of identity.
> - **Client.** In OAuth, the client is the *application*, never the user and not the browser. A server-side web app is a client. So is a CLI.
> - **"IdP" used loosely.** People say IdP for anything that holds users. Strictly, an IdP vouches for users *to other parties*. A login page in front of a single app's own database is an account store and verifier, not an IdP.

## Who talks to whom

The role map says *who does what*. This diagram adds *which way the messages flow* in the three most common arrangements. Solid arrows are direct server-to-server calls (back channel). Dashed arrows pass through the browser (front channel).

```mermaid
flowchart LR
    subgraph OIDC["Login with OpenID Connect"]
        direction LR
        B1([Browser])
        RP1[app.example.com<br/>Relying Party]
        OP1[auth.example.com<br/>OpenID Provider]
        RP1 -.->|"1 redirect with request"| B1
        B1 -.->|"2 login, consent"| OP1
        OP1 -.->|"3 redirect with code"| B1
        B1 -.->|"4 code"| RP1
        RP1 -- "5 code for tokens" --> OP1
    end
    subgraph SCIM["Provisioning with SCIM"]
        direction LR
        C2[idp.example.com<br/>SCIM client]
        SP2[app.example.com<br/>SCIM service provider]
        C2 -- "POST /Users, PATCH, DELETE" --> SP2
    end
    subgraph API["API call with OAuth 2.0"]
        direction LR
        CL3[CLI or service<br/>Client]
        AS3[auth.example.com<br/>Authorization server]
        RS3[api.example.com<br/>Resource server]
        CL3 -- "1 get token" --> AS3
        CL3 -- "2 call with token" --> RS3
        RS3 -.->|"3 optional: introspect or fetch keys"| AS3
    end
```

The arrow in the API diagram from the resource server back to the authorization server is dotted because it is optional. A resource server can verify a signed JWT access token with the AS's public keys alone, or it can ask the AS about an opaque token through introspection ([RFC 7662](https://www.rfc-editor.org/rfc/rfc7662)). The trade-offs are the subject of [[10 - Tokens vs Sessions]] and [[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]].

## What each role trusts, and what it must check

Trust in identity is always *trust for something specific*. A relying party trusts its IdP to say who the user is. It does not trust the IdP to decide what the user may do inside the app, and it should not trust the IdP for attributes the IdP is not authoritative for.

| Role | Trusts | For what, exactly | Must check itself |
|---|---|---|---|
| Relying party | The IdP | That the subject identifier is stable and unique *within that issuer*; that authentication happened as stated (method, time, assurance level); the attributes the IdP is authoritative for | The signature, with a key obtained from trusted metadata and not from the message; the issuer; that the audience is *this* RP; the validity window; that the response answers a request *this* RP made (OIDC `nonce` and `state`, SAML `InResponseTo`) |
| Identity provider | Its own account store and verifiers | Everything it asserts | That the RP is registered; that the return address is exactly one the RP registered; client authentication on the back channel; consent, if required |
| Authorization server | The login it delegated to, or did itself | Who the resource owner is | The client's identity and redirect URI; that requested scopes are allowed for that client; PKCE for public clients |
| Resource server | The AS | That a valid token means what its claims or introspection say | Signature or introspection; that the audience includes this API; expiry; scope; and its *own* object-level authorization, which no token can do for it |
| SCIM service provider | The SCIM client | That joiner, mover and leaver events are authoritative | That the caller is the configured client; that it may only touch the attributes and tenants it is allowed to |
| LDAP client | The directory server | Group memberships and attributes | The server's TLS certificate; least-privilege service accounts for searches |
| Everyone | Nobody in the user agent | Nothing | Anything the browser carries can be read, altered, replayed or injected into another session |

The last row is the reason the protocols look the way they do. Signatures exist so that the browser cannot alter assertions. `state`, `nonce`, PKCE and `InResponseTo` exist so that an attacker cannot inject their own valid response into your session or replay yours. Short-lived codes redeemed over the back channel exist so that the thing the browser carries is useless on its own. Whenever you see a strange parameter in an identity protocol, ask which front-channel attack it blocks. [[05 - state, nonce and PKCE - Who Protects Against What]] answers that question for OAuth and OIDC.

> [!danger] Production-critical: identifiers are only unique within an issuer
> The `sub` value `12345` from GitHub and the `sub` value `12345` from Google are different people. OpenID Connect says the pair of issuer and subject is the only stable identifier ([OIDC Core §5.7](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability)), as covered in [[01 - What Is Identity]]. An app that accepts more than one IdP and keys accounts on `sub` alone, or on email, lets one provider's user take over another provider's account. Kratos stores federated credentials under the identifier `<provider id>:<subject>`, for example `github:1234567` (`OIDCUniqueID` in [identity/credentials_oidc.go](https://github.com/ory/kratos/blob/v26.2.0/identity/credentials_oidc.go)). Note that the prefix is the provider `id` from *your* configuration, not the issuer URL: renaming that `id` later orphans every existing link.

### Trust is per attribute

An IdP is authoritative only for what it actually checked. GitHub can say with confidence "this person controls GitHub account 1234567". It can say "this account has the verified email address asha@example.com" only if GitHub verified it, which is why the API returns a `verified` flag per email. GitHub cannot say anything about the person's legal name, because users type whatever they like into the profile.

The practical rule: before you use an attribute from an IdP for a security decision (linking accounts, granting a role, deciding tenancy), ask whether the IdP verified it and whether it can change. A mutable, unverified email claim used as the account key is the root cause of a whole family of account takeovers across providers. [[04 - JIT Provisioning, Account Linking and Domain Claiming]] works through the safe patterns.

## Hands-on: reading what an identity provider publishes

A provider's published metadata tells you which roles it plays. An OpenID Provider publishes a discovery document at `<issuer>/.well-known/openid-configuration` ([OpenID Connect Discovery 1.0 §4](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfig)). Its fields map directly onto the roles: an `authorization_endpoint` means the provider logs users in through the browser (front channel); a `token_endpoint` means it issues tokens over the back channel; a `userinfo_endpoint` means it runs a resource server for user claims; `jwks_uri` publishes the public keys that verify its signatures.

This Python script (standard library only) fetches the discovery document from four issuers and reports which of those role-defining fields each one publishes.

```python
import json
import sys
import urllib.error
import urllib.request

ISSUERS = [
    "https://accounts.google.com",
    "https://gitlab.com",
    "https://token.actions.githubusercontent.com",
    "https://github.com",
]

ROLE_FIELDS = [
    ("authorization_endpoint", "front channel: the browser is sent here to log in"),
    ("token_endpoint", "back channel: the client swaps a code for tokens"),
    ("userinfo_endpoint", "identity API: claims about the user"),
    ("jwks_uri", "public keys that verify its signatures"),
    ("end_session_endpoint", "RP-initiated logout"),
]


def fetch(issuer):
    url = issuer.rstrip("/") + "/.well-known/openid-configuration"
    req = urllib.request.Request(url, headers={"User-Agent": "iam-notes-discovery/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return url, resp.status, json.load(resp)
    except urllib.error.HTTPError as e:
        return url, e.code, None


for issuer in ISSUERS:
    url, status, doc = fetch(issuer)
    print(f"== {issuer}")
    print(f"   GET {url} -> {status}")
    if doc is None:
        print("   no OpenID Connect discovery document: not an OpenID Provider at this issuer")
        continue
    print(f"   issuer matches: {doc.get('issuer') == issuer}")
    for field, meaning in ROLE_FIELDS:
        print(f"   {field:24} {'yes' if field in doc else 'no ':3}  {meaning}")
    print(f"   grant_types_supported    {doc.get('grant_types_supported', '(not listed)')}")
    print(f"   subject_types_supported  {doc.get('subject_types_supported')}")
    print(f"   claims_supported (first 8) {doc.get('claims_supported', [])[:8]}")
```

Save it as `discover.py` and run `python3 discover.py`.

> [!example] Captured: Python 3.13.5, 2026-11-28
> ```text
> == https://accounts.google.com
>    GET https://accounts.google.com/.well-known/openid-configuration -> 200
>    issuer matches: True
>    authorization_endpoint   yes  front channel: the browser is sent here to log in
>    token_endpoint           yes  back channel: the client swaps a code for tokens
>    userinfo_endpoint        yes  identity API: claims about the user
>    jwks_uri                 yes  public keys that verify its signatures
>    end_session_endpoint     no   RP-initiated logout
>    grant_types_supported    ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code', 'urn:ietf:params:oauth:grant-type:jwt-bearer']
>    subject_types_supported  ['public']
>    claims_supported (first 8) ['aud', 'email', 'email_verified', 'exp', 'family_name', 'given_name', 'iat', 'iss']
> == https://gitlab.com
>    GET https://gitlab.com/.well-known/openid-configuration -> 200
>    issuer matches: True
>    authorization_endpoint   yes  front channel: the browser is sent here to log in
>    token_endpoint           yes  back channel: the client swaps a code for tokens
>    userinfo_endpoint        yes  identity API: claims about the user
>    jwks_uri                 yes  public keys that verify its signatures
>    end_session_endpoint     no   RP-initiated logout
>    grant_types_supported    ['authorization_code', 'client_credentials', 'device_code', 'refresh_token']
>    subject_types_supported  ['public']
>    claims_supported (first 8) ['iss', 'sub', 'aud', 'exp', 'iat', 'sub_legacy', 'name', 'nickname']
> == https://token.actions.githubusercontent.com
>    GET https://token.actions.githubusercontent.com/.well-known/openid-configuration -> 200
>    issuer matches: True
>    authorization_endpoint   no   front channel: the browser is sent here to log in
>    token_endpoint           no   back channel: the client swaps a code for tokens
>    userinfo_endpoint        no   identity API: claims about the user
>    jwks_uri                 yes  public keys that verify its signatures
>    end_session_endpoint     no   RP-initiated logout
>    grant_types_supported    (not listed)
>    subject_types_supported  ['public', 'pairwise']
>    claims_supported (first 8) ['sub', 'aud', 'exp', 'iat', 'iss', 'jti', 'nbf', 'ref']
> == https://github.com
>    GET https://github.com/.well-known/openid-configuration -> 404
>    no OpenID Connect discovery document: not an OpenID Provider at this issuer
> ```
> Discovery documents change without notice. Run the script yourself rather than relying on these values.

What the output says, provider by provider:

- **Google and GitLab** are complete OpenID Providers: they log users in through the browser, issue tokens over the back channel, run a UserInfo resource server and publish signing keys. Each `issuer` value matches the URL exactly, which every RP must check ([OpenID Connect Discovery 1.0 §4.3](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfigurationValidation)).
- **`token.actions.githubusercontent.com`** is an OpenID Provider with no browser endpoints at all. It issues ID tokens to *GitHub Actions workflow runs*, not to people: a running job asks the runner for a token, and a cloud provider or your own server verifies it with the published keys. It is an IdP for machines. Module 03's workload identity chapters ([[03 - CI and CD Workload Identity Federation]]) use it.
- **`github.com`** publishes no discovery document. For people, GitHub is an OAuth 2.0 authorization server plus a REST API, not an OpenID Provider. "Sign in with GitHub" therefore works by getting an OAuth access token and then *calling the API* to ask who the token belongs to. Nothing in that exchange is an assertion signed for your app.
- **None of the four** advertises an `end_session_endpoint`, so none supports OIDC RP-initiated logout. Logging out of your app will not log anyone out of Google or GitLab. [[10 - SSO Concepts]] explains why that is usually the right behaviour.

### What Kratos does with GitHub's non-OIDC answer

Because GitHub sends no ID token, an RP has to build the identity claims itself. Kratos's GitHub provider does exactly that ([provider_github.go at v26.2.0](https://github.com/ory/kratos/blob/v26.2.0/selfservice/strategy/oidc/provider_github.go)):

```go
user, _, err := gh.Users.Get(ctx, "")
// ...
claims := &Claims{
    Subject:   fmt.Sprintf("%d", user.GetID()),
    Issuer:    github.Endpoint.TokenURL,
    Name:      user.GetName(),
    Nickname:  user.GetLogin(),
    // ...
}
// GitHub does not provide the user's private emails in the call to `/user`. Therefore, if scope "user:email" is set,
// we want to make another request to `/user/emails` and merge that with our claims.
```

Four details matter for the capstone:

1. **The subject is GitHub's numeric user ID**, not the login name. Logins can be renamed; the numeric ID does not change. This is the identifier rule from [[01 - What Is Identity]] applied correctly.
2. **The "issuer" is a constant** set to GitHub's token endpoint URL (`https://github.com/login/oauth/access_token`, from the Go `oauth2` library's GitHub endpoint). It is a label Kratos assigns, not something GitHub asserted and signed.
3. **Email comes from a second API call**, `/user/emails`, only if the `user:email` scope was granted. Kratos takes the address GitHub marks as primary and copies GitHub's `verified` flag into `email_verified`.
4. **Kratos refuses the login if any configured scope was not granted.** It splits the `scope` value returned with the token on commas and fails with a "scope missing" error if a scope you configured is absent. That is useful (you never silently lose the email), and it is also a debugging clue when a user unticks a permission on GitHub's consent screen.

> [!info] Standard versus implementation
> OpenID Connect gives an RP a signed ID token whose issuer, audience and expiry it verifies. OAuth 2.0 plus a profile API gives the RP an access token and a JSON response from an HTTPS call. The second is safe *if* the RP obtained the access token itself, through its own authorization code exchange over TLS, as Kratos does. It is unsafe if the RP accepts an access token handed to it by a client, because a token issued to some other application would work just as well. That second pattern is the classic "OAuth is not authentication" bug, and the OAuth security best current practice ([RFC 9700](https://www.rfc-editor.org/rfc/rfc9700), January 2025) and [[12 - OAuth Attacks and the Security BCP]] cover it.

## Federation proxies: what your homelab will be

NIST SP 800-63C-4 describes an arrangement that matches the capstone exactly ([§3.3.3, Proxied Federation](https://pages.nist.gov/800-63-4/sp800-63c.html#proxied)):

> A federation proxy acts as an intermediary between the IdP and RP for all communication in the federation protocol. The proxy functions as an RP on the upstream side and an IdP on the downstream side.

It adds that "in some systems, the proxy is referred to as a broker". Keycloak's "identity brokering" and Kratos's social sign-in are both this pattern. Here is the homelab as a proxy:

```mermaid
flowchart LR
    U([You, in a browser])
    GH[GitHub<br/>upstream IdP<br/>OAuth 2.0 AS + user API]
    subgraph ORY["Your Ory deployment: the federation proxy"]
        K[Kratos<br/>RP to GitHub<br/>account store, session authority]
        H[Hydra<br/>OpenID Provider to apps]
        OK[Oathkeeper or Envoy Gateway<br/>policy enforcement point]
    end
    G[Grafana<br/>RP, speaks OIDC]
    VM[vmui, VictoriaLogs UI<br/>no login of their own]
    T[Your Go tools and APIs<br/>resource servers]
    U --> K
    K -- "OAuth 2.0 + /user API" --> GH
    H -- "asks who is logged in" --> K
    G -- "OIDC" --> H
    OK -- "checks Kratos session" --> K
    OK --> VM
    OK --> T
```

What NIST's description implies for you:

- **Downstream apps see the proxy as the issuer.** "The federated identifier ... of an assertion from a proxy SHALL indicate the proxy as the issuer of the assertion." Grafana will see Hydra's issuer URL and a subject that is a Kratos identity ID, never a GitHub ID. That is a feature: you can add a second upstream provider, or drop GitHub, without Grafana noticing.
- **The weakest link sets the assurance.** "The FAL of the connection between the proxy and the downstream RP is considered to be the lowest FAL along the entire path." The same logic applies to authentication strength: if GitHub login is the only factor, every downstream app inherits GitHub's account security, including GitHub's MFA settings, which you do not control. This is why the capstone adds a local second factor in Kratos.
- **The proxy is the highest-value target.** NIST notes that if an attacker compromises the proxy, "the attacker need not target the IdP or RP directly". A compromised Kratos or Hydra signs in as anyone, to everything. Module 08 treats it accordingly.
- **The proxy can translate protocols.** That is Polis's entire job: SAML or OIDC in from an enterprise IdP, OAuth 2.0 out to your app.

## How it looks in Ory

Each Ory component plays a specific set of roles. Knowing which roles a component does *not* play prevents most architecture mistakes.

| Component | Roles it plays | Roles it does not play | Edition notes |
|---|---|---|---|
| **Kratos** | Account store and verifier (passwords, TOTP, passkeys, codes); session authority for your own apps; relying party towards social and generic OIDC providers (`github`, `github-app`, `google`, `generic` and others in the `provider` enum of [config.schema.json](https://github.com/ory/kratos/blob/v26.2.0/embedx/config.schema.json)) | Not an OAuth 2.0 authorization server or OpenID Provider: it does not issue ID tokens or access tokens to third-party apps. That is Hydra's job. | SAML login is Network and OEL only: the v26.2.0 source contains only the API types for a `saml` method, not an implementation. SCIM server and organizations are Network and OEL only. |
| **Hydra** | OAuth 2.0 authorization server and OpenID Provider: issues ID tokens, access tokens and refresh tokens; serves discovery, JWKS and UserInfo; supports pairwise subjects and front-channel and back-channel logout | Holds no users. Ory's docs say it "doesn't contain a database with end users but instead uses HTTP redirection to 'delegate' the login flow to another app" ([login and consent flow](https://www.ory.com/docs/oauth2-oidc/custom-login-consent/flow)). That other app is usually Kratos-backed. | The resource owner password grant is OEL only. |
| **Keto** | Policy decision point for relationship-based permissions | Not an authenticator; it trusts whatever subject the caller names. | |
| **Oathkeeper** | Policy enforcement point and identity-aware proxy. Its pipeline has *authenticators* (`cookie_session`, `bearer_token`, `jwt`, `oauth2_introspection`, `oauth2_client_credentials`, `anonymous`, `noop`, `unauthorized`), *authorizers* (`allow`, `deny`, `remote`, `remote_json`, `keto_engine_acp_ory`) and *mutators* (`header`, `cookie`, `id_token`, `hydrator`, `noop`), all listed under [pipeline/ at v26.2.0](https://github.com/ory/oathkeeper/tree/v26.2.0/pipeline) | Not an IdP for users. Its `id_token` mutator does sign a JWT for the upstream service, which makes it a small token issuer for the services behind it. | |
| **Polis** | SAML service provider and OIDC relying party towards enterprise IdPs; OAuth 2.0 authorization server towards your app ("It implements SSO as an OAuth 2.0 flow", [Polis introduction](https://www.ory.com/docs/polis)); an OpenID Provider too when you configure ID token signing keys ([environment variables, OpenID configuration](https://www.ory.com/docs/polis/deploy/env-variables)); SCIM service provider for directory sync | Not a general user store. | Its SAML Federation feature, where Polis acts as a SAML IdP towards SPs, "is an enterprise feature" per the Polis docs. |

Kratos's source also contains a `jackson` provider type (Jackson is Polis's former name), but it is not in the OSS configuration schema's `provider` enum, so self-hosted Kratos cannot select it. You connect self-hosted Kratos to Polis with the `generic` OIDC provider instead. [[Lab 13 - SAML SSO Through Polis]] does exactly that.

> [!question] Verify against current documentation
> Edition boundaries move between releases. The statements above about SAML, SCIM and the `jackson` provider were checked against the Kratos v26.2.0 source and the Ory docs repository on 2026-11-28.

## Your homelab, role by role

Applying the map to the real system that the capstone will build:

| Thing | Role today | Role after the capstone |
|---|---|---|
| Your browser | User agent | User agent |
| GitHub | Where your code lives | Upstream IdP for people (OAuth 2.0 AS plus user API) |
| GitHub Actions | CI | Workload IdP (OIDC tokens for jobs), if you later federate CI to the cluster |
| Kratos | (not deployed) | Account store, verifier for the second factor, RP to GitHub, session authority |
| Hydra | (not deployed) | OpenID Provider for apps that speak OIDC |
| Grafana | Its own account store, with an admin password | Relying party (OIDC client of Hydra) |
| Airflow | Its own login, exposed publicly through the tunnel | Relying party if its auth manager is configured for OIDC, otherwise a protected resource behind a PEP. [[09 - Grafana and Airflow via OIDC]] checks which. |
| vmui and VictoriaLogs UI | Unprotected | Protected resources behind a PEP |
| Envoy Gateway | Routing and TLS | Possibly the PEP, through its `SecurityPolicy`; [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] compares it with Oathkeeper |
| Your own Go tools and APIs | Various | Resource servers accepting Hydra access tokens or Kratos sessions |
| Cloudflare tunnel | Transport | Still transport, not an identity role. It is a trust boundary, which [[11 - Trust Boundaries and Threat Modeling Basics]] covers. |

## Failure modes

Most role-related bugs are one of these:

- **Using delegation as authentication.** An app accepts any valid access token for its API and treats the token's user as logged in. A token issued to a different client works too. Fix: authenticate with OIDC and check the ID token's audience, or validate that the access token was issued for your API.
- **Wrong audience accepted.** An API accepts tokens meant for another API from the same AS, so a token stolen from a low-value service unlocks a high-value one. Fix: every RS checks that its own identifier is in `aud`. [[03 - Resource Indicators and Audience]] covers how to request the right audience.
- **Trusting attributes beyond the IdP's authority.** Linking accounts or granting admin based on an unverified or mutable email claim. Fix: key on issuer and subject; treat email as a contact attribute unless the IdP verified it and you trust that IdP's verification.
- **Keying on `sub` without the issuer** in a multi-IdP app. Fix: always the pair.
- **Authenticating against a directory with the user's password.** An app that binds to LDAP as the user receives the user's password in plain form. It is not federation and it spreads the password to every such app. [[09 - Sync vs Federation vs Authenticating Against LDAP]] compares the options.
- **Forgetting the proxy is in the path.** Revoking a user at the upstream IdP does not end their downstream sessions, and an outage of the proxy takes down every app.

## Debugging

When a federated login fails, find out which role rejected what.

1. **Name the roles for this flow.** Write down who is the IdP, the RP, the AS and the RS for the failing request. Half of all "it does not work" reports end here, when someone realises they are calling an RS with an ID token.
2. **Fetch the metadata.** `curl -s https://<issuer>/.well-known/openid-configuration | python3 -m json.tool`. Check that `issuer` matches your configuration character for character. A trailing slash is the most common mismatch.
3. **Decode the token locally**, never on a website, and read `iss`, `aud`, `exp` and `sub`. "Invalid audience" almost always means the token was issued for a different role or client. [[02 - Inspecting and Validating Tokens Safely]] shows how.
4. **For Kratos and GitHub,** a "scope missing" error means the user did not grant a scope you configured. A login that worked before and now creates a duplicate account usually means the provider `id` in your configuration changed.
5. **For Hydra,** a redirect loop or a 404 at the login step usually means Hydra cannot reach the login and consent app, because Hydra has no login page of its own. [[11 - Common Hydra Mistakes and Debugging]] covers this.

## When to use which arrangement

| Situation | Arrangement | Ory components |
|---|---|---|
| One app, your own users | Account store, verifier and app together; no federation | Kratos, with the app on the same site |
| Several of your own apps on one parent domain | One session authority shared across them | Kratos, with a parent-domain cookie |
| Off-the-shelf software that supports OIDC (Grafana) | You become an OpenID Provider; the software is an RP | Kratos and Hydra |
| Software with no login of its own (vmui) | A PEP in front of it checks the session | Kratos and Oathkeeper, or a gateway policy |
| Programs calling your APIs | Authorization server and resource servers | Hydra, plus Oathkeeper or in-API validation |
| Business customers with their own IdPs | You become an RP or SP to each customer's IdP | Polis, plus Kratos via the `generic` provider |
| Users from GitHub or Google | You are an RP; you hold the account | Kratos social sign-in |

## Key takeaways

- Every identity protocol is built from the same few jobs: hold accounts, verify credentials, vouch for users, consume that vouching, issue delegated access, accept it, and push account changes.
- Protocol vocabulary is local naming. OP is to OIDC what IdP is to SAML; RP is to OIDC what SP is to SAML; an OIDC RP is also an OAuth client.
- An IdP vouches for users to *other* parties. An authorization server grants *applications* access to APIs. Do not use one as the other.
- Each role trusts others for specific things and must check its own list: signature, issuer, audience, validity window and request binding for RPs; audience, scope and object-level authorization for resource servers.
- Nobody trusts the browser. Most protocol parameters exist to make front-channel messages tamper-evident, bound to a request, or useless on their own.
- GitHub is an OAuth 2.0 authorization server plus an API for people, not an OpenID Provider. GitHub Actions has a separate issuer that is an OIDC provider for workloads.
- Your homelab will be a federation proxy: an RP to GitHub, an IdP to your apps. Apps see your issuer, assurance is limited by the weakest link, and the proxy is the most valuable thing to protect.

## Common misconceptions

- **"The IdP is wherever the users are stored."** Storing users makes something an account store. It becomes an IdP when it vouches for those users to other parties.
- **"OAuth is a login protocol."** OAuth 2.0 delegates access to APIs. Login is what OpenID Connect adds on top, with an ID token addressed to the RP.
- **"The client is the user's browser."** In OAuth the client is the application asking for tokens. A server-side web app is a confidential client; the browser is the user agent.
- **"SP means the same thing in SAML and SCIM."** The app is the SP in both, but in SAML the IdP reaches it through the browser with assertions, and in SCIM the IdP calls its API directly as a client.
- **"If we use GitHub login, GitHub does our authentication, so our security is GitHub's problem."** Your apps inherit GitHub's account security, and your proxy (Kratos) is now a component that can sign in as anyone. Both are your problem.
- **"Kratos can be the OIDC provider for Grafana."** Kratos is an RP and session authority, not an OP. Hydra is the OP, with Kratos handling its login step.

## Self-check questions

1. In one sentence each, what is the difference between an identity provider and an authorization server?
2. Okta provisions users into Slack and also logs them in. Name Okta's and Slack's role in each of the two protocols.
3. Why does `github.com/.well-known/openid-configuration` return 404, and what does Kratos do instead to learn who logged in?
4. A relying party receives an ID token. List five things it must verify, and say which one stops a token issued for another app.
5. Your app accepts both Google and GitLab logins and stores users by `sub`. What can go wrong?
6. In the capstone, what issuer and subject will Grafana see for you, and why is that useful?
7. Which Ory component would you use as the PEP in front of vmui, and which as the OP for Grafana?

> [!success]- Answers
> 1. An identity provider authenticates a user and tells other parties who the user is; an authorization server issues access tokens that let an application call an API on the user's behalf.
> 2. Provisioning (SCIM): Okta is the SCIM client and Slack is the SCIM service provider. Login (SAML): Okta is the identity provider and Slack is the service provider.
> 3. For people, GitHub is not an OpenID Provider, so it publishes no discovery document and issues no ID token. Kratos completes an OAuth 2.0 code exchange, then calls GitHub's `/user` API (and `/user/emails` with the `user:email` scope) and builds the claims itself, using the numeric user ID as the subject.
> 4. Signature with a trusted key; issuer; audience; expiry and issue time; nonce matching the request it sent. The audience check stops a token issued to another app.
> 5. Two different people with the same `sub` value at the two providers collide, so one can log in as the other. Key on the pair of issuer and subject.
> 6. Hydra's issuer URL and the Kratos identity ID as the subject (pairwise if you configure it). GitHub does not appear, so you can add or replace upstream providers without changing anything in Grafana.
> 7. Oathkeeper (or an Envoy Gateway security policy) as the PEP, checking the Kratos session; Hydra as the OP, with Kratos handling its login.

## Exercises

1. Extend `discover.py` to also try `/.well-known/oauth-authorization-server` ([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)) for each issuer and report which providers publish OAuth metadata but not OIDC metadata.
2. Pick three SaaS products you use at work. For each, find out whether it supports SAML, OIDC and SCIM, and write down its role in each.
3. Draw your homelab's role diagram on paper without looking at this chapter. Then compare it with the one above and note every arrow you got backwards.

## What changed in your mental model?

Before: IdP, SP, RP, client and resource server are a pile of acronyms, and "the IdP" is wherever the users live. After: there are a few jobs (hold accounts, verify, vouch, consume, delegate, accept, provision), each protocol names them its own way, and one server can do several jobs as long as it performs every job's checks. GitHub is an OAuth server with an API rather than an OpenID Provider, and the homelab will be a federation proxy, with everything that implies.

## Can you explain this to a teammate?

Without notes, explain to a teammate why "Grafana is the client", "Grafana is the relying party" and "Grafana is the service provider" can all be true, and which protocol each sentence belongs to. Then explain which component in the capstone Grafana will trust, for what, and what Grafana must check on every login.

## Red-team this design

> A team builds "Login with GitHub" for an internal dashboard. The single-page app does the OAuth flow in the browser, gets a GitHub access token, and sends it to the dashboard's API in an `Authorization` header. The API calls `https://api.github.com/user` with that token, reads `login`, and creates a session for that username. Users are matched to dashboard accounts by GitHub username. Later the team adds Google login and matches those users by email.

What can an attacker do? List every role-related mistake.

> [!success]- Discussion
> - **Token substitution:** any GitHub access token works, including one issued to the attacker's own unrelated OAuth app. If a victim ever authorised the attacker's app, the attacker can present that token and log in as the victim. The API never checks which client the token was issued to. The fix is for the server to run the code exchange itself (it is then the client that obtained the token) or to use a protocol with an audience-bound ID token.
> - **Mutable identifier:** GitHub usernames can be changed and later claimed by someone else. Key on the numeric ID.
> - **Cross-provider takeover:** matching Google users by email lets anyone with a Google account for an address take over the dashboard account associated with that address, including addresses nobody verified on the GitHub side. Key on (issuer, subject), and link accounts only after the user proves control of both.
> - **No local second factor:** every account's security is exactly GitHub's or Google's, under user-controlled settings.
> - **The SPA holds the GitHub token**, so any XSS in the dashboard steals a token that works against GitHub's API too, within its scopes.

## Common interview and system-design question

*"Design single sign-on for a company with twenty internal web apps, some built in-house and some off the shelf."* A strong answer separates roles before naming products: one account store and IdP (with MFA) as the source of truth; OIDC (or SAML for apps that only support it) for off-the-shelf apps, which become RPs or SPs; a shared session or an identity-aware proxy for in-house apps and for tools with no login of their own; SCIM or another push mechanism so that leavers are deprovisioned from apps that keep their own accounts; an authorization server for API access by scripts and services; and a clear statement of what each RP trusts the IdP for. Bonus points for noting that the IdP is now the highest-value target and needs its own threat model.

## What to build next

Run `discover.py` against an OpenID Provider you will control. When you reach [[Lab 05 - OIDC Login Against a Local IdP]] and [[Lab 08 - Hydra Authorization Code with PKCE]], point it at your own local Hydra, and in [[Lab 12 - Federating GitHub and Keycloak via OIDC]] at the local Keycloak, and compare the documents line by line with Google's. Every field you do not understand is a pointer to a section of Module 03.

**Next:** [[10 - SSO Concepts]]
