#iam-ory #threat-models #hydra

# Threat model: OAuth clients

> [!abstract] What you will learn
> - What an OAuth client holds that is worth stealing: its credential, the codes and tokens that pass through it, its registration record, and the login session it builds from an ID token.
> - Who attacks a client, using RFC 9700's attacker model: web attackers, network attackers, attackers who can read the authorization request or response, and attackers holding a token.
> - Where the trust boundaries around a confidential web client are, drawn as a numbered data flow diagram.
> - Fifteen concrete attack vectors, from a leaked client secret and code injection to mix-up, consent phishing and tampering with the client registry, each tied to a boundary and a STRIDE category (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege).
> - The controls for each vector, which side of which boundary enforces them, and what Ory Hydra v26.2.0 does and does not do for you.
> - The detection signals Hydra and your client can produce, and the residual risks you have to accept in writing.
> - A captured audit of six Hydra client registrations, and two live checks: an unauthenticated change to a client's redirect URIs, and a secret rotation with no overlap window.

## Scope and the system being modelled

An **OAuth client** is any application that obtains tokens from an authorization server: to sign a user in with OpenID Connect (OIDC, the identity layer on top of OAuth 2.0), to call an API on the user's behalf, or both. This model covers the reference shape, a **confidential web client**: a server-side application that can keep a secret, receives the authorization code on its own backend, and keeps tokens on the server. It also covers what every client shares regardless of shape: its registration at the authorization server, its redirect URIs, its consent grants and its scopes.

The other client shapes have their own models, which start from this one and describe only the differences: [[04 - Threat Model - Public Single-Page Apps]], [[05 - Threat Model - Mobile Apps]], [[06 - Threat Model - Backend for Frontend]] and [[07 - Threat Model - Machine-to-Machine Services]]. The protocol mechanics are in [[02 - Roles, Clients and Client Authentication]], [[03 - Authorization Code Flow with PKCE]] and [[12 - OAuth Attacks and the Security BCP]]; this chapter does not repeat them.

**The system.** `reports-web` is a Go application at `app.example.com`. It signs users in with Ory Hydra at `auth.example.com` using the authorization code flow with PKCE (Proof Key for Code Exchange, RFC 7636: a per-login secret that binds the code to the client instance that asked for it). It stores the access and refresh tokens in its own session database and calls `api.example.com` with the access token. Asha uses it. Ravi registers clients in Hydra. A third-party application, `partner-sync` at `partner.example.net`, is also registered and asks Asha for access to her invoices.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | The client credential: a client secret, or the private key for `private_key_jwt` | Whoever holds it *is* the client at the token endpoint. With it, a stolen code or refresh token becomes redeemable. |
| A2 | Authorization codes, while they travel through the browser | A code plus whatever the token endpoint requires (client credential, PKCE verifier) becomes tokens. |
| A3 | Access and refresh tokens held by the client | Bearer credentials for Asha's data. Refresh tokens last much longer (Hydra's default `ttl.refresh_token` is 720 hours). |
| A4 | The login result: the ID token and the application session cookie built from it | The client decides *who the user is* from it. Getting it wrong is account takeover inside the client. |
| A5 | The client's registration record at the authorization server | Redirect URIs, grant types, scopes, audiences, `skip_consent`. Changing it changes where codes go and what tokens can do. |
| A6 | The per-login transaction state: `state`, PKCE verifier, OIDC `nonce`, and the redirect URI used | These bind the response to the browser that started the flow. Lose the binding and injection and CSRF (cross-site request forgery) attacks work. |
| A7 | Asha's remembered consent for the client | Lets later authorization requests complete without asking her. |
| A8 | The client's ability to log users in at all | If the client cannot reach Hydra, or its secret was rotated without notice, nobody logs in. |

## 2. Actors

**Legitimate actors.** Asha, the user, with a browser. Ravi, the administrator who registers and changes clients through Hydra's admin API or a GitOps repository. The client's operators (team-data for `reports-web`), who hold the deployment and its secrets. Hydra, the authorization server. The API at `api.example.com`, the resource server.

