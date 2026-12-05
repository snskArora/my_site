#iam-ory #ory-stack #polis

# Ory Polis: enterprise SSO as OAuth

> [!abstract] What you will learn
> - What Ory Polis (formerly BoxyHQ Jackson) is, and why it exists next to Kratos in an open-source Ory deployment.
> - How Polis turns a customer's SAML (or OIDC) identity provider into a plain OAuth 2.0 and OpenID Connect provider, with tenants, products and connections.
> - The complete flow, captured hop by hop: Kratos v26.2.0 → Polis 26.2.0 → Keycloak 26.8.2 (SAML) → Polis → Kratos, ending in a Kratos session.
> - What Kratos stores about such a user, and why the subject being an email address matters.
> - Three behaviours of Polis 26.2.0 that a security review should know, confirmed live or read from source: redirect URIs matched by origin only, client secret skipped when PKCE is used, and a default `CLIENT_SECRET_VERIFIER` of `dummy`.
> - How many Kratos provider entries you need per customer, and where Kratos organizations (OEL and Ory Network only) would differ.

## The problem

Business customers want their employees to sign in to your product with the company's identity provider: Okta, Microsoft Entra ID, Google Workspace, ADFS, Keycloak. Many of those connections are SAML 2.0 ([[01 - Why Enterprises Still Use SAML]]), and each customer has its own metadata, certificates and attribute names. Open-source Kratos does not speak SAML to browsers: its `saml` strategy covers only API flows, and B2B "organizations" with per-customer SAML or OIDC connections are an Ory Network and Ory Enterprise License (OEL) feature (root [[IAM and Ory/_landing|landing page]], editions table). Kratos does speak OpenID Connect as a client, to any provider ([[07 - Social Sign-In and Account Linking]]).

