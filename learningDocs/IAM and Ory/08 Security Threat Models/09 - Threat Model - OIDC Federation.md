#iam-ory #threat-models #kratos

# Threat model: OIDC federation

> [!abstract] What you will learn
> - What is at stake when Kratos signs users in through upstream OpenID Connect providers: the per-login state that binds a callback to a browser, the ID token's claims, the upstream tokens Kratos stores, and the decision that maps an upstream account to a local identity.
> - The trust boundaries of a relying party with several providers, including the boundary between providers that mix-up attacks cross, and the logical boundary where upstream claims become local facts.
> - Fourteen attack vectors: login CSRF, code injection and replay, mix-up, forged ID tokens, unverified and non-authoritative email claims, mutable identifiers, stored upstream tokens, configuration tampering, discovery spoofing, upstream outages and account compromise, unattributable logins and leavers.
> - Which of these Kratos v26.2.0 already stops, measured against a scriptable upstream provider: issuer, audience, signature, `alg: none` and expiry checks, provider binding in the encrypted `state`, and the browser binding through the continuity cookie.
> - Which ones remain your job: the Jsonnet mapper, account-linking policy, the admin API that hands out upstream tokens, and what the application keys accounts on.
> - The GitHub-specific shape of this model for the homelab capstone.

## The system under review

PrintShop's Kratos at `auth.example.com` lets people sign in with two kinds of upstream OpenID Connect provider (OIDC, the identity layer on OAuth 2.0; an upstream provider is called an OP, OpenID Provider, and Kratos is its relying party, RP). The first, `acme`, is a company's workforce IdP (identity provider): Acme's employees use their corporate accounts. The second, `social`, is a consumer provider of the Google or GitHub kind where anyone, including Mallory, can open an account. Both are configured in Kratos as `generic` providers with a Jsonnet mapper each ([[07 - Social Sign-In and Account Linking]]). Kratos performs the authorization code flow with each, validates the ID token, runs the mapper, then either logs in an existing identity, registers a new one just in time, or refuses because the email belongs to someone else ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]). The app at `app.example.com` sees only Kratos sessions.

Asha is an Acme employee. Ravi is PrintShop's administrator and owns Kratos's configuration. Mallory has accounts at the social provider and, in some vectors, controls an upstream provider or a tenant inside one.

**In scope:** Kratos as an OIDC relying party of several upstream providers: the browser flow, the back channel, ID token validation, the mapper, account resolution and linking, stored upstream tokens and provider configuration. **Out of scope, with the model that covers it:** customer IdPs that speak SAML, reached through Polis ([[08 - Threat Model - Enterprise SAML Federation]]); Kratos or Hydra acting as the OP for your own applications ([[03 - Threat Model - OAuth Clients]]); the Kratos session cookie after login ([[02 - Threat Model - Session Cookies]]); tenant isolation in the app ([[11 - Threat Model - Multi-Tenant SaaS]]); the Kratos admin API as an operator surface ([[12 - Threat Model - Privileged and Admin Users]]).

**Assumptions.** Kratos v26.2.0 with default settings, browser flows, one callback per provider (`/self-service/methods/oidc/callback/<provider id>`), PKCE (Proof Key for Code Exchange, RFC 7636) on its default `auto` setting, and the identity schema marking `email` as a credential identifier. Upstream providers publish discovery and JWKS (JSON Web Key Set) documents over HTTPS.

The data flow diagram, flows numbered in the order of a login:

```mermaid
flowchart LR
    subgraph BZ["Zone: browser (untrusted)"]
        BR(["Asha's or Mallory's browser"])
    end
    subgraph KZ["Zone: Kratos (auth.example.com)"]
        KP["Kratos public API"]
        KA["Kratos admin API"]
        KDB[("Identities, sessions, encrypted upstream tokens")]
        CFG[("Provider config, mappers, secrets.cipher")]
    end
    subgraph UZ["Zone: upstream providers"]
        ACME["acme OP: workforce IdP"]
        SOC["social OP: anyone can sign up"]
    end
    subgraph OZ["Zone: operators"]
        RAVI(["Ravi, CI, GitOps"])
    end
    BR -->|"F1 start login, provider, csrf_token"| KP
    KP -.->|"F2 303 to OP: client_id, redirect_uri, encrypted state, PKCE challenge"| BR
    BR -->|"F3 authorization request and upstream login"| ACME
    ACME -.->|"F4 302 to callback/acme: code, state"| BR
    BR -->|"F5 callback with code, state, continuity cookie"| KP
    KP -->|"F6 discovery, JWKS, token request with secret and verifier"| ACME
    KP -->|"F6"| SOC
    KP -.->|"F7 session cookie"| BR
    KP --- KDB
    KA -->|"F8 identities with upstream tokens"| KDB
    RAVI -->|"F9 providers, mappers, secrets"| CFG
    BR <-->|"F3, F4 for the social provider"| SOC
```

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Kratos's client credentials at each upstream provider (client secrets) | With them, a stolen code is redeemable outside Kratos |
| A2 | The per-login binding: the encrypted `state`, the PKCE verifier inside it, and the continuity cookie | It is what makes a callback belong to one browser and one provider |
| A3 | The ID token and upstream claims: `iss`, `sub`, `email`, `email_verified` | Kratos decides who the user is from them |
| A4 | Upstream access, refresh and ID tokens that Kratos stores per identity | Usable at the upstream provider's APIs; the refresh token for a long time |
| A5 | Kratos identities, their `provider:subject` identifiers, verified addresses and sessions | The account itself |
| A6 | Provider configuration: `issuer_url`, client IDs, scopes, mapper Jsonnet, `secrets.cipher` | Defines whom Kratos trusts and what upstream claims become |
| A7 | The trust chain to each provider's keys: discovery document and JWKS over TLS (Transport Layer Security) | Whoever controls them can mint acceptable ID tokens |
| A8 | Availability of login for users who have only federated credentials | An upstream outage locks them out |