**Threat actors**, using the attacker classes of RFC 9700 §3 ([RFC 9700](https://www.rfc-editor.org/rfc/rfc9700#section-3), the OAuth 2.0 Security Best Current Practice, January 2025):

| Actor | RFC 9700 class | Position and capability |
|---|---|---|
| Mallory as a web attacker | A1 | Runs websites and her own browser, sends Asha links, has her own account at Hydra. RFC 9700: web attackers "may operate OAuth clients that are registered at the authorization server, and they may operate their own authorization and resource servers". |
| Mallory on the network | A2 | Controls the Wi-Fi or a proxy. Cannot break TLS, but sees and changes anything not protected by it. |
| A reader of the authorization response | A3 | Learns the code through a loose redirect URI, an open redirector, a `Referer` header, browser history, a proxy log, or a mix-up. |
| A reader of the authorization request | A4 | Learns the request, including a `plain` PKCE challenge or the `state` value, from logs or history. |
| A token holder | A5 | Has an access token, for example from a compromised or counterfeit resource server. |
| A malicious or compromised third-party client operator | A1 | Operates `partner-sync`. Chooses its client name and logo, asks for scopes, and receives real tokens for every user who consents. |
| An insider or a compromised workload | Not in RFC 9700 | A pod in the cluster, a CI job, or a person with access to the client's secret store, its logs, or Hydra's admin port. |

## 3. Trust boundaries

```mermaid
flowchart LR
    subgraph U["Zone: Asha's browser (untrusted)"]
        BR(["Browser"])
    end
    subgraph C["Zone: reports-web (app.example.com)"]
        APP["Client backend"]
        TS[("Session and token store")]
        SEC[("Client secret or private key")]
    end
    subgraph AS["Zone: identity (auth.example.com)"]
        HP["Hydra public API"]
        HA["Hydra admin API"]
        HD[("Hydra database: clients, grants, tokens")]
    end
    subgraph R["Zone: API (api.example.com)"]
        API["Resource server"]
    end
    subgraph O["Zone: operators"]
        RAVI(["Ravi, CI, GitOps"])
    end
    EV(["Mallory: evil.example, a second AS, a third-party client"])
    BR -->|"F1 start login, pre-login cookie"| APP
    APP -.->|"F2 302 to authorize: client_id, redirect_uri, state, code_challenge"| BR
    BR -->|"F3 authorization request"| HP
    HP -.->|"F4 303 to redirect_uri: code, state"| BR
    BR -->|"F5 callback with code"| APP
    APP -->|"F6 token request: code, verifier, client auth"| HP
    APP <-->|"F7 tokens at rest"| TS
    SEC -->|"F8 credential loaded"| APP
    APP -->|"F9 API call with access token"| API
    RAVI -->|"F10 client registration and changes"| HA
    HA --> HD
    HP --> HD
    APP -.->|"F11 application session cookie"| BR
    EV -.->|"F12 links, injected codes, a lookalike client"| BR
```

| Boundary | Between | Flows that cross it | What the receiving side must verify |
|---|---|---|---|
| B1 | Browser and client | F1, F2, F5, F11 | That a callback belongs to a flow *this browser* started (`state`, PKCE, `nonce`); that the code is fresh |
| B2 | Browser and Hydra | F3, F4 | That `client_id` exists, `redirect_uri` exactly matches the registration, scopes are allowed; that the user really consented |
| B3 | Client and Hydra, back channel | F6 | Client authentication; PKCE verifier; code single use and bound to the client and redirect URI |
| B4 | Client and API | F9 | Token signature or introspection, issuer, audience, expiry, scope |
| B5 | Operators and Hydra's admin API | F10 | **Nothing, in Hydra itself.** The admin API has no authentication; the boundary exists only if the network enforces it |
| B6 | Client and its own secret and token stores | F7, F8 | That only the client process can read the secret and the tokens |
| B7 | The client and *other* authorization servers it trusts | F3 to F6, if more than one authorization server (AS) | That a response came from the AS the client sent the user to (mix-up) |

B5 is the boundary teams forget. Every redirect URI check in B2 is only as strong as the integrity of the registration record behind it, and in self-hosted Hydra that record can be changed by anyone who can send an HTTP request to the admin port ([[11 - Trust Boundaries and Threat Modeling Basics#Where the trust boundaries are in identity systems]]).

## 4. Attack vectors

| ID | Boundary, STRIDE | Attack vector |
|---|---|---|
| T1 | B6, B3; S | **Client secret theft.** The secret leaks from the repository, a container image, an environment dump, a CI log or a support ticket. Mallory now authenticates as `reports-web` at the token endpoint and can redeem codes and refresh tokens she obtains elsewhere (RFC 6819 §4.1.1). |
| T2 | B2; I | **Redirect URI manipulation.** Mallory starts an authorization request with `redirect_uri` pointing somewhere she can read: a lookalike path, an extra query parameter, a subdomain, a plain-HTTP URI. If the server matches loosely, the code goes to her (RFC 9700 §4.1). |
| T3 | B1; I | **Code leakage after it arrives.** The callback page loads a third-party script, links out, or logs its full URL. The code leaks in a `Referer` header, browser history, or a log line (RFC 9700 §4.2, §4.3). An open redirector anywhere on the client's origin makes this easier (RFC 9700 §4.11.1). |
| T4 | B1, B3; S | **Authorization code injection.** Mallory has stolen one of Asha's codes (T2, T3). She starts a normal login at the client in her own browser and swaps her code for Asha's at the callback. The client redeems it with its own valid credential and logs Mallory in as Asha (RFC 9700 §4.5). |
| T5 | B1; S, T | **Login CSRF.** The reverse: Mallory gets a code for *her* account and makes Asha's browser deliver it to the client's callback. Asha is now logged in as Mallory and saves her documents into Mallory's account (RFC 9700 §4.7). |
| T6 | B7; S, I | **Mix-up.** The client trusts two authorization servers, and one is Mallory's or compromised. Asha picks Mallory's AS; Mallory redirects her to Hydra; the code comes back and the client sends it, with its credential, to the token endpoint of the AS it *thinks* it used: Mallory's (RFC 9700 §4.4.1). |
| T7 | B3; S | **No PKCE on a confidential client.** The client relies only on its secret. A code stolen through T2 or T3 is still useless without the secret, but T4 works because the client itself redeems the injected code. RFC 9700 §2.1.1 recommends PKCE for confidential clients for exactly this reason. |
| T8 | B6; I | **Token theft from the client.** Refresh tokens sit in the session database or a cache, unencrypted, and leak in a backup, a SQL injection or an over-broad read replica. For a confidential client, RFC 6749 binds refresh tokens to the client's credential, so T8 alone is not enough; T8 with T1 is long-term access to every user. |
| T9 | B4; E, I | **Over-broad tokens.** The client asks for every scope "in case", and the tokens are not audience-restricted. A token leaked from one API call (A5) works at every other API (RFC 9700 §2.3, §4.9). |
| T10 | B2; S, E | **Malicious or compromised third-party client.** `partner-sync` uses a reassuring name and logo, asks for broad scopes, and Asha clicks Allow. Or a trusted partner is breached and its refresh tokens with it. If its registration has `skip_consent`, the consent app may never ask her at all. |
| T11 | B5; T, E | **Client registry tampering.** Someone who reaches the admin API, or merges into the repository it is configured from, adds `https://evil.example/cb` to a trusted client's redirect URIs, flips `skip_consent`, widens its scopes, or registers a new client. Every B2 check now works in Mallory's favour. |
| T12 | B4; S, E | **Client ID that collides with a user.** A client registered as `ravi` gets client-credentials tokens whose `sub` is `ravi`. A resource server that authorizes on `sub` alone treats the job as Ravi (RFC 9700 §4.15). |
| T13 | B1; S | **Wrong login logic.** The client signs Asha in from an access token instead of an ID token, skips the ID token's `aud`, `iss` or `nonce` checks, or keys accounts on a mutable claim such as email ([[02 - ID Tokens and Their Validation]]). |
| T14 | B3, B4; R | **Shared or anonymous clients.** Three applications share one client registration, or nobody owns a client. When tokens are misused, nobody can say which application or team did it. |
| T15 | B3, B6; D | **Self-inflicted outage.** The secret is rotated in Hydra before the client is redeployed, or the client cannot reach Hydra's discovery or token endpoint. Nobody logs in until someone notices. |

## 5. Impact

| Vector | Impact if it succeeds |
|---|---|
| T1 + T8 | Long-term API access as every user whose refresh token was stored, until each token is revoked or expires. The worst realistic outcome for a confidential client. |
| T2, T3 + T4 | Account takeover of individual users inside the client, one stolen code at a time. |
| T5 | Asha's data written into Mallory's account; Mallory reads it later. Quiet and rarely noticed. |
| T6 | Codes and possibly tokens for Hydra delivered to Mallory's server, for every user who picks her AS. |
| T7 | No harm on its own, but it is what lets T4 succeed: every stolen code becomes a login as its owner, because the client cannot tell its own flow from an injected one. |
| T9 | One leaked token is a skeleton key for every API that accepts it. |
| T10 | Legitimate-looking, consented, long-lived access for a third party, which logs show as normal. |
| T11 | Codes for *any* user of the tampered client delivered to Mallory; a new client with any scopes Hydra allows. Effectively compromise of the authorization server's trust decisions. |
| T12 | Elevation of privilege at resource servers that confuse client and user identities. |
| T13 | Account takeover inside the client, regardless of how sound the OAuth flow was. |
| T14 | Slower, less certain incident response: the right client cannot be revoked without breaking others. |
| T15 | Nobody can log in to the client. |

## 6. Controls

Every control below names the side of the boundary where it is enforced. A control enforced on the wrong side, such as a redirect URI check in the client instead of the authorization server, does not count.

| Vector | Control | Enforced at | Testable statement |
|---|---|---|---|
| T1 | Prefer asymmetric client authentication: `private_key_jwt`, where Hydra stores only the public key or a `jwks_uri` (RFC 9700 §2.5: "It is RECOMMENDED to use asymmetric cryptography for client authentication"). Otherwise a long random secret held in a secret store, never in the repository or image. | Client (B6); Hydra (B3) | `grep` of the repository, image layers and CI logs finds no secret; the client registration says `private_key_jwt`. |
| T1 | A rotation runbook that accounts for Hydra having one secret per client and no overlap: deploy clients that try both secrets, or move to `private_key_jwt` with two keys in the JWKS (JSON Web Key Set) during rotation. | Operators | A rotation drill completes without failed logins (step 4 of the demo shows why it fails otherwise). |
| T2 | Exact redirect URI matching. Hydra does it: non-loopback URIs are compared as exact strings, and a mismatch goes to Hydra's error page, not to the requested URI ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]). Register only exact HTTPS URIs: no plain HTTP, no relative URIs, no development URIs on production clients. | Hydra (B2); registration review (B5) | The audit in the demo reports no HIGH redirect URI findings. |
| T3 | The callback handler redeems the code, then immediately redirects to a clean URL. The callback page has no third-party content and sends `Referrer-Policy: no-referrer`. The client has no open redirector, and its post-login `return_to` is matched against an allowlist (RFC 9700 §4.2.4, §4.11.1). | Client (B1) | The callback response is a redirect with `Referrer-Policy: no-referrer`; `?return_to=https://evil.example` is refused. |
| T4, T7 | PKCE with `S256` for every client, a fresh verifier per login stored in the pre-login session, and `oauth2.pkce.enforced: true` in Hydra so no client can skip it. For OIDC, also check `nonce`. | Client (B1); Hydra (B3) | A token request without a verifier fails for every client. |
| T5 | `state` bound to the browser's pre-login session and checked on the callback, or PKCE, which RFC 9700 §2.1 allows as the CSRF defence once the client "ensured that the authorization server supports" it. | Client (B1) | A callback carrying a code from another browser's flow is rejected ([[12 - OAuth Attacks and the Security BCP]] step 6 shows both defences working). |
| T6 | If the client trusts more than one AS: a distinct redirect URI per AS, and the client checks that the response arrived on the URI it used for that request; for OIDC, check the ID token's `iss` against the AS the user chose. Hydra does not send RFC 9207's `iss` authorization response parameter, so this is the client's job. | Client (B7) | A response arriving on AS-1's callback for a transaction started with AS-2 is rejected. |
| T8 | Tokens encrypted at rest under a key the database cannot read; refresh tokens stored only when the client needs offline access; deleted and revoked (`POST /oauth2/revoke`) at logout. | Client (B6) | A database dump contains no usable tokens; logout makes introspection of the refresh token return `active: false`. |
| T9 | Request the minimum scopes; register an `audience` per API in Hydra and request it; each API checks `aud`. | Client, Hydra, API (B4) | A token for `https://api.example.com/invoices` is refused by the reports API. |
| T10 | A review process before any third-party client is registered; no `skip_consent` for third parties; a consent screen that shows the client's verified owner, not just its self-chosen name; shorter refresh token lifetimes for third parties; a way for users to see and revoke grants (Hydra's admin `DELETE /admin/oauth2/auth/sessions/consent`). | Operators, consent app (B2) | The audit flags `skip_consent` on third-party clients; a revoked grant stops the client's refresh token. |
| T11 | Hydra's admin port never routed from outside its namespace; a network policy that admits only the login and consent app and the deployment job; client definitions managed from a reviewed repository, with merges protected. | Network (B5) | From any other pod, `PATCH /admin/clients/...` cannot connect. |
| T12 | Client IDs from a namespace that cannot collide with user subjects (a prefix such as `client:` or random UUIDs, which Hydra assigns by default); resource servers check `client_id` and grant type, never `sub` alone. | Hydra registration (B5); API (B4) | The audit's `--subjects` check reports no collision. |
| T13 | Sign in from the ID token only, validated for signature, `iss`, `aud`, `exp` and `nonce`; key accounts on `iss` plus `sub`, never email. | Client (B1) | A valid access token presented as a login credential is refused. |
| T14 | One registration per application; an `owner` on every client; the client ID in every log line at the API. | Operators | The audit reports no client without an owner. |
| T15 | Health checks on the client that exercise discovery and a token request; secret rotation through the runbook above. | Client, operators | Synthetic login succeeds every few minutes. |

> [!danger] Production-critical: the client registry is only as safe as Hydra's admin port
> Exact redirect URI matching (T2) protects nothing if Mallory can add her own URI to the registration (T11). In Ory Hydra v26.2.0 the admin API has no authentication of its own, and step 3 of the demo shows a single unauthenticated `PATCH` turning a refused `redirect_uri` into an accepted one. Treat the admin port with the same care as Hydra's signing keys.

## 7. Detection signals

| Vector | Signal | Where it comes from |
|---|---|---|
| T1 | Token requests for a confidential client from source addresses outside the client's own pods; `invalid_client` failures for that client after a rotation | Hydra's request log (`completed handling request` lines at `log.level: info`, from the `ory/x/reqlog` middleware wired in `cmd/server/handler.go`) and error log entries, which carry the caller's address in `http_request.remote`; the `OAuth2TokenExchangeError` span event with its `ErrorReason`, emitted in `oauth2/handler.go` when tracing is configured |
| T2 | Authorization requests rejected with "The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls" | Hydra error log for `/oauth2/auth`; the query string is redacted by default (`log.leak_sensitive_values` is off) |
| T4, T5 | Callbacks rejected for `state` mismatch or missing pre-login session; token exchanges failing on the PKCE verifier | The client's own logs (add a counter); Hydra `invalid_grant` errors |
| T2, T3, T4 | "The authorization code has already been used": a code was redeemed twice, which means someone else had it. Hydra revokes the tokens from the first redemption ([[12 - OAuth Attacks and the Security BCP]] step 5) | Hydra `invalid_grant` errors, `OAuth2TokenExchangeError` |
| T6 | ID tokens whose `iss` differs from the AS the user chose, or responses arriving on one AS's callback for a transaction started with another, rejected by the client | The client's own logs (add a counter to the check in section 6) |
| T7 | Clients that send authorization requests without `code_challenge`; the audit's server finding that PKCE is not enforced for confidential clients | The client's own logs of outgoing authorization requests; `audit.py` on a schedule (the MEDIUM `server` line in step 2) |
| T8 | A refresh token used from a new network, or refresh token reuse, which Hydra answers by revoking the whole grant ([[05 - Refresh Tokens and Rotation]]) | Hydra token endpoint errors; sudden re-login waves for many users of one client |
| T9 | Tokens refused by an API for the wrong `aud`; clients registered with no audience | API rejection logs by `client_id`; `audit.py` (the INFO "no audience registered" lines) |
| T13 | Login attempts rejected by the client's ID token validator (wrong `aud`, `iss` or `nonce`, or an access token presented instead of an ID token); a local account whose `iss` and `sub` pair changes | The client's own login logs; an alert on account-key changes |
| T10 | A jump in consents granted to one third-party client; tokens for it used from unexpected networks | `OAuth2ConsentAccepted` events; API access logs by `client_id` |
| T11 | Any client created, updated or deleted outside a change window | `OAuth2ClientCreated`, `OAuth2ClientUpdated`, `OAuth2ClientDeleted` span events (`persistence/sql/persister_client.go`); admin API requests from unexpected sources; diffs between the repository and `GET /admin/clients` |
| T12, T14 | New clients whose IDs match users, or without owners | The audit script, run on a schedule |
| T15 | Login error rate for one client; synthetic login failures | Client metrics |

Hydra's span events reach you only if tracing is configured (`tracing.provider`); without it, the request and error logs are what you have. [[11 - Observability for Identity]] wires both into the homelab's log stack.

## 8. Residual risks

| Risk | Why it remains | Who accepts it |
|---|---|---|
| A stolen access token is usable until it expires | Hydra v26.2.0 has no sender-constrained tokens (neither DPoP nor mutual-TLS binding), so access tokens are bearer tokens ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]) | The API owner, by choosing the access token lifetime (`ttl.access_token`, default 1 hour) |
| Mix-up defence depends on the client | Hydra sends no `iss` in the authorization response | The client owner, if the client trusts more than one AS |
| The admin API is protected only by the network | No authentication in Hydra's admin API | The platform owner; reviewed as part of [[12 - Threat Model - Privileged and Admin Users]] |
| Secret rotation causes a brief outage or needs custom client logic | One secret per client, no overlap; `client_secret_expires_at` is always forced to 0 (`client/validator.go`) | The client owner; or eliminated by moving to `private_key_jwt` |
| Users approve lookalike clients | Client name and logo are chosen by whoever registers the client; consent screens cannot fully fix human judgement | The product owner, mitigated by review of third-party registrations |
| PKCE enforcement has an implementation caveat | See the finding described in [[03 - Authorization Code Flow with PKCE]]; keep `state` checks as well as PKCE | The platform owner, until a fixed Hydra release |
| A fully compromised client server | It holds the credential and the tokens; nothing at the authorization server can tell it from the real client | The client owner; limited by short token lifetimes and fast revocation ([[12 - Incident Response for Identity]]) |

## Verifying it: auditing Hydra client registrations

Most controls in section 6 are properties of client registrations, so they can be checked mechanically. The demo registers six clients that look like a real fleet (one well-configured, the others each carrying a typical mistake), runs `audit.py` over `GET /admin/clients`, and then confirms two findings live: the admin API can rewrite a client's redirect URIs without credentials, and secret rotation has no overlap window. Hydra runs without `--dev`, with TLS on its public port, so redirect URI checks behave as in production.

The script and configuration are in `demos/08-threat-models/03-oauth-clients/`: `run.sh` (starts Hydra on ports 22200 and 22201, generates a throwaway TLS certificate), `fleet.json` (the six clients), `rejected.json` (one more that Hydra refuses), `register.py`, `audit.py` and `hydra.yml`.

```bash
cd "demos/08-threat-models/03-oauth-clients"
./run.sh        # needs ../../bin/hydra (demos/build-ory.sh) or ORY_BIN=/path/to/dir
```

Output (Ory Hydra v26.2.0, Python 3.13, curl 8.14.1, OpenSSL 3.5.6, captured 2026-11-29; two consecutive runs produced identical output, because the script prints no random values):

```text
Version:    v26.2.0
== 1. Register the fleet (POST /admin/clients, no credentials needed)
  billing-web    HTTP 201
  reports-web    HTTP 201
  legacy-portal  HTTP 201
  partner-sync   HTTP 201
  ravi           HTTP 201
  mobile         HTTP 201
  and one that registration refuses:
  cors-star      HTTP 400 The value of one of the Client Metadata fields is invalid and the server has rejected this request. Note that an Authorization Server MAY choose to substitute a valid value for any requested parameter of a Client's Metadata. Origin URL * must use https:// or http:// as HTTP scheme.
== 2. Audit (audit.py reads GET /admin/clients and hydra.yml)
  HIGH   legacy-portal  implicit grant or a response type that puts tokens in the URL (RFC 9700 2.1.2)
  HIGH   legacy-portal  plain-HTTP redirect URI 'http://portal.example.com/callback' (RFC 9700 2.6)
  HIGH   legacy-portal  relative redirect URI '/callback'
  HIGH   partner-sync   skip_consent is set: the consent app may grant scopes without asking the user
  HIGH   ravi           client_id equals a user subject: client tokens get the same sub (RFC 9700 4.15)
  MEDIUM legacy-portal  skip_consent is set: the consent app may grant scopes without asking the user
  MEDIUM mobile         private-use scheme 'myapp' is not reverse-domain (RFC 8252 7.1, 8.4)
  MEDIUM partner-sync   wildcard CORS origin 'https://*.example.net': any matching origin may call the token endpoint
  MEDIUM partner-sync   refresh token lifespan 8760h exceeds the 720h default
  MEDIUM reports-web    development redirect URI 'http://localhost:3000/callback' on a confidential production client
  MEDIUM server         PKCE enforced for public clients only; confidential clients may skip it (RFC 9700 2.1.1 RECOMMENDED)
  INFO   legacy-portal  shared-secret client authentication; private_key_jwt is RECOMMENDED (RFC 9700 2.5)
  INFO   legacy-portal  no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   legacy-portal  no owner recorded: nobody is accountable for this client
  INFO   mobile         no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   partner-sync   shared-secret client authentication; private_key_jwt is RECOMMENDED (RFC 9700 2.5)
  INFO   partner-sync   no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   ravi           shared-secret client authentication; private_key_jwt is RECOMMENDED (RFC 9700 2.5)
  INFO   ravi           no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  INFO   ravi           no owner recorded: nobody is accountable for this client
  INFO   reports-web    shared-secret client authentication; private_key_jwt is RECOMMENDED (RFC 9700 2.5)
  INFO   reports-web    no audience registered: tokens cannot be audience-restricted (RFC 9700 2.3)
  6 clients audited: 5 HIGH, 6 MEDIUM, 11 INFO
  audit.py exit code: 1
== 3. Confirm: the admin API is the client registry, and it has no authentication
  authorize to https://evil.example/cb before:  302 -> error: invalid_request: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  PATCH /admin/clients/billing-web (add redirect URI, no credentials): HTTP 200
  authorize to https://evil.example/cb after:   302 -> login UI (request accepted)
== 4. Confirm: secret rotation has no overlap window
  client_credentials with the current secret:      HTTP 200
  PATCH client_secret (rotate):                     HTTP 200
  old secret, immediately after rotation:          HTTP 401
  new secret:                                      HTTP 200
  secret fields returned by GET /admin/clients/ravi: ['client_secret_expires_at'] client_secret value: '(absent)'
```

### Reading the output

- **Step 1, registration accepts every mistake in the fleet.** Hydra stored an implicit-grant client with `token` response types, a plain-HTTP redirect URI on a public host, a relative redirect URI, a seven-character secret, a client named after a user, and a non-reverse-domain custom scheme. Registration validation is about well-formedness, not policy ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]] lists what it does reject). The one refusal is a per-client `allowed_cors_origins: ["*"]` (in `rejected.json`): Hydra does not accept a bare `*` per client, although it accepted the glob pattern `https://*.example.net` for `partner-sync`.
- **Step 2, the audit.** Five HIGH findings map onto T2 (plain-HTTP and relative redirect URIs), RFC 9700 §2.1.2 (implicit), T10 (`skip_consent` on a client whose owner is outside the organisation) and T12 (`ravi`). The MEDIUM findings are T2 hygiene (a `localhost` development URI on a production client), T7 (the server enforces PKCE only for public clients), T10 (a one-year refresh token lifetime for a third party), and mobile and CORS (cross-origin resource sharing) issues covered in the next two chapters. INFO findings are design debt rather than bugs: shared secrets instead of `private_key_jwt`, and no audiences. The exit code 1 lets a CI job fail on HIGH findings. Only `billing-web` produced no findings.
- **Step 3, T11 confirmed.** Before the change, Hydra refused `https://evil.example/cb` for `billing-web` and sent the browser to its own error page. One unauthenticated `PATCH` (a JSON Patch document adding a URI) returned 200, and the same authorization request was then accepted and sent to the login UI. After login and consent, the code would go to `evil.example`. No credential was involved at any point; only network position.
- **Step 4, T1 and T15.** The old secret stopped working the instant it was replaced: there is no grace period. A secret rotation therefore either causes failed token requests until every client instance has the new secret, or needs clients that retry with both. The admin API never returns the stored secret (Hydra stores a hash; [[15 - API Keys and Service Credentials]] covers how), and `client_secret_expires_at` is the only secret-related field it returns.