Ory Polis fills the gap. Its documentation: "Ory Polis - formerly known as BoxyHQ Jackson - is an Enterprise Single Sign-On (SSO) service for SAML and OIDC identity providers. It implements SSO as an OAuth 2.0 flow, abstracting away the complexities of the underlying SAML or OIDC protocol" ([Introduction to Ory Polis](https://www.ory.com/docs/polis), read 2026-11-29). Polis is open source under Apache 2.0 (`LICENSE` at `v26.2.0`) and still ships as `boxyhq/jackson:26.2.0` (the image name has no `v`).

So: the customer's IdP speaks SAML to Polis; Polis speaks OpenID Connect to Kratos; Kratos keeps sessions for your app as usual.

## Concepts

| Term | Meaning in Polis |
|---|---|
| **Tenant** | Your customer, usually identified by their domain, for example `acme.example.com` |
| **Product** | Your application, for example `app`. One Polis can serve several products |
| **Connection** | One tenant's IdP configuration for one product: SAML metadata (or OIDC provider details), allowed redirect URLs, and a generated `clientID` and `clientSecret` |
| **SP entity ID / audience** | Polis's SAML identity towards IdPs, from `SAML_AUDIENCE` (default `https://saml.boxyhq.com`, `npm/src/index.ts`) |
| **ACS URL** | Where IdPs post SAML responses: `EXTERNAL_URL` + `/api/oauth/saml` (`lib/env.ts`) |
| **OIDC issuer** | `EXTERNAL_URL` itself; discovery at `/.well-known/openid-configuration`, signing keys from `OPENID_RSA_PRIVATE_KEY` and `OPENID_RSA_PUBLIC_KEY` (base64-encoded PEM) |

Polis's discovery document (`npm/src/controller/oidc-discovery.ts`) advertises `authorization_endpoint` `/api/oauth/authorize`, `token_endpoint` `/api/oauth/token`, `userinfo_endpoint` `/api/oauth/userinfo`, `jwks_uri` `/oauth/jwks`, response type `code`, grant `authorization_code`, ID token algorithm `RS256`, and PKCE methods `plain` and `S256`.

Polis maps SAML attributes to claims in `npm/src/saml/claims.ts`: `id` from the NameID, `email`, `firstName`, `lastName` from attributes of those names or the corresponding Microsoft claim URIs, plus `roles` and `groups` as lists, and the whole attribute set as `raw`.

## The flow

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant K as Kratos (auth.example.com)
    participant P as Polis
    participant I as Acme's IdP (Keycloak, SAML)
    B->>K: POST /self-service/login (provider=acme, csrf_token)
    K-->>B: 303 to Polis /api/oauth/authorize (client_id, state, nonce, PKCE)
    B->>P: GET /api/oauth/authorize
    P-->>B: 302 to IdP with SAMLRequest (HTTP-Redirect binding)
    B->>I: GET SAML SSO endpoint
    I-->>B: login form
    B->>I: POST username and password
    I-->>B: auto-submitting form with signed SAMLResponse
    B->>P: POST /api/oauth/saml (SAMLResponse, RelayState)
    P->>P: validate signature, audience, recipient, times
    P-->>B: 302 to Kratos callback with code and state
    B->>K: GET /self-service/methods/oidc/callback/acme?code=...
    K->>P: POST /api/oauth/token (code, client credentials, code_verifier)
    P-->>K: access_token, id_token (iss=Polis, aud=clientID, sub=NameID)
    K-->>B: 303 to app, Set-Cookie ory_kratos_session
```

What each party trusts:

| Party | Trusts | Because |
|---|---|---|
| Polis | The IdP's signing certificate from the connection's metadata | You uploaded that metadata when creating the connection |
| Kratos | Polis's ID token signature (Polis JWKS), issuer and audience | Polis is configured as a generic OIDC provider |
| Your app | The Kratos session | As in any Kratos deployment |
| Asha | The IdP's login page, on her company's domain | She never types her company password into your product |

## Seeing it: Keycloak SAML → Polis → Kratos

The demo runs Keycloak 26.8.2 (`quay.io/keycloak/keycloak:26.8.2`, development mode) as Acme's SAML IdP, Polis 26.2.0 (`boxyhq/jackson:26.2.0`, in-memory database), and Kratos v26.2.0 with Polis as a `generic` OIDC provider. A Python standard-library script plays the browser: it keeps a cookie jar, follows redirects, submits auto-posting SAML forms and fills Keycloak's login form, printing every hop. Files: `demos/04-ory/05-01-polis-saml-sso/`.

Setup steps in `run.sh`:

1. Generate a Polis OIDC signing key pair and a SAML signing certificate with `openssl` (never committed).
2. Start Keycloak and Polis. Polis gets `DB_ENGINE=mem`, `EXTERNAL_URL=http://127.0.0.1:21540`, `SAML_AUDIENCE=https://auth.example.com/saml`, `JACKSON_API_KEYS`, and the keys.
3. `keycloak_setup.py`: realm `acme`, user `asha` (email `asha@example.com`, Asha Rao), and a SAML client whose client ID is Polis's entity ID, with the ACS URL, signed responses and assertions, NameID format email, and attribute mappers for `email`, `firstName`, `lastName`.
4. `polis_connection.py`: fetch Keycloak's IdP metadata and create the connection through Polis's admin API, `POST /api/v1/sso` with `Authorization: Api-Key ...`, tenant `acme.example.com`, product `app`, and the Kratos callback as the only redirect URL.
5. Start Kratos with the provider passed through an environment variable, because the client ID and secret exist only after step 4:

```bash
export SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS="[{\"id\":\"acme\",\"provider\":\"generic\",\"label\":\"Acme SSO\",\"issuer_url\":\"$POLIS\",
  \"client_id\":\"$CID\",\"client_secret\":\"$CSEC\",\"scope\":[\"openid\",\"email\"],
  \"mapper_url\":\"base64://$(base64 -w0 polis.jsonnet)\"}]"
```

`polis.jsonnet`, the claims mapper ([[07 - Social Sign-In and Account Linking]]):

```jsonnet
local claims = std.extVar('claims');
local raw = std.get(claims, 'raw_claims', {});
{
  identity: {
    traits: {
      email: claims.email,
      name: std.get(raw, 'firstName', '') + ' ' + std.get(raw, 'lastName', ''),
    },
  },
}
```

`kratos.yml` enables the `oidc` method and adds a `session` hook after OIDC registration so a first-time SSO user is signed in immediately.

Then `demo.py` runs part A (Asha signs in through Kratos) and part B (a script uses Polis directly as an OAuth client, reusing Keycloak's SSO cookie so no password is needed).

Output (Polis 26.2.0, Keycloak 26.8.2, Kratos v26.2.0, Python 3.13, containers under Podman 5.4.2, captured 2026-11-29). Two runs matched except for flow IDs, codes, `RelayState`, Keycloak's session codes and the order of Keycloak's default role attributes, which the script reduces to a count:

```text
== Setup: Keycloak 26.8.2 plays Acme's SAML IdP
create realm acme -> 201
create user asha -> 201
create SAML client for Polis -> 201
== Setup: Polis connection for tenant acme.example.com, product app
connection created: tenant=acme.example.com product=app idp=http://127.0.0.1:21541/realms/acme sso_url=http://127.0.0.1:21541/realms/acme/protocol/saml redirectUrl=['http://127.0.0.1:21542/self-service/methods/oidc/callback/acme']
Polis OIDC discovery: {'issuer': 'http://127.0.0.1:21540', 'code_challenge_methods_supported': ['plain', 'S256']} token_endpoint_auth_methods_supported: (absent)
== Setup: Kratos v26.2.0 with Polis as a generic OIDC provider

== A. Asha clicks 'Sign in with Acme SSO' in a Kratos browser login flow
GET  127.0.0.1:21542/self-service/login/browser -> 303
login flow 6df7b8d4... offers OIDC providers: ['acme']
POST 127.0.0.1:21542/self-service/login?flow=6df7b8d4-5c7b-4f74-8196-c19ebd2d867d -> 303
GET  127.0.0.1:21540/api/oauth/authorize?client_id=<clientID>&code_challenge=lDMHh... -> 302
     AuthnRequest issuer=https://auth.example.com/saml acs=http://127.0.0.1:21540/api/oauth/saml query-signature=False embedded-signature=True
GET  127.0.0.1:21541/realms/acme/protocol/saml?RelayState=boxyhq_jackson_a1dcb23d7d71d667d0a428ce6b9ca278&SAMLRe... -> 200
POST 127.0.0.1:21541/realms/acme/login-actions/authenticate?session_code=5b_LHIpppzTbfb8CvOrhm9_YB9p4lgtI5fVwdjt... -> 200
POST 127.0.0.1:21540/api/oauth/saml (SAMLResponse, 11432 base64 chars)-> 302
GET  127.0.0.1:21542/self-service/methods/oidc/callback/acme?code=6e6edf05652f79c9d393521a1a93e8071e3437710916b8... -> 303
chain ended at: http://127.0.0.1:21545/

SAML response Keycloak posted to Polis:
  Issuer: http://127.0.0.1:21541/realms/acme
  NameID: asha@example.com
  Audience: https://auth.example.com/saml
  Recipient: http://127.0.0.1:21540/api/oauth/saml
  attributes: {'email': 'asha@example.com', 'firstName': 'Asha', 'lastName': 'Rao', 'Role': "6 values (Keycloak's default role list)"}
  signed elements: ['Response', 'Signature', 'Assertion', 'Signature']

Kratos session: {'active': True, 'aal': 'aal1', 'methods': ['oidc']}
Kratos identity traits: {'email': 'asha@example.com', 'name': 'Asha Rao'}
Kratos oidc credential identifiers: ['acme:asha@example.com']
Kratos stored for provider: {'provider': 'acme', 'subject': 'asha@example.com'}
Polis ID token Kratos received: {'iss': 'http://127.0.0.1:21540', 'aud': '<clientID>', 'sub': 'asha@example.com', 'email': 'asha@example.com', 'firstName': 'Asha', 'lastName': 'Rao'} lifetime: 300 s

== B. Polis as a plain OAuth 2.0 server (a script plays the client; Keycloak's SSO cookie is still in the jar)
1. authorize with redirect_uri=/not-the-registered-callback (registered: /self-service/methods/oidc/callback/acme)
   Polis redirected to /not-the-registered-callback?code=dfbbde08...
2. token request with PKCE and client_secret=wrong-secret -> 200 id_token issued
3. token request without PKCE and client_secret=wrong-secret -> 401 Invalid client_id or client_secret
4. same code, correct client_secret -> 200; token_type=bearer expires_in=300
5. userinfo -> 200 {'id': 'asha@example.com', 'email': 'asha@example.com', 'firstName': 'Asha', 'lastName': 'Rao'}
   requested: {'tenant': 'acme.example.com', 'product': 'app', 'protocol': 'saml', 'login_type': 'sp-initiated', 'redirect_uri': 'http://127.0.0.1:21542/not-the-registered-callback'}
```

### Reading the output

- **The chain in part A** is exactly the sequence diagram: nine hops, two protocols. Kratos used PKCE on its own (the `code_challenge` in the authorize URL), because Polis's discovery advertises it and Kratos's `pkce` setting defaults to automatic discovery (`selfservice/strategy/oidc/pkce.go`). Polis used the HTTP-Redirect binding with the signature embedded in the deflated `AuthnRequest` XML rather than as a query parameter ([[05 - Bindings - Redirect, POST and Artifact]]).
- **The SAML response** was addressed to Polis's entity ID (`Audience`) and ACS (`Recipient`), and both the `Response` and the `Assertion` were signed. Polis validated it and threw it away; Kratos never sees SAML ([[08 - SAML Validation Rules]]).
- **The Kratos side** looks like any social login: method `oidc`, identifier `acme:asha@example.com` (provider ID plus subject), traits from the mapper. The ID token's issuer is Polis, its audience the connection's client ID, and it lives 300 seconds, Polis's database TTL (`opts.db.ttl` defaults to 300 seconds in `npm/src/db/defaultDb.ts`).
- **The subject is the email address**, because Keycloak's NameID format was email and Polis uses the NameID as `id`. If Acme renames Asha's address, the subject changes and Kratos sees a new user. Ask customers for a persistent, opaque NameID where their IdP supports it ([[03 - Assertions, Subjects, NameID and Conditions]], [[05 - Identity Resolution]]).
- **Part B, step 1:** Polis issued a code to `/not-the-registered-callback`. The only registered URL was the Kratos callback. Polis compares only scheme, host and port by default (`npm/src/controller/oauth/allowed.ts`; path comparison happens only with `OPENID_REDIRECT_EXACT_MATCH=true`). RFC 9700 §2.1: "When comparing client redirection URIs against pre-registered URIs, authorization servers MUST utilize exact string matching except for port numbers in localhost redirection URIs of native apps." On a host that also serves other content, any path that leaks its URL (logs, `Referer`, an open redirect) can receive codes.
- **Step 2:** with PKCE, the token endpoint issued an ID token although the client secret was wrong. In `token()` (`npm/src/controller/oauth.ts`), the PKCE branch verifies the code verifier and checks the secret only for federated-app client IDs; the secret is checked only on the non-PKCE path. PKCE still binds the code to whoever started the flow, so this is not a direct takeover, but the client secret you configured in Kratos is not doing what you think.
- **Steps 3 and 4:** without PKCE the secret was checked, and the same code still worked afterwards with the right secret: a failed client authentication does not burn the code.
- **Step 5:** `userinfo` returns the same profile plus a `requested` block naming tenant, product and the protocol used.

> [!danger] Production-critical
> Set `OPENID_REDIRECT_EXACT_MATCH=true`, register exact callback URLs, and set `CLIENT_SECRET_VERIFIER` to a long random value. Its default is the string `dummy` (`npm/src/index.ts`), and the token endpoint accepts that value as the secret for the generic `client_id=dummy` and for client IDs of the form `tenant=...&product=...` (`token()` in `oauth.ts`). Reading `allowed.ts`, the exact-match branch also returns after checking only the **first** registered redirect URL, so with exact matching on, register the URL you use first, or only one. That last case is read from source; the demo did not run it.

## How it looks in Ory

- **Kratos side:** use `provider: generic` with `issuer_url` set to Polis's `EXTERNAL_URL`. Kratos v26.2.0 contains a `jackson` provider in code (`selfservice/strategy/oidc/provider_config.go`), but the open-source configuration schema does not accept it, so `generic` is the open-source route.
- **One provider entry per customer connection.** Each Polis connection has its own client ID and secret, and Kratos's provider list is static configuration. Adding a customer means adding a provider (`id: acme`, `id: globex`, ...) and reloading Kratos. Kratos organizations, which pick the right connection by email domain and manage them through an API, are Ory Network and OEL only. [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] and [[14 - Extending to Multi-Tenant B2B]] discuss how to build tenant routing around open-source Kratos.
- **Subject collisions across tenants.** Each Kratos provider ID prefixes its identifiers, so `acme:asha@example.com` and `globex:asha@example.com` are different identities. If you instead route several tenants through one Kratos provider, set Polis's `OPENID_SUBJECT_PREFIX=true` so subjects become `tenant:product:id` (`token()` in `oauth.ts`).
- **Account linking.** If Asha already has a password account with the same email, what happens depends on Kratos's account-linking behaviour; see [[04 - JIT Provisioning, Account Linking and Domain Claiming]] and [[07 - Social Sign-In and Account Linking]].
- **Polis admin API** (`/api/v1/...`) authenticates with `Authorization: Api-Key <one of JACKSON_API_KEYS>` (`lib/auth.ts`). It creates connections and reads directory data; keep it internal.
- **Polis's own data:** connections, codes, tokens and sessions in the database you configure (`DB_ENGINE`, `DB_URL`; Postgres, MySQL, MongoDB, Redis and others). Codes and tokens expire after `DB_TTL` (300 seconds by default). Use `DB_ENCRYPTION_KEY` to encrypt stored data at rest.
- **Hosted alternative:** on Ory Network and OEL, Kratos organizations provide B2B SSO directly ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Polis: "Redirect URL is not allowed" | Kratos callback (`/self-service/methods/oidc/callback/<provider id>`) not in the connection's `redirectUrl` |
| Kratos: issuer mismatch | `issuer_url` differs from `EXTERNAL_URL` (trailing slash, internal vs external hostname) |
| Polis rejects the SAML response | IdP signs with a different certificate than the uploaded metadata; audience is not `SAML_AUDIENCE`; clock skew |
| Kratos creates a second identity for an existing employee | NameID changed (email rename, transient NameID) |
| Missing name or email traits | IdP attribute names differ from `email`, `firstName`, `lastName`; adjust IdP mappers or read `raw_claims` in Jsonnet |
| Codes delivered to unexpected paths | Origin-only redirect matching (default) |
| `JWT signing keys are not loaded` | `OPENID_RSA_PRIVATE_KEY` or `OPENID_RSA_PUBLIC_KEY` unset or not base64-encoded PEM |

## Debugging

- Follow the chain hop by hop, as the demo prints it; the failing hop tells you which party to look at ([[03 - Tracing OAuth and OIDC Redirect Chains]]).
- Decode the `SAMLResponse` (base64, then XML) and check `Issuer`, `Audience`, `Recipient`, `NameID`, attributes and which elements are signed ([[04 - Reading SAML Messages]]).
- Polis records SSO traces for failed logins (`/api/v1/sso-traces`, admin API) unless `SSO_TRACES_DISABLE=true`.
- Compare Polis's discovery `issuer` with Kratos's `issuer_url` character by character.
- `GET /admin/identities/{id}?include_credential=oidc` on Kratos shows the provider, subject and the initial ID token for a user ([[10 - Admin APIs and Identity Management]]).

## When to use Polis

| Situation | Choice |
|---|---|
| Open-source Kratos, a few business customers with SAML IdPs | Polis, one connection and one Kratos provider per customer |
| Customers' IdPs all speak OIDC | Kratos generic OIDC providers directly; Polis optional (it can also front OIDC IdPs for one uniform interface) |
| Many tenants, self-service onboarding, domain-based routing | Polis plus your own tenant routing, or Kratos organizations on OEL or Ory Network |
| Consumer social login only | Kratos OIDC providers; no Polis |
| An app that only needs SAML login and has no Kratos | Polis alone as the app's OAuth server |

## Key takeaways

- Polis converts SAML (or OIDC) enterprise IdPs into a standard OAuth 2.0 and OpenID Connect provider that open-source Kratos can use as a `generic` provider.
- A connection is one tenant's IdP for one product; it has its own client ID, secret and allowed redirect URLs.
- Kratos never sees SAML; it sees a short-lived Polis ID token whose subject is the IdP's NameID.
- Polis 26.2.0 defaults to origin-only redirect matching, skips the client secret check on PKCE flows, and accepts `dummy` as the verifier secret unless you set `CLIENT_SECRET_VERIFIER`.
- In open-source Kratos each customer connection is a provider entry in configuration; organizations are Network and OEL only.

## Common misconceptions

- **"Polis is part of Kratos."** It is a separate Node.js service with its own database and admin API.
- **"Kratos validates the SAML assertion."** Polis does; Kratos validates Polis's ID token.
- **"The client secret protects the token endpoint."** Not on PKCE flows in Polis 26.2.0.
- **"Registered redirect URLs are compared exactly."** Only with `OPENID_REDIRECT_EXACT_MATCH=true`.
- **"Email is a fine subject."** Emails change; a persistent NameID is safer.

## Self-check questions

1. Which three Polis concepts identify a connection, and which credentials does a connection give you?
2. In part A, which hops carried SAML and which carried OAuth or OpenID Connect?
3. Why did Kratos use PKCE without any configuration?
4. What did part B step 1 show, and which setting changes it?
5. Why did step 2 succeed with a wrong secret?
6. What happens in Kratos when Acme renames `asha@example.com` to `asha.rao@example.com`, and how do you prevent it?

> [!success]- Answers
> 1. Tenant, product and the connection itself; it yields a `clientID` and `clientSecret` (plus the allowed redirect URLs you registered).
> 2. SAML: Polis to Keycloak (the `SAMLRequest` redirect) and Keycloak to Polis (the `SAMLResponse` POST). OAuth and OpenID Connect: Kratos to Polis (`/api/oauth/authorize`), Polis to Kratos (callback with `code`), and Kratos's back-channel token request to Polis.
> 3. Kratos's `pkce` setting defaults to automatic: it reads the provider's discovery document, and Polis advertises `code_challenge_methods_supported`.
> 4. Polis sent an authorization code to a path that was not registered, because by default it compares only scheme, host and port. `OPENID_REDIRECT_EXACT_MATCH=true` adds the path comparison.
> 5. On the PKCE path, Polis's `token()` checks the code verifier and does not check the client secret (except for federated apps).
> 6. The NameID, and therefore the subject, changes; Kratos finds no identity with `acme:asha.rao@example.com` and registers a new one. Ask the IdP for a persistent, opaque NameID (for example an immutable user ID), and plan an identity-resolution step for renames.

## Exercises

1. Restart the demo's Polis with `OPENID_REDIRECT_EXACT_MATCH=true` and rerun part B step 1. Then register two redirect URLs and use the second one, to test the exact-match behaviour read from `allowed.ts`.
2. Set Kratos's provider `pkce: never` and rerun part B with a wrong secret. What changes?
3. Change Keycloak's NameID format to a persistent user ID (`saml_name_id_format: persistent` with a suitable mapper) and compare the Kratos identifier.
4. Add a second tenant (`globex.example.com`) with its own Keycloak realm, Polis connection and Kratos provider. List every file and API call you touched, and estimate the effort for 50 customers.
5. Do [[Lab 13 - SAML SSO Through Polis]], which runs the same flow in a real browser.

## What changed in your mental model?

Before: supporting enterprise SAML meant adding SAML to your identity system. After: a protocol bridge can turn every customer IdP into one OAuth provider, and your identity system stays OIDC-only. The bridge is now a security component in its own right, with its own defaults to review: how it matches redirect URLs, how it authenticates clients, and what it uses as the user's stable identifier.

## Can you explain this to a teammate?

A teammate asks why the B2B login needs Polis "when Kratos already has OIDC". Using the hop list from part A, explain in two minutes who speaks SAML, who speaks OIDC, and what the customer's IT team has to configure.

## Red-team this design

> Polis runs with its defaults on `sso.example.com`, which also serves the marketing site and a public file-upload area. Each customer connection lists `https://auth.example.com` as its redirect URL. The Kratos provider uses `client_id: dummy`, with tenant and product passed by a small proxy, and `client_secret: dummy`. Customers' IdPs send email as NameID. The Polis admin API is reachable at `https://sso.example.com/api/v1/` with one API key stored in the frontend build "for the onboarding wizard".

What can go wrong?

> [!success]- Discussion
> - **Origin-only redirect matching** on `auth.example.com`: any path on that host can receive codes.
> - **`client_secret: dummy`:** it is Polis's default verifier, so it authenticates any client using the generic or encoded client IDs; anyone who intercepts a non-PKCE code can redeem it.
> - **Email NameID:** renames create duplicate accounts; a reassigned address at the customer gives a new employee the old employee's account.
> - **Admin API key in the frontend:** anyone can create connections (their own IdP for your tenants), read directory data and change redirect URLs.
> - **Shared host with uploads:** Polis's origin also serves attacker-controlled content, which weakens cookie and redirect boundaries.
> - **Better design:** Polis on its own host; `OPENID_REDIRECT_EXACT_MATCH=true` with exact Kratos callback URLs; per-connection client ID and secret, a strong `CLIENT_SECRET_VERIFIER`; persistent NameIDs; admin API internal only, keys in a server-side secret store; onboarding through Polis's setup links instead of a shared key.

## Common interview and system-design question

*"Your B2B product must support customer SAML SSO. You run open-source Ory. Design it."* A strong answer puts Polis between customer IdPs and Kratos, explains tenants, products and connections, walks through the hop sequence, and states what each party validates. It covers onboarding (metadata exchange, setup links), the subject choice (persistent NameID), per-tenant provider entries in Kratos, and hardening of Polis (exact redirect matching, client secret verifier, internal admin API). Strong candidates compare this with Kratos organizations on OEL or Ory Network and mention SCIM for deprovisioning ([[02 - Polis Directory Sync]]).

## What to build next

Do exercise 4 to feel the per-customer cost, then read [[02 - Polis Directory Sync]]: SSO lets people in, and directory sync is how you notice when they leave.

**Next:** [[02 - Polis Directory Sync]]