## 2. Actors

| ID | Actor | Position and capability |
|---|---|---|
| P1 | Asha | Signs in with `acme`; her browser carries codes and `state` |
| P2 | Ravi | Owns Kratos configuration, provider registrations at upstreams and the admin API |
| M1 | Mallory as a web attacker | Her own browser, her own accounts at the social provider, pages that Asha visits |
| M2 | Mallory reading authorization responses | Codes from proxy logs, `Referer` headers, browser history |
| M3 | A malicious or careless upstream provider, or a tenant admin inside a multi-tenant one | Asserts any `email`, with or without `email_verified`; can issue tokens Kratos accepts from that provider |
| M4 | Mallory controlling DNS or the network for an upstream's hostname | Serves her own discovery document or JWKS if TLS is not enforced |
| M5 | An insider or compromised workload | Reaches the Kratos admin API, its database, or `secrets.cipher` |
| M6 | Mallory with a stolen upstream account | Phished or bought credentials at the social provider |
| M7 | A former Acme employee | Disabled at Acme's IdP, still holds a Kratos session |

## 3. Trust boundaries

| ID | Boundary | Flows that cross it | What the receiving side must not assume |
|---|---|---|---|
| B1 | Browser to Kratos | F1, F5, F7 | That a callback was produced by a login this browser started, for the provider named in the URL |
| B2 | Browser to upstream provider | F3, F4 | That the user at the provider is the one at Kratos; Kratos cannot see this hop at all |
| B3 | Kratos to upstream provider, back channel | F6 | That discovery, keys and tokens come from the provider configured, over an authenticated channel |
| B4 | Between upstream providers | F2 to F6 when several providers are configured | That a response arriving for one provider was not produced by, or for, another |
| B5 | Kratos to its own admin API and storage | F8 | That only Kratos reads stored upstream tokens |
| B6 | Operators to Kratos configuration | F9 | That a mapper or provider change was reviewed |
| B7 | Upstream claims to local account | Inside F5 and F6: the mapper and the linking decision | That an upstream's `email` is verified, current, or within that upstream's authority |

B7 is not a network line. It is the moment upstream data becomes local fact, and it is where most real-world federation account takeovers happen.

## 4. Attack vectors