> [!tip] Run the audit in CI
> `audit.py` needs only read access to the admin API and a copy of `hydra.yml`. Running it after every deployment of client definitions catches T2, T10, T12 and T14 regressions before a user meets them. Extend the checks with your own policy, for example a list of approved redirect URI hosts per owner.

## How it looks in Ory

| Control area | Hydra v26.2.0 | Your responsibility |
|---|---|---|
| Redirect URI matching | Exact string match; loopback IPs match on any port; errors go to Hydra's error page | Register only exact HTTPS URIs; audit registrations |
| HTTP redirect URIs | Accepted at registration; refused at the authorization response outside `--dev` ("http is only allowed for hosts with suffix 'localhost'"), per `fosite.IsRedirectURISecure` | Do not rely on the late refusal; reject them at review |
| PKCE | Supported; `S256` only; not enforced by default (`oauth2.pkce.enforced`, `oauth2.pkce.enforced_for_public_clients`) | Set `oauth2.pkce.enforced: true` |
| Client authentication | `client_secret_basic`, `client_secret_post`, `private_key_jwt`, `none`; no mutual-TLS client authentication | Prefer `private_key_jwt` |
| Secret storage and rotation | Hashed at rest; one secret per client; no expiry (`client_secret_expires_at` forced to 0) | Rotation runbook, or asymmetric keys |
| Consent | Delegated to your consent app, which sees `skip`, the client record and `skip_consent`. For public clients whose redirect URI is neither HTTPS nor plain HTTP to a localhost name or loopback address, Hydra never offers `skip` (`consent/strategy_default.go`, `requestConsent`, citing RFC 8252 §8.6) | Never auto-accept for third-party clients; show the client's verified owner |
| Mix-up | No RFC 9207 `iss` parameter in the authorization response | Distinct redirect URIs per AS; check the ID token `iss` |
| Audit trail | OpenTelemetry span events for client changes, consent and token errors; error logs with redacted queries | Configure tracing; ship logs; alert on client changes |
| Admin API | No authentication; create, read, update and delete clients, consent, introspection | Network isolation ([[09 - Introspection and Revocation]]) |
| Dynamic client registration | Off by default; when on, anyone who reaches `/oauth2/register` can create a client ([[02 - Roles, Clients and Client Authentication]]) | Leave off unless there is a review process |

## In the homelab

None of the homelab's current applications is an OAuth client: a search of the lab repository for OAuth configuration finds nothing today. The likely first OAuth client is Grafana, which one capstone option connects to Hydra through Grafana's generic OAuth login ([[09 - Grafana and Airflow via OIDC]]). If that option is chosen, Grafana is a confidential web client and this model applies directly: register it with one exact HTTPS redirect URI, keep its secret in a Kubernetes Secret rather than in the Flux repository in plain text, enable `oauth2.pkce.enforced`, and run `audit.py` against the homelab's Hydra as part of the capstone test plan ([[12 - Capstone Test Plan]]).

## Security review checklist

- [ ] A search of the repository, image layers and CI logs finds no client secret; confidential clients use `private_key_jwt`, or a long random secret held in a secret store.
- [ ] A secret or key rotation drill has been run and completed without failed logins.
- [ ] `audit.py` (or an equivalent) runs against `GET /admin/clients` after every change to client definitions and reports no HIGH findings: only exact HTTPS redirect URIs, no implicit grant, no `skip_consent` on third-party clients, no client ID equal to a user subject.
- [ ] Hydra has `oauth2.pkce.enforced: true`; a token request without a verifier fails for every client.
- [ ] The callback answers with a redirect to a clean URL and `Referrer-Policy: no-referrer`; `?return_to=https://evil.example` is refused.
- [ ] A callback carrying a code from another browser's flow is rejected (`state` or PKCE).
- [ ] A client that trusts more than one AS uses one redirect URI per AS and checks the ID token `iss`.
- [ ] Every API checks `aud`; every client has an audience and only the scopes it uses.
- [ ] Stored refresh tokens are encrypted under a key the database cannot read, and logout revokes them (introspection then returns `active: false`).
- [ ] Logins come only from a validated ID token, and local accounts are keyed on `iss` plus `sub`.
- [ ] Every client has one application and a recorded owner.
- [ ] From any pod other than the login and consent app and the deployment job, Hydra's admin port cannot be reached; client changes outside a change window raise an alert.
- [ ] A synthetic login runs every few minutes and alerts on failure.