| ID | Boundary, STRIDE (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege) | Attack vector | Assets |
|---|---|---|---|
| T1 | B1; S, T | **Login CSRF.** Mallory completes a login at the social provider with her own account, stops before the callback, and makes Asha's browser open her callback URL. If Kratos accepted it, Asha would work inside Mallory's account ([RFC 9700 §4.7](https://www.rfc-editor.org/rfc/rfc9700#section-4.7)). Verified rejected | A2, A5 |
| T2 | B1, B3; S | **Code injection and callback replay.** Mallory obtains Asha's callback URL (code and `state`) from a log or `Referer` and opens it in her own browser, or replays it later. Verified rejected without any upstream token request | A2, A5 |
| T3 | B4, B1; S, I | **Mix-up.** With two providers configured, a response produced for one is delivered to the other's callback, so Kratos would redeem a code at the wrong token endpoint or trust the wrong provider's tokens ([RFC 9700 §4.4](https://www.rfc-editor.org/rfc/rfc9700#section-4.4)). Verified rejected | A1, A2 |
| T4 | B3; S | **Forged or misdirected ID tokens.** The token endpoint returns an ID token with the wrong issuer, an audience for another client, a signature from an unknown key, `alg: none`, or an expired `exp`. Verified: all five rejected | A3, A7 |
| T5 | B7; S, E | **Unverified email treated as verified.** A mapper copied from a forum marks every upstream address verified. Mallory signs in with an account claiming `ravi@example.com`, unverified; Kratos records the address as verified (verified). Ravi can no longer register with his own address, and any feature that trusts "verified email" (invitations, domain-based roles) now treats Mallory as Ravi | A3, A5 |
| T6 | B7, B4; S, E | **A provider that is not authoritative for the address.** A multi-tenant IdP lets each tenant admin set users' email addresses; a social provider asserts addresses at domains it does not run. Kratos's own collision handling refuses to log in or link (verified, message 1010016), but an application that keys on email, or a mapper that assigns tenant by domain, is fooled. Kratos's `microsoft` provider derives the issuer from the token's own `tid` claim (`provider_microsoft.go`), so a tenant setting of `common` or `organizations` admits every Entra tenant | A3, A5 |
| T7 | B7; S | **Mutable identifiers.** The app or the mapper keys accounts on `email` or a username instead of issuer plus subject. A reassigned address or renamed username moves an account to a new person. OIDC Core §5.7: `sub` and `iss` "are the only Claims that an RP can rely upon as a stable identifier for the End-User" ([OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability)) | A3, A5 |
| T8 | B5; I, then S | **Upstream tokens taken from Kratos.** Kratos keeps each identity's initial upstream access, refresh and ID tokens, and the admin API returns them decrypted (verified). Anyone who reaches the admin API, or the database plus `secrets.cipher`, can call the upstream's APIs as the user | A4 |
| T9 | B6; T, E | **Configuration tampering.** A change to a mapper copies an upstream `groups` claim into `metadata_public.role`, a provider's `issuer_url` is pointed at another OP, or a new provider is added. Every login after the change follows the new rules | A6, A5 |
| T10 | B3; S | **Discovery or JWKS spoofing.** With `issuer_url` on plain HTTP, or a TLS client that trusts too much, Mallory (M4) serves her own discovery document and keys, and Kratos accepts her ID tokens as the provider's | A7 |
| T11 | B3; D | **Upstream outage.** The provider is down, rate-limits Kratos, or revokes Kratos's client registration. Users without another credential cannot log in | A8 |
| T12 | B2; S | **Upstream account compromise.** Mallory phishes Asha's social account. Kratos sees a perfectly valid login, recorded as `aal1` with method `oidc`; whatever second factor the provider used, or did not use, is invisible unless the mapper reads it | A5 |
| T13 | B1, B3; R | **Unattributable federated logins.** A Kratos session records the provider but not the upstream authentication time, methods (`amr`) or session; after a dispute, nobody can say which upstream login produced which session | A5 |
| T14 | B3, B1; E | **Leavers keep access.** Acme disables Asha's account. Her Kratos session continues; the OIDC strategy in Kratos v26.2.0 registers only the auth and callback routes (`strategy.go`), so there is no endpoint for an upstream's logout notification | A5 |

## 5. Impact

Ratings follow [[00 - How These Threat Models Work#Conventions]]: a first deployment with Kratos v26.2.0 defaults.

| ID | If the attack succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Asha's work lands in Mallory's account | Low: rejected by default (verified) | Medium |
| T2 | Mallory is Asha | Low: rejected by default (verified) | High |
| T3 | Codes or tokens for one provider reach another; wrong identity trusted | Low: rejected by default (verified) | High |
| T4 | Any identity at that provider | Low: rejected (verified) | Critical |
| T5 | Address squatting, invitation and role hijacking | Medium: needs a careless mapper, which is common | High |
| T6 | Cross-account or cross-tenant access in an app keyed on email | Medium | High |
| T7 | An account passes to a different person | Medium where apps key on email | High |
| T8 | Access to users' data at the upstream provider, for as long as the refresh token lives there | Medium: the admin API has no authentication of its own | High |
| T9 | Silent privilege grants or a takeover of every login through one provider | Low to Medium: needs write access to configuration | Critical |
| T10 | Arbitrary identities at that provider | Low with HTTPS issuers | Critical |
| T11 | Everyone using that provider is locked out | Medium | Medium |
| T12 | One account taken over, looking like a normal login | Medium | Medium to High |
| T13 | Slower, uncertain investigations | High | Low to Medium |
| T14 | A leaver works on until the session expires (24 hours by default) | High | Medium |

## 6. Controls

| ID | Vectors | Control | Enforced at | How to test it |
|---|---|---|---|---|
| C1 | T1, T2 | Keep Kratos's browser binding: the callback's `state` must equal the one stored in the continuity cookie of the browser that started the flow (`ValidateCallback` in `selfservice/strategy/oidc/strategy.go`). Do not proxy or rewrite callbacks in a way that drops the cookie | Kratos (B1) | Sections 3 and 4 of the run: foreign callbacks are rejected |
| C2 | T2 | PKCE on every provider that supports it (`pkce: auto`, the default, uses it whenever discovery lists `S256`; `force` for providers that support PKCE without advertising it); the callback page redirects at once (Kratos answers with a 303); no third-party content on Kratos's domain | Kratos (B1, B3) | Section 1: `code_verifier sent: True` |
| C3 | T3 | One provider ID and callback per issuer, the distinct-redirect-URI defence of RFC 9700 §4.4.2.2; Kratos also stores the provider ID in the encrypted `state` and rejects a callback whose URL names another provider, which is the "store, for each authorization request, the issuer" requirement of §4.4.2. With `pkce: force` Kratos uses one shared callback URL (`provider_config.go`), so the binding then rests on the `state` alone | Kratos (B4) | Section 3: "provider mismatch between internal state and URL" |
| C4 | T4, T10 | `generic` providers validate the ID token with the provider's discovery and JWKS: issuer, audience equal to the client ID, signature, algorithm, expiry (go-oidc's verifier, `provider_generic_oidc.go`). Configure only `https://` issuers, and let the platform's CA (certificate authority) bundle do its job | Kratos (B3) | Section 2: all five broken tokens rejected |
| C5 | T5, T6 | Mappers that (a) mark an address verified only when `email_verified` is true and the provider is trusted to verify it, and (b) for workforce or B2B providers, reject addresses outside the domains that provider may speak for, using a Jsonnet `error`, as in [[07 - Social, Enterprise and B2B SSO]]. For social providers, consider dropping unverified addresses entirely, as Kratos's GitHub quickstart mapper does (`contrib/quickstart/kratos/oidc/oidc.github.jsonnet`). Review every mapper like code | Kratos mapper (B7) | Section 5: the careful mapper leaves `kiran@example.com` unverified; the blind one does not |
| C6 | T6 | Keep Kratos's refusal to link on a colliding identifier; link only after the user proves the existing account (Kratos's 1010016 flow, [[04 - JIT Provisioning, Account Linking and Domain Claiming]]). For Entra ID, set `microsoft_tenant` to your tenant ID, not `common` or `organizations`, unless multi-tenant sign-in is intended, and then use `subject_source: oid` or the default with an allowlist of tenant IDs in the mapper | Kratos (B7) | Section 5, last row: Mallory's verified claim to Asha's address gets no session |
| C7 | T7 | Applications key users on the Kratos identity ID, which maps to `provider:subject`; never on `traits.email`. For GitHub, the subject is the numeric user ID (`provider_github.go`) | Application (B7) | Change a test user's email at the provider; the same Kratos identity logs in |
| C8 | T8 | Kratos's admin API on its own Service with a NetworkPolicy, never routed ([[10 - Admin APIs and Identity Management]]); request only the upstream scopes you need, and none beyond `openid email` if you never call the upstream's API; protect and rotate `secrets.cipher`; revoke upstream refresh tokens at the provider when an identity is deleted | Network and Kratos (B5); upstream registration | From an application pod, the admin API cannot connect |
| C9 | T9 | Provider configuration and mappers in a reviewed repository; no role assignment from upstream claims without an explicit allowlist; alerts on configuration changes | Operators (B6) | A pull request that changes a mapper requires a second reviewer |
| C10 | T11 | At least one non-federated way in for each user who needs it (a passkey or password added in settings), and a break-glass admin path that does not depend on the provider | Kratos (B3) | Block the provider's hostname in a test; a user with a passkey still logs in |
| C11 | T12 | Require a second factor at Kratos for sensitive actions regardless of the upstream (`required_aal` and step-up, [[08 - MFA, Passkeys and Step-Up in Kratos]]); for workforce providers, request and check `acr` or `amr` in the mapper | Kratos and application (B2, B7) | An `aal1` OIDC session is refused at an `aal2` endpoint |
| C12 | T13 | Copy the upstream `sub`, `iss`, `auth_time` and `amr` into the session's audit log or identity metadata through the mapper or a webhook; ship Kratos logs centrally ([[07 - Audit Trails and Identity Events]]) | Kratos and log pipeline | One login yields a log record with upstream subject and time |
| C13 | T14 | Deprovisioning that reaches Kratos: delete the identity's sessions when the workforce IdP or HR system reports a leaver (SCIM, the System for Cross-domain Identity Management provisioning API, or a scheduled reconciliation, [[06 - Offboarding Done Completely]]); shorter sessions for workforce users | Provisioning service (B3) | Disable a test user upstream; their Kratos session dies within the agreed time |

## 7. Detection signals

| ID | Vectors | Signal | Where it comes from |
|---|---|---|---|
| D1 | T1, T2 | Errors "query state parameter does not match the state parameter from the session cookie" and "The browser does not contain the necessary cookie to resume the session" | Kratos self-service error records and logs (both verified below) |
| D2 | T3 | "provider mismatch between internal state and URL" | Kratos errors (verified below) |
| D3 | T4, T10 | Login flow messages 4000001 with "id token issued by a different provider", "expected audience", "failed to verify signature", "unexpected signature algorithm", "token is expired" | Kratos flow messages and logs (verified below); a burst of signature failures right after a provider's key rotation is benign, a burst without one is not |
| D4 | T5, T6 | 1010016 conflicts on federated logins; new identities whose verified address belongs to an existing user elsewhere or a domain outside the provider's authority | Kratos events; a periodic identity report grouped by provider and email domain |
| D5 | T7 | Two identities with the same email trait, or an identity whose provider subject changed | Identity report |
| D6 | T8 | Admin API calls with `include_credential=oidc` from anything but the operators' tooling | Proxy or mesh logs in front of the admin API |
| D7 | T9 | Changes to provider configuration or mappers outside reviewed deployments | Repository and deployment audit logs |
| D8 | T11 | Upstream error rate and latency on the token endpoint; a drop in federated logins | Kratos logs and metrics |
| D9 | T12 | Federated logins from new countries or devices for one identity; the provider's own security notifications | Kratos session devices and locations (trusting client IP headers only behind a proxy that sets them, see the baseline in [[00 - How These Threat Models Work]]) |
| D10 | T13 | Sessions with no upstream audit record | C12's log |
| D11 | T14 | Sessions for identities a reconciliation marked as leavers | Provisioning reconciliation report |

## 8. Residual risks

| ID | Risk | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | An upstream account takeover is a Kratos account takeover (T12) | Federation delegates authentication; Kratos cannot see the upstream's second factor unless the provider reports it | The product owner, mitigated by step-up at Kratos |
| R2 | The provider's word about email is the provider's word (T5, T6) | `email_verified` means the provider verified it once; domain authority is your judgement | The product owner, per provider |
| R3 | Stored upstream tokens exist (T8) | Kratos keeps the initial tokens; the admin API returns them | The platform owner; limited by scopes and admin API isolation |
| R4 | Sessions outlive upstream disablement (T14) | No upstream logout receiver in the open-source OIDC strategy; reconciliation has a delay | The product owner, by session lifespan |
| R5 | Upstream outages stop federated-only users (T11) | Availability is the provider's | The product owner, by offering a second credential |
| R6 | A provider that can issue tokens Kratos accepts can impersonate its own users (T4, T10) | That is what trusting an issuer means | The platform owner, by choosing providers |

## Verifying the model: Kratos against a scriptable upstream provider

Real providers cannot be asked to send a token with the wrong audience. The script runs two copies of a small OpenID Provider written for this purpose (`op/main.go`, Go standard library): it logs every visitor in without a password as whoever the script configured, records what Kratos sent, and can break the next ID token on request (`/admin/set?mode=wrong-iss`). One copy is the `acme` provider with a careful mapper, the other the `social` provider with a careless one. Kratos v26.2.0 runs with both as `generic` providers. `probe.py` drives the browser side with the same scripted browser as [[01 - Ory Polis - Enterprise SSO as OAuth]]. Files: `demos/08-threat-models/09-oidc-federation/` (`run.sh`, `op/`, `probe.py`, `kratos.yml`, `identity.schema.json`, `careful.jsonnet`, `blind.jsonnet`).

> [!warning] Toy code
> The upstream provider has no login, no consent and an unauthenticated `/admin/set`. It exists to send Kratos tokens a real provider never would. Run it only on 127.0.0.1.

How the provider breaks a token, in `op/main.go`:

```go
switch c["mode"] {
case "wrong-iss":
	claims["iss"] = "https://evil.example"
case "wrong-aud":
	claims["aud"] = "some-other-client"
case "expired":
	claims["iat"], claims["exp"] = now.Add(-2*time.Hour).Unix(), now.Add(-time.Hour).Unix()
case "bad-sig":
	k = otherKey
case "alg-none":
	header["alg"], k = "none", nil
}
```

The two mappers differ in one line: `careful.jsonnet` writes `verified_addresses` only `if std.objectHas(claims, 'email_verified') && claims.email_verified`, `blind.jsonnet` always.

```bash
cd "demos/08-threat-models/09-oidc-federation"
./run.sh   # ORY_BIN=/dir/with/kratos if not built into ../../bin
```

Output (Kratos v26.2.0 built from the tag, Go 1.27.4, Python 3.13, captured 2026-11-29):

```text
Version: master (Kratos built from the v26.2.0 tag), go1.27.4, toy OPs from op/main.go

== 1. Asha signs in with her company IdP (acme); what Kratos sends upstream
  Asha, acme, honest ID token                  SESSION identity c1a22e70 oidc=['acme:248289761001'] verified=[('asha@example.com', True)]
  authorization request parameters: ['client_id', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'response_type', 'scope', 'state']
  nonce sent: False; PKCE method: S256; state length: 178 chars
  token request: client_secret_basic, code_verifier sent: True
  admin API returns stored upstream tokens: ['initial_access_token', 'initial_id_token', 'initial_refresh_token']; access token equals the one the OP issued: True

== 2. A broken or forged ID token from the acme provider (fresh browser each time)
  wrong-iss                                    NO SESSION, login UI: 4000001: oidc: id token issued by a different provider, expected "http://127.0.0.1:23052" got "https://evil.example"
  wrong-aud                                    NO SESSION, login UI: 4000001: oidc: expected audience "kratos" got ["some-other-client"]
  bad-sig                                      NO SESSION, login UI: 4000001: failed to verify signature: failed to verify id token signature
  alg-none                                     NO SESSION, login UI: 4000001: oidc: malformed jwt: unexpected signature algorithm "none"; expected ["RS256"]
  expired                                      NO SESSION, login UI: 4000001: oidc: token is expired (Token Expiry: 2026-11-29 19:34:08 +0530 IST)

== 3. Callback replay and cross-provider delivery
  Asha's used callback URL, same browser       HTTP 303 to http://127.0.0.1:23055/ (she is already signed in)
  Asha's used callback URL, another browser    ERROR   The browser does not contain the necessary cookie to resume the session. This is a security violation and was blocked. Please clear your browser's cookies and cache and try again!
  token requests the acme OP received for these: 0
  social code+state delivered to /callback/acme ERROR   Unable to complete OpenID Connect flow: provider mismatch between internal state and URL.

== 4. Login CSRF: Mallory's callback URL opened in Asha's browser
  Mallory's callback in Asha's browser         ERROR   Unable to complete OpenID Connect flow because the query state parameter does not match the state parameter from the session cookie.
  the same callback in Mallory's own browser   SESSION identity 8feb957e oidc=['social:soc-77'] verified=[('mallory@example.net', True)]

== 5. email_verified=false from each provider, for an address nobody has registered yet
  acme (careful mapper), kiran@example.com     SESSION identity 644d55fd oidc=['acme:acme-unverified'] verified=[('kiran@example.com', False)]
  social (blind mapper), ravi@example.com      SESSION identity 1e36290b oidc=['social:soc-ravi'] verified=[('ravi@example.com', True)]
  social claims Asha's address, verified       NO SESSION, login UI: 1010016: You tried to sign in with "asha@example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "asha@example.com" at "Social IdP" as another way to sign in.
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Section 1.** Kratos's authorization request carried `state` (178 characters: the encrypted protobuf holding flow ID, provider ID and PKCE verifier, `GenerateState` in `state.go`), an `S256` PKCE challenge because the provider's discovery advertised it, and no `nonce`. In the authorization code flow `nonce` is OPTIONAL (OIDC Core §3.1.2.1); Kratos relies on `state`, PKCE and the continuity cookie instead, and only validates `nonce` for ID tokens submitted directly by native apps (`ProcessIDToken` in `strategy.go`). The identity's identifier is `acme:248289761001`, provider plus subject (C7). The last line is T8: the admin API returned the upstream access token Kratos received, byte for byte, with the refresh and ID tokens.
- **Section 2 (T4).** All five broken ID tokens were refused before any identity was touched, each with a precise reason. These checks come from go-oidc's verifier with the client ID as audience; a `generic` provider gets them without configuration.
- **Section 3 (T2, T3).** Opening Asha's used callback in her own browser just sent her to the app (she was already signed in). In another browser, Kratos refused because that browser had no continuity cookie, and the upstream provider saw no token request at all: a leaked callback URL is useless on its own. A callback produced by the `social` provider and delivered to `/callback/acme` was refused because the encrypted `state` names `social`.
- **Section 4 (T1).** Mallory's genuine callback URL, opened in Asha's browser, failed the comparison with Asha's continuity cookie. The same URL in Mallory's browser logged Mallory in, which shows that the URL itself was valid: the binding to the browser is what stopped the attack.
- **Section 5 (T5, T6).** With `email_verified: false`, the careful mapper registered `kiran@example.com` as unverified; the blind mapper registered `ravi@example.com` as verified, although nobody verified it. Kratos took the mapper's word. When the social provider claimed Asha's existing address, even as verified, Kratos refused and asked for proof of the existing account; that part needs no configuration.

Two runs gave the same results. Random values: identity IDs and the expiry time in the `expired` message.

## How it looks in Ory

| Concern | Kratos v26.2.0 | Note |
|---|---|---|
| Browser binding | Encrypted `state` with flow ID, provider ID and PKCE verifier, compared with the continuity cookie | Verified above; nothing to configure |
| PKCE | `pkce: auto` (default), `never`, `force`; `force` switches to the shared callback `/self-service/methods/oidc/callback` | Prefer `auto` with providers that advertise `S256` |
| `nonce` | Not sent in browser flows; validated for native ID token submission | Fine for the code flow |
| ID token validation (`generic`) | Issuer, audience, signature, algorithm, expiry | Verified above |
| `claims_source` | `id_token` (default) or `userinfo` | Userinfo claims fill in a missing issuer from the ID token |
| GitHub provider | OAuth 2.0 and GitHub's REST API, no ID token; subject is the numeric user ID; email from `/user/emails` (primary, with its `verified` flag) only with scope `user:email` | T4 does not apply; TLS to `api.github.com` is the trust anchor |
| Microsoft provider | Issuer derived from the token's `tid`; `subject_source` `userinfo`, `me` or `oid` | Pin `microsoft_tenant` unless multi-tenant is intended |
| Identifier | `<provider id>:<subject>` | Never reuse a provider ID for a different issuer |
| Email collision | Refuses and offers linking after proof (1010016); `account_linking_mode: automatic` has no effect in open source | [[04 - JIT Provisioning, Account Linking and Domain Claiming]] |
| Stored upstream tokens | Initial access, refresh and ID tokens, encrypted with `secrets.cipher`, returned decrypted by the admin API with `include_credential=oidc` | Baseline row in [[00 - How These Threat Models Work]] |
| Upstream logout | No receiver route in the OIDC strategy | Reconcile or revoke sessions yourself |

Kratos organizations, which route enterprise users to per-customer OIDC or SAML connections by email domain, are Ory Network and Ory Enterprise License features ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]). The open-source route is one provider entry per connection, as above and in [[04 - Multi-Tenant B2B SaaS with Customer IdPs]].

> [!question] Verify against current documentation
> The provider list and per-provider options change between Kratos releases. Every behaviour here was measured on v26.2.0 or read from `selfservice/strategy/oidc/` at the `v26.2.0` tag.

## In the homelab

A read-only search of the homelab repository (2026-11-29) found no OIDC or SAML configuration today; Grafana and Airflow use their own logins. The capstone adds GitHub sign-in to Kratos ([[07 - Federating GitHub]], [[Lab 12 - Federating GitHub and Keycloak via OIDC]]), and this model is the one that applies to it. GitHub changes three rows: there is no ID token, so T4's checks are replaced by TLS to GitHub's API; the subject is GitHub's numeric user ID, which is stable across username changes (T7 handled by Kratos); and Kratos's quickstart mapper for GitHub already drops unverified addresses (T5). The decisions that remain yours, raised again when the capstone is written: whether anyone with a GitHub account may register or only an allowlist of GitHub user IDs (enforceable with a mapper `error`, the same technique as the domain check in [[07 - Social, Enterprise and B2B SSO]]); whether GitHub-only users get a second credential for when GitHub is unreachable (T11); and which GitHub scopes Kratos requests, since Kratos stores the token it gets (T8).

## Security review checklist

- [ ] Every provider uses an `https://` issuer; `generic` is used where the provider speaks OIDC, so ID tokens are validated.
- [ ] One provider ID per issuer, never reused; callbacks are not rewritten by proxies in a way that loses Kratos's cookies.
- [ ] PKCE is in use (`auto` with `S256` advertised, or `force`).
- [ ] Each mapper marks addresses verified only when `email_verified` is true and the provider is trusted to verify; workforce and B2B mappers reject addresses outside the provider's domains.
- [ ] Applications key users on the Kratos identity ID, never on email.
- [ ] Entra ID providers pin `microsoft_tenant`, or check tenant IDs against an allowlist.
- [ ] Upstream scopes are the minimum; the Kratos admin API is isolated; `secrets.cipher` is protected and rotated.
- [ ] Provider configuration and mappers live in a reviewed repository; changes alert.
- [ ] Users who depend on one provider can add a second credential; break-glass access does not depend on any upstream.
- [ ] Sensitive actions require step-up at Kratos regardless of the upstream.
- [ ] Leavers' sessions are revoked by provisioning or reconciliation within an agreed time.
- [ ] Kratos's state, collision and ID token errors (D1 to D4) are collected and alerted on.

## Key takeaways

- Kratos v26.2.0 already stops the protocol attacks on the relying party: login CSRF, callback replay, mix-up between its providers, and forged, misdirected or expired ID tokens were all rejected, with precise error messages you can alert on.
- What it cannot decide for you happens at the boundary between upstream claims and local accounts: the mapper decides what "verified" means, and a careless one turned an unverified address into a verified one.
- Kratos keys federated identities on provider plus subject and refuses to link on a colliding email; applications must key on the Kratos identity, never on the email address.
- Kratos stores upstream tokens and its admin API returns them; isolate the admin API and request only the scopes you need.
- Upstream account compromise, outages and leavers are residual risks of federation itself; step-up, second credentials and deprovisioning reduce them.

## Common misconceptions

- **"Without `nonce` the flow is unsafe."** In the code flow `nonce` is optional; Kratos binds the response to the browser with an encrypted `state`, PKCE and a cookie, and the run shows each defence working.
- **"The provider verified the email, so it is safe to link."** `email_verified` says the provider checked it once, not that it may speak for that domain. Kratos links only after proof; your mapper and app must be as careful.
- **"Mix-up needs `iss` in the authorization response."** RFC 9700 offers distinct redirect URIs as an alternative defence; Kratos combines it with the provider in the encrypted `state`.
- **"Federation means we hold no credentials."** Kratos holds upstream access and refresh tokens for every federated user.
- **"Disabling a user at the IdP ends their sessions."** It stops new logins only.

## Self-check questions

1. Why did Mallory's callback URL fail in Asha's browser but succeed in her own?
2. What did the upstream provider's token request counter show for the replayed callback, and why does that matter?
3. Which two mechanisms in Kratos defend against mix-up, and which one remains when `pkce: force` is set?
4. Which ID token checks did section 2 exercise, and which component performs them?
5. Why did the blind mapper's result matter even though Kratos refused to link on a collision?
6. Name two vectors that apply to GitHub sign-in in the homelab and one that does not, with the reason.

> [!success]- Answers
> 1. The callback's `state` is compared with the one in the continuity cookie of the browser that started the flow. Asha's browser had a different flow; Mallory's had the matching cookie.
> 2. Zero token requests: Kratos rejected the callback before redeeming the code, so a leaked callback URL cannot even spend the code.
> 3. The provider-specific callback URL (distinct redirect URIs) and the provider ID inside the encrypted `state`. With `pkce: force` all providers share one callback, so only the `state` binding remains.
> 4. Issuer, audience, signature, algorithm (`none`) and expiry; go-oidc's verifier, configured by Kratos's `generic` provider with the discovery document and the client ID.
> 5. No collision existed for `ravi@example.com`, so Kratos registered Mallory's identity with Ravi's address marked verified. That blocks Ravi's own registration and fools anything that trusts verified email.
> 6. Apply: T5 or T7 if the mapper or app is careless about email (GitHub's mapper drops unverified addresses, the subject is the numeric ID), T8 (Kratos stores GitHub's token), T11 (GitHub outage), T12 (a phished GitHub account). Does not apply: T4, because GitHub sign-in uses OAuth 2.0 and its API, not an ID token.

## Exercises

1. Add a `kid` mismatch and a token signed with `HS256` using the client secret to `op/main.go`, and record Kratos's answers.
2. Change the `acme` provider to `pkce: force`, rerun section 3, and confirm the callback URL changes and the mix-up row still fails.
3. Write a mapper for a workforce provider that rejects addresses outside `example.com`, requires `email_verified`, and copies `amr` into `metadata_public`; rerun section 5.
4. Delete an identity through the admin API and check whether Kratos revokes the upstream refresh token at the provider (watch the toy provider's log). Write down what you would have to add.
5. For your own app, list every place that reads `traits.email`, and decide for each whether it should read the identity ID instead.

## What changed in your mental model?

Before: OIDC federation is "add a social login button", and the danger is in the protocol. After: Kratos handles the protocol defences well, measurably, and the real decisions sit where upstream claims become local facts (which addresses count as verified, which provider may speak for which domain, what the application keys accounts on) and in what Kratos keeps afterwards (upstream tokens, long sessions that ignore upstream disablement).

## Can you explain this to a teammate?

A teammate wants to add "Sign in with Google" and asks what can go wrong. In two minutes, explain which attacks Kratos already blocks (use sections 2 to 4 of the run), the one line of Jsonnet that decides whether an address is verified, and why the app must key users on the Kratos identity ID.

## Red-team this design

> PrintShop adds "Sign in with Microsoft" using Kratos's `microsoft` provider with `microsoft_tenant: common`, and a mapper that copies `email` into the trait and marks it verified. The app gives users from `@acme.example.com` access to Acme's workspace, and grants admin rights when the upstream `groups` claim contains `PrintShop-Admins`. Kratos requests `openid email offline_access Files.Read.All` "in case we need it later". The Kratos admin API is reachable from every namespace for a support dashboard.

What can go wrong?

> [!success]- Discussion
> - **`common` tenant:** any Entra tenant's users can sign in, and Kratos derives the issuer from the token's own `tid` (T6).
> - **Email marked verified, tenant by domain:** any tenant admin can give a user an `@acme.example.com` address and enter Acme's workspace (T5, T6, T7). Tenant must come from a pinned provider or a tenant-ID allowlist, never from the email domain.
> - **Admin from an upstream group claim:** any tenant can create a group with that name (T9). Grant roles inside PrintShop.
> - **Excess scopes plus reachable admin API:** Kratos stores a refresh token that reads every user's files, and any pod can fetch it decrypted (T8).
> - **Fix:** pin the tenant or allowlist tenant IDs, careful mapper, roles in Kratos metadata or Keto, minimal scopes, admin API isolated.

## Common interview and system-design question

*"You add three social and enterprise OIDC providers to your login. What do you have to get right?"* A strong answer separates protocol defences (`state` bound to the browser, PKCE, per-provider callbacks against mix-up, full ID token validation) from account decisions (key on issuer plus subject, link only after proof, treat `email_verified` as one provider's statement within its authority, domain checks for enterprise providers), and covers what the RP stores (upstream tokens, minimal scopes), availability (a second credential), upstream compromise (step-up at the RP) and leavers (deprovisioning). It shows how to verify each claim, for example with a scriptable test provider like the one in this model.

## What to build next

Do exercise 3, then read [[10 - Threat Model - LDAP-Connected Enterprises]], where the enterprise directory is not federated at all but queried directly, and the boundary moves into your own network.

**Next:** [[10 - Threat Model - LDAP-Connected Enterprises]]