## Key takeaways

- An OAuth client's assets are its credential, the codes and tokens passing through it, its registration record and the login session it builds. Protect all four.
- Use RFC 9700's attacker classes (A1 to A5) to make sure the model covers attackers who can read the authorization response or request, not only network attackers.
- The authorization server enforces redirect URI matching and code binding; the client enforces `state`, PKCE verifier storage, `nonce`, mix-up defence, clean callbacks and correct login logic. Neither can do the other's job.
- In self-hosted Hydra, the client registry sits behind an unauthenticated admin API. Its integrity is a network property, and every redirect URI check depends on it.
- Hydra's registration accepts many unsafe configurations. Audit registrations against policy, mechanically and continuously.
- Prefer `private_key_jwt`; if you use secrets, plan rotation around Hydra's single secret with no overlap.
- The residual risks to accept explicitly: bearer tokens without sender constraint, mix-up defence left to the client, and the admin API's lack of authentication.

## Common misconceptions

- **"Our client is confidential, so a stolen code is harmless."** It is harmless only to an attacker who must redeem it herself. Code injection (T4) makes *your* client redeem it with *your* secret. That is why RFC 9700 recommends PKCE for confidential clients too.
- **"The authorization server checks redirect URIs, so we are safe."** It checks them against a registration record. Whoever can change the record (T11) decides where codes go.
- **"Rotating the client secret is a config change."** In Hydra it is an instant cut-over with no overlap. Without planning it is an outage.
- **"`skip_consent` is a Hydra feature that skips consent."** It is a flag Hydra hands to *your* consent app, which decides. A consent app that auto-accepts whenever it sees it turns a registration field into a silent grant.
- **"Users will notice a fake client on the consent screen."** The client chose its own name and logo. Consent screens help, but registration review is the real control for T10.

## Self-check questions

1. Why does a confidential client still need PKCE or `nonce`, even though an attacker cannot redeem a stolen code without the client secret?
2. Which boundary in the diagram does Hydra not enforce at all, and what does that mean for redirect URI matching?
3. A client trusts both Hydra and a partner's authorization server. Hydra does not send the `iss` authorization response parameter. What must the client do?
4. Step 4 of the demo showed the old secret failing immediately after rotation. Give two ways to rotate without failed logins.
5. A resource server authorizes requests on `sub` alone. Which vector does that enable, and what should it check instead?
6. Name three detection signals that would show a client secret has leaked and is being used.

> [!success]- Answers
> 1. Because of authorization code injection (T4): Mallory puts a stolen code into her own session at the real client, and the client redeems it with its own valid secret. PKCE (the verifier lives in the browser session that started the flow) or `nonce` (checked against the ID token) binds the code to the right browser, so the injected code fails.
> 2. B5, operators to the admin API. Hydra's admin API has no authentication, so anyone with network access can rewrite a client's redirect URIs (step 3). Exact matching then works in the attacker's favour. The boundary exists only if network policy and routing enforce it.
> 3. Defend against mix-up itself: use a distinct redirect URI per authorization server and reject a response that arrives on a URI different from the one used for that transaction; for OIDC, check the ID token's `iss` against the AS the user selected (RFC 9700 §4.4.2).
> 4. Make clients accept two secrets during a rotation window (try the new one, fall back to the old one, or the reverse depending on order of deployment), or move to `private_key_jwt` and publish both the old and new public keys in the client's JWKS during rotation, so Hydra accepts assertions signed by either.
> 5. T12, a client whose `client_id` equals a user's subject gets client-credentials tokens with the same `sub` (RFC 9700 §4.15). The resource server should check `client_id` and whether a user was involved (grant type, or Hydra's introspection response), and client IDs should come from a namespace that cannot collide with user subjects.
> 6. Token requests for the client from source addresses outside its own deployment; `invalid_client` errors after a rotation (someone still using the old secret); refresh tokens for many users being used from a new network; "authorization code has already been used" errors for that client; client-credentials tokens issued at unusual times.

## Exercises

1. Add a check to `audit.py` that compares every redirect URI's host against an allowlist per `owner` loaded from a file, and fails if a client's redirect URI host belongs to another team.
2. Re-run the demo with `oauth2.pkce.enforced: true` in `hydra.yml`. Which audit finding disappears? Then write the one-line change to `fleet.json` that would make `legacy-portal` pass every HIGH check.
3. Write the rotation runbook for `reports-web` as a numbered list, assuming Hydra's single-secret behaviour from step 4. Then rewrite it for `private_key_jwt` and compare the number of steps that can fail.
4. Draw the data flow diagram for a client that trusts two authorization servers, add the B7 boundary flows, and write the client-side check that defeats mix-up in pseudocode.
5. Using [[12 - OAuth Attacks and the Security BCP]] step 6 as a starting point, write a test for `reports-web` that fails if its callback accepts a code from another browser's flow.

## What changed in your mental model?

Before: an OAuth client is the easy part; the authorization server does the security, and the client just follows the redirects. After: the client holds assets of its own (its credential, the per-login binding, the tokens, the login decision) and enforces checks no authorization server can do for it. And the authorization server's checks rest on a registration record whose integrity is an operational property, not a protocol one. A threat model for a client therefore spans three places: the client's code, the authorization server's configuration, and whoever can change that configuration.

## Can you explain this to a teammate?

Your teammate says: "We use Hydra, it does exact redirect URI matching and the client is confidential, so OAuth is handled." In two minutes, using steps 2 and 3 of the demo, explain why that sentence leaves at least three vectors open, and which two configuration changes and one network control you would ask for first.

## Red-team this design

> `reports-web` is a confidential client using `client_secret_post`. Its secret is in `config.yaml`, committed to the private application repository so that local development works. The callback handler stores the code in the session, renders a "Signing you in..." page with the company's analytics script, and exchanges the code from JavaScript-triggered fetch to its own backend. It uses `state` but not PKCE, because "PKCE is for mobile apps". The client also offers "Log in with Partner SSO" through a second authorization server, using the same redirect URI for both. Client registrations are created by a deployment job that calls Hydra's admin API, reachable through the cluster's internal load balancer. Third-party clients are registered with `skip_consent: true` "to reduce friction".

What can go wrong?

> [!success]- Discussion
> - **Secret in the repository (T1):** every developer, every clone and every CI log can hold it. Move it to a secret store, and move to `private_key_jwt`.
> - **Analytics script on the callback page (T3):** the code is in the URL while third-party script runs; the code can leak through `Referer` or the script itself. Redeem server-side in the callback handler and redirect to a clean URL with `Referrer-Policy: no-referrer`.
> - **No PKCE (T4, T7):** `state` stops login CSRF but not code injection with a stolen code. Add PKCE and set `oauth2.pkce.enforced: true`.
> - **Same redirect URI for two authorization servers (T6):** there is no way to tell which AS a response belongs to, and Hydra sends no `iss` parameter. Use one redirect URI per AS and check it.
> - **Admin API on an internal load balancer (T11):** anything that reaches the load balancer can rewrite redirect URIs, as step 3 shows. Make it reachable only from the deployment job's namespace, by network policy.
> - **`skip_consent` for third parties (T10):** third parties receive grants without users seeing a consent screen, if the consent app honours the flag. Never set it for clients you do not own.
> - **Better design:** secret replaced by `private_key_jwt` keys in a secret store; server-side callback with immediate redirect; PKCE enforced globally; a distinct callback per AS with a transaction-bound check; admin API isolated by network policy and driven from a reviewed repository; consent always shown for third parties; `audit.py` in CI.

## Common interview and system-design question

*"You are reviewing a new OAuth integration. What do you check on the client side?"* A strong answer separates what the authorization server enforces (exact redirect URI matching, client authentication, code single use and binding, PKCE enforcement) from what only the client can do (`state` or PKCE verifier bound to the browser session, `nonce`, mix-up defence with multiple authorization servers, clean callbacks without third-party content, sign-in from validated ID tokens keyed on `iss` and `sub`, tokens encrypted at rest and revoked at logout). It then names the registration as an asset: who can change redirect URIs and scopes, how secrets are rotated, whether third parties can skip consent. Strong candidates cite RFC 9700's attacker model, recommend asymmetric client authentication, and mention that self-hosted authorization servers such as Hydra protect their admin API only by network placement.

## What to build next

Run `audit.py` against the Hydra from [[Lab 08 - Hydra Authorization Code with PKCE]] after you finish the lab, fix every HIGH finding, and keep the script as a CI step for the capstone. Then read how the model changes when the client cannot keep a secret at all.

**Next:** [[04 - Threat Model - Public Single-Page Apps]]
