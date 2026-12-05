#iam-ory #threat-models #hydra

# Threat model: mobile apps

> [!abstract] What you will learn
> - What changes when the OAuth client is a native app on a phone: no secret, a redirect delivered by the operating system, a shared system browser, and tokens stored on a device the user (or a thief) controls.
> - The three redirect URI options of RFC 8252 (OAuth 2.0 for Native Apps) and what each one actually proves about the app that receives the code.
> - The trust boundaries on a phone, including the one between your app and every other app installed next to it.
> - Fourteen attack vectors, from code interception by a lookalike app and client impersonation to embedded web views and refresh tokens copied from backups, with impact, controls, detection signals and residual risks.
> - What Ory Hydra v26.2.0 does for a native client: exact redirect matching for private-use schemes, PKCE (Proof Key for Code Exchange) enforcement, and refusing to skip consent for private-use scheme redirects.
> - A captured run that simulates Asha's phone against a real Hydra: interception without and with PKCE, consent behaviour per redirect type, an impersonating app, and a stolen refresh token.

## Scope and the system being modelled

This model covers a **native mobile app** acting as an OAuth client: an Android or iOS app that sends Asha to the authorization server in the system browser (or an in-app browser tab), receives the authorization response through a redirect URI the operating system routes to the app, exchanges the code itself, and stores tokens on the device. Like a single-page app, it is a **public client**: RFC 8252 §8.5 says "Secrets that are statically included as part of an app distributed to multiple users should not be treated as confidential secrets, as one user may inspect their copy and learn the shared secret."

It builds on [[03 - Threat Model - OAuth Clients]] and describes only the differences. The mechanics are in [[07 - OAuth for Native Apps and CLIs]]; desktop apps and command-line tools that use loopback redirects are covered in [[15 - Threat Model - CLI Tools and CI Pipelines]]; where tokens are stored on the device is the subject of [[14 - Threat Model - Token Storage in Browsers and Mobile]].

**The system.** The Invoices app for Android and iOS is registered in Ory Hydra (`auth.example.com`) as client `mobile`, with `token_endpoint_auth_method: none`, the `authorization_code` and `refresh_token` grants, and two redirect URIs: a private-use scheme `com.example.app:/oauth2redirect` (older app versions) and a claimed HTTPS URI `https://app.example.com/oauth2redirect` (Android App Links and iOS Universal Links, for current versions). It requests `openid offline_access invoices:read`, keeps a refresh token on the device so Asha stays signed in, and calls `api.example.com`. Asha's phone also has other apps installed, one of them Mallory's.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Authorization codes while the operating system routes them to an app | A code for a public client is redeemable with nothing but `client_id` unless PKCE binds it to the app instance that asked. |
| A2 | Refresh tokens on the device | Long-lived (Hydra's default `ttl.refresh_token` is 720 hours), redeemable from anywhere with only `client_id=mobile`. |
| A3 | Access tokens on the device and in memory | Bearer credentials for Asha's data until they expire. |
| A4 | Asha's session in the system browser at `auth.example.com` | Shared by every app that opens the system browser, which is what gives single sign-on, and what an impersonating app borrows. |
| A5 | The redirect URI and the operating system's routing of it | The only thing that decides *which app* receives the code. |
| A6 | Asha's credentials as she types them | Safe in the system browser; exposed to the app in an embedded web view. |
| A7 | Asha's remembered consent for `mobile` | Lets later requests complete without asking her, if the authorization server allows it. |
| A8 | The app binary and its update channel | Whoever controls them controls the client. |

## 2. Actors

**Legitimate actors.** Asha and her phone; the operating system (Android or iOS), which routes URIs to apps and provides protected key storage; the system browser; the app store; Hydra; the API; the app's developers and build pipeline.

**Threat actors.**

| Actor | Position and capability |
|---|---|
| A malicious app on Asha's phone | Installed from a store or sideloaded. Can register the same private-use URI scheme as the real app, start authorization requests in the system browser with `client_id=mobile`, and run in the background. Cannot read other apps' private storage on a non-rooted device. |
| Mallory with Asha's phone or its backup | A lost or stolen phone, a rooted device, a computer backup or a cloud backup that includes app data. Reads whatever the app stored outside protected key storage. |
| A malicious or compromised app developer or SDK (software development kit, a library bundled into the app) | A third-party analytics or advertising SDK inside the app, or a compromised build. Runs with the app's own privileges. |
| Mallory on the network | Public Wi-Fi. TLS intact unless the app disables certificate validation. |
| An app that hosts its own browser | Any app (including a well-meaning partner app) that shows the login page in an embedded web view it controls. RFC 8252 §8.12: "the host application can record every keystroke entered in the login form". |
| Mallory as a web attacker | Sends links that open the app or the system browser with crafted parameters. |

## 3. Trust boundaries

```mermaid
flowchart LR
    subgraph PH["Zone: Asha's phone"]
        subgraph APP["App sandbox: com.example.app"]
            CODE["App code and SDKs"]
            KS[("Keychain or Keystore-protected storage")]
            PREF[("Plain files and preferences")]
        end
        subgraph MAL["App sandbox: Mallory's app"]
            MCODE["Lookalike app"]
        end
        OS["Operating system URI routing"]
        SB["System browser with Hydra cookie"]
    end
    subgraph AS["Zone: identity"]
        HP["Hydra public API"]
    end
    API["api.example.com"]
    BK[("Backups: computer or cloud")]
    CODE -->|"F1 open authorization request"| SB
    MCODE -->|"F2 open authorization request with client_id=mobile"| SB
    SB <-->|"F3 login, consent, 303 with code"| HP
    SB -->|"F4 redirect URI"| OS
    OS -->|"F5 deliver code: which app?"| CODE
    OS -.->|"F5' private-use scheme: maybe this app"| MCODE
    CODE -->|"F6 token request: code, verifier, client_id"| HP
    CODE <-->|"F7 tokens at rest"| KS
    CODE <-->|"F7' tokens at rest, wrongly"| PREF
    PREF -.->|"F8 included in backups"| BK
    CODE -->|"F9 API call with access token"| API
```

| Boundary | Between | Flows | What must be verified, and by whom |
|---|---|---|---|
| B1 | One app sandbox and another | F2, F5' | The operating system isolates app storage. It does **not** guarantee that a private-use scheme belongs to one app: RFC 8252 §8.1, "multiple apps can typically register the same scheme" |
| B2 | System browser and app | F1, F4, F5 | The app checks `state` and the redirect URI it used; the OS decides delivery. For claimed HTTPS URIs, the OS verifies the domain association before routing |
| B3 | Phone and Hydra | F3, F6 | Hydra checks `client_id`, exact redirect URI, PKCE, consent. It cannot see which app opened the browser |
| B4 | App and its storage, and the device and its backups | F7, F7', F8 | Protected key storage keeps secrets out of backups and other apps; plain files do not |
| B5 | Anywhere and Hydra's token endpoint | F6 from elsewhere | Only `client_id` and the refresh token, or the code and PKCE verifier |
| B6 | App and the SDKs and web views inside it | — | Nothing: code inside the app sandbox has the app's full authority |

The boundary that matters most is B1 *as it applies to redirects*. App sandboxes keep Mallory's app out of the Invoices app's files, but a private-use URI scheme is a name any app can claim. A claimed HTTPS redirect closes that gap, because the operating system routes it only to an app the domain owner has listed: Android fetches "the Digital Asset Links file at https://hostname/.well-known/assetlinks.json" ([Verify Android App Links](https://developer.android.com/training/app-links/verify-android-applinks), read 2026-11-29), and Apple requires the `apple-app-site-association` file in "your site’s .well-known directory", hosted "using https:// with a valid certificate and with no redirects" ([Supporting associated domains](https://developer.apple.com/documentation/xcode/supporting-associated-domains), read 2026-11-29).

## 4. Attack vectors

| ID | Boundary, STRIDE (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege) | Attack vector |
|---|---|---|
| T1 | B1, B5; I, S | **Code interception through a shared private-use scheme** (RFC 7636 §1, RFC 8252 §8.1). Mallory's app registers `com.example.app`. When Hydra redirects to `com.example.app:/oauth2redirect?code=…`, the OS may deliver it to her app, which redeems it. Captured in step 3: without PKCE, the code alone gave her Asha's tokens. |
| T2 | B3; S | **No PKCE enforcement.** The authorization server accepts requests without a code challenge from a public client, so one forgetful app version reopens T1 for everyone. Hydra's default (step 3) until `oauth2.pkce.enforced_for_public_clients` is set (step 5). |
| T3 | B1, B3; S | **Client impersonation.** Mallory's app starts its *own* flow with `client_id=mobile`, the shared scheme and its own PKCE pair, in the system browser where Asha is already signed in. PKCE proves the code returns to the instance that started the flow; it does not prove that instance is the real app (RFC 8252 §8.6). Captured in step 7. |
| T4 | B3; S | **Silent issuance to an impersonator.** If the authorization server skipped consent because Asha approved `mobile` before, T3 would complete with no screen at all. Hydra refuses to skip for private-use scheme redirects (step 6). |
| T5 | B2; S, I | **Embedded web view or fake browser.** The app (or a partner app) shows the login page in a web view it controls, reads keystrokes and cookies, and trains users to type passwords without an address bar (RFC 8252 §8.12). A malicious app can also draw a fake "browser" (§8.7). |
| T6 | B4; I | **Tokens in plain storage.** Refresh tokens in shared preferences, plain files or an unencrypted database leak through backups, rooted devices, forensic tools or a lost phone. |
| T7 | B5; S | **Stolen refresh token used from anywhere.** A public client's refresh token works from Mallory's laptop with only `client_id` (step 8). Hydra has no sender-constrained tokens. |
| T8 | B2; S, T | **Cross-app request forgery.** Another app or a web page opens the redirect URI with a code for Mallory's account, logging Asha's app in as Mallory (RFC 8252 §8.9). |
| T9 | B2, B3; S | **Mix-up with several authorization servers.** The app supports "sign in with" two providers through one redirect URI and sends a code to the wrong token endpoint (RFC 8252 §8.10). |
| T10 | B6; I, E | **Malicious or compromised SDK.** An analytics or ads SDK in the app reads tokens from memory or storage, or logs URLs containing codes. |
| T11 | B3; I | **Network interception through broken TLS validation.** A debug setting that accepts any certificate ships to production, and a Wi-Fi attacker reads tokens. |
| T12 | B3; E | **Over-broad, long-lived grants.** The app requests every scope and keeps refresh tokens for months, so one stolen token is broad and durable. |
| T13 | B1; S | **Lookalike app in the store.** A counterfeit "Invoices" app uses the same scheme and the real app's name, which also appears on the consent screen, because consent screens show the client's registered `client_name`. |
| T14 | B4; D, R | **Lost device without remote revocation.** Asha loses her phone and nobody can end that device's grant without also ending her other sessions; or nobody can tell which device a token belongs to. |

## 5. Impact

| Vector | Impact |
|---|---|
| T1 + T2 | Asha's tokens, including a refresh token, in Mallory's app, for every user who has the lookalike app installed. |
| T3 | The same, if Asha approves the consent screen she sees. With T4 it would need no approval at all. |
| T5 | Asha's password, second factor and session cookie at `auth.example.com`: much more than one app's grant. |
| T6, T7 | Long-term API access as Asha from anywhere, until the refresh token is revoked, rotated by the real app (reuse detection), or expires. |
| T8 | Asha's data saved into Mallory's account. |
| T9 | Codes delivered to the wrong provider's token endpoint. |
| T10 | Everything the app holds, for every user, silently. |
| T11 | Tokens and data in transit. |
| T12 | One leak exposes all of Asha's invoice data for a long time. |
| T13 | Users install and authorize the counterfeit app. |
| T14 | A lost phone stays signed in. |

## 6. Controls

| Vector | Control | Enforced at | Testable statement |
|---|---|---|---|
| T1, T3, T13 | **Claimed HTTPS redirect URIs** (Android App Links, iOS Universal Links). RFC 8252 §7.2: "native apps SHOULD use them over the other options where possible", because "the identity of the destination app is guaranteed to the authorization server by the operating system". Remove private-use scheme redirect URIs from the registration once old app versions are retired. | OS (B1, B2), registration | The client's registration has no private-use scheme redirect URI; `assetlinks.json` and `apple-app-site-association` list only your signing identities. |
| T1 | If a private-use scheme is unavoidable: a reverse-domain scheme you control (`com.example.app`, never `myapp`, RFC 8252 §7.1), which also helps when petitioning a store to remove a counterfeit app (§8.4). Hydra accepted `myapp:/callback` (step 1), so enforce this at registration review. | Registration review | `audit.py` from [[03 - Threat Model - OAuth Clients]] reports no non-reverse-domain scheme. |
| T1, T2 | PKCE `S256` in every app version, and `oauth2.pkce.enforced_for_public_clients: true` (or `enforced: true`) in Hydra, so a request without a challenge is refused (RFC 8252 §8.1: authorization servers "SHOULD reject authorization requests from native apps that don't use PKCE"). | App; Hydra (B3) | Step 5: a request without `code_challenge` fails. |
| T3, T4 | Never skip consent for public clients whose redirect cannot prove the app's identity (RFC 8252 §8.6). Hydra already offers `skip` only for HTTPS redirect URIs and plain-HTTP redirects to a `localhost` name or loopback address; your consent app must also not auto-accept based on its own memory of past approvals. | Hydra, consent app (B3) | Step 6: a remembered consent still shows the screen for the private-use scheme, and `prompt=none` returns `consent_required`. |
| T5 | The system browser or an in-app browser tab, never an embedded web view. RFC 8252 §8.12: "native apps MUST NOT use embedded user-agents to perform authorization requests". RFC 8252 Appendix B names SFSafariViewController and SFAuthenticationSession on iOS and Custom Tabs on Android; on current iOS the authentication-session API is ASWebAuthenticationSession. Login methods that only work in a real browser (passkeys bound to `auth.example.com`) are an authentication factor "only available to true external user-agents" (§8.7). | App; login UI | Code review finds no web view loading `auth.example.com`; passkey login works only in the browser. |
| T6, T14 | Refresh tokens only in protected key storage (iOS Keychain, Android Keystore-backed encryption), excluded from backups; access tokens in memory. | App (B4) | A device backup contains no usable token ([[14 - Threat Model - Token Storage in Browsers and Mobile]]). |
| T7, T6 | Refresh token rotation with reuse detection (Hydra's default; step 8 shows a stolen token stopping the thief once the real app refreshes); short per-client refresh token lifespan through `PUT /admin/clients/mobile/lifespans`; RFC 9700 §2.2.2: refresh tokens for public clients "MUST be sender-constrained or use refresh token rotation". | Hydra (B3, B5) | After a reused refresh token, all tokens of that grant introspect as inactive (step 8). |
| T8 | A high-entropy `state` per request, checked against the pending request, plus PKCE (RFC 8252 §8.9). | App (B2) | The app rejects a redirect whose `state` it did not issue. |
| T9 | One redirect URI per authorization server, and reject a response arriving on a different one (RFC 8252 §8.10). | App | A response on provider B's redirect URI for a request sent to provider A is rejected. |
| T10 | A minimal, reviewed SDK list; no SDK given access to tokens; no logging of URLs with codes or tokens. | Build pipeline | Static analysis of the release build finds no token or code in logs. |
| T11 | Default TLS validation, no debug trust settings in release builds; optionally certificate or public key pinning for `auth.example.com` and `api.example.com`, with a rotation plan. | App | A release build refuses a proxy's certificate. |
| T12 | Minimal scopes and an audience per API; refresh tokens only with `offline_access` when the user chose "stay signed in". | App, Hydra | Tokens for the invoices API are refused elsewhere. |
| T14 | One grant per device, revocable on its own: a "signed-in devices" page backed by Hydra's consent sessions (`GET`/`DELETE /admin/oauth2/auth/sessions/consent`), plus revocation of all of Asha's grants after a password reset. | Your account UI, admin API | Revoking one device leaves the others working. |

> [!danger] Production-critical: PKCE does not identify the app
> Step 7 is easy to misread. PKCE worked perfectly: the code went back to the instance that made the request, and only that instance could redeem it. The problem is that the instance was Mallory's app. Against impersonation, only a redirect the operating system can attribute to your app (claimed HTTPS) or a consent screen the user reads carefully helps. That is why Hydra never skips consent for private-use scheme redirects, and why your consent app must not override that.

## 7. Detection signals

| Vector | Signal | Source |
|---|---|---|
| T1, T2 | Token requests for `mobile` without a `code_verifier` (before enforcement), or authorization requests rejected for a missing `code_challenge` (after) | Hydra error logs; `OAuth2TokenExchangeError` span events |
| T1, T3, T13 | A second grant for the same subject and client, created minutes after the first, from a different device or network | Hydra consent sessions for the subject; API logs by `client_id`, `sub` and source network |
| T6, T7 | "The refresh token was already used" (step 8): the strongest signal that a token was copied | Hydra token endpoint errors |
| T7 | Refresh requests for `mobile` from desktop user agents, data-centre networks, or countries where Asha has never been | Hydra request log (`http_request.remote` and headers) or the gateway's access log |
| T5 | Logins at `auth.example.com` with an embedded web view user agent, if your platform's web view marks itself (verify per platform) | Login UI logs |
| T13 | Store listings that reuse your name or scheme | App store monitoring |
| T4 | `prompt=none` requests for `mobile` answered with `consent_required` (Hydra refusing to skip, step 6); any consent the consent app accepts for `mobile` without showing a screen | Hydra error log for `/oauth2/auth`; your consent app's log of skip decisions |
| T8, T9 | Redirects the app rejects because it never issued their `state`, or because they arrived on another provider's redirect URI | The app's own telemetry (add a counter to each check in section 6) |
| T10 | Outbound connections from a release build to hosts not on the reviewed SDK list; codes or tokens found in app logs or crash reports | Pre-release network analysis; a scan of crash and log uploads for the `ory_at_` and `ory_rt_` prefixes of Hydra's opaque tokens (visible in [[04 - Threat Model - Public Single-Page Apps]] step 2) |
| T11 | A release build that accepts a proxy's certificate, or debug trust settings found in its configuration | A pre-release test of every build (the testable statement in section 6); static analysis |
| T12 | Grants for `mobile` with scopes the app does not use, or older than your policy allows; API refusals for the wrong `aud` | Periodic report from consent sessions (`handled_at`, granted scopes); API rejection logs |
| T14 | Many active grants for one user and client, older than any device they still use | Periodic report from consent sessions |

## 8. Residual risks

| Risk | Why it remains | Who accepts it |
|---|---|---|
| A user approves an impersonating app's consent screen | Private-use schemes cannot identify the app; the consent screen shows the registered name, which the impersonator reuses (step 7) | The product owner, until private-use schemes are retired |
| Stolen refresh and access tokens are bearer tokens | Hydra v26.2.0 has no DPoP (Demonstrating Proof of Possession) or mutual-TLS binding ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]) | The API owner, through lifetimes |
| Refresh tokens extend their lifetime on each rotation | Hydra behaviour shown in [[04 - Threat Model - Public Single-Page Apps]] step 6 | The platform owner; bounded by revocation and per-client lifespans |
| A rooted or jailbroken device defeats storage protections | The device owner, or malware with root, controls the sandbox | Accepted; reduced by short lifetimes and reuse detection |
| Claimed HTTPS association can be changed by the user or delayed | Android lets users associate an app with domains it cannot verify through "Open by default" settings, and only one app can hold a domain at a time ([Verify Android App Links](https://developer.android.com/training/app-links/verify-android-applinks)); association updates can take time to propagate | Accepted; the domain owner controls verification for apps that claim it |
| SDKs run with the app's privileges | No boundary inside the sandbox | The app owner, through SDK review |
| PKCE enforcement has an implementation caveat | See the finding described in [[03 - Authorization Code Flow with PKCE]]; keep `state` checks too | The platform owner, until a fixed Hydra release |

> [!question] Verify against current documentation
> Platform behaviour changes with each Android and iOS release: how App Links and Universal Links are verified and cached, which in-app browser APIs exist, what backups include, and what web views report as their user agent. Check the platform documentation for the versions your app supports.

## Verifying it: a simulated phone against a real Hydra

A real phone is not needed to see the protocol side of these attacks, because Hydra cannot see the phone anyway: it sees HTTP requests from a browser and a token endpoint caller. `mobile.py` simulates the phone in Python. Asha's system browser is a cookie jar shared by every app (as RFC 8252 §4 intends, which is what gives single sign-on), an app is a function that builds authorization requests and redeems codes, and "the operating system delivers `com.example.app:/…` to an app" is Python handing the redirect URL to that function. Hydra, its TLS, and the login and consent UI are real: Hydra runs without `--dev` on ports 22260 and 22261, and the UI is the toy UI from the SPA demo (`../04-public-spa/kit`, port 22262), which auto-accepts consent **only** when Hydra says `skip=true` and otherwise shows the consent screen. The run has two phases: Hydra's default configuration (steps 1 to 3), then a restart with `pkce-enforced.yml` (steps 4 to 8).

What is not simulated, and cannot be from a desktop: how Android and iOS choose between two apps that register the same scheme, and how they verify claimed HTTPS associations. The demo assumes the worst case for the private-use scheme (Mallory's app receives the redirect) and takes RFC 8252 §7.2 and the platform documentation at their word for claimed HTTPS.

```bash
cd "demos/08-threat-models/05-mobile-apps"
./run.sh        # needs ../../bin/hydra (demos/build-ory.sh) or ORY_BIN=/path/to/dir, and Go for the UI
```

Output (Ory Hydra v26.2.0, Go 1.27.4, Python 3.13, OpenSSL 3.5.6, captured 2026-11-29; a second run produced identical output except for the random `state` values; lines starting with `[ui]` are what the login and consent UI logged during the step above them):

```text
Version:    v26.2.0
== 1. Registration (default configuration)
  client "mobile" registered: HTTP 201
  a second client with redirect URI myapp:/callback (no dot in the scheme): HTTP 201
== 2. Redirect URI matching for a private-use scheme (registered: com.example.app:/oauth2redirect)
  com.example.app:/oauth2redirect      302 -> login UI (accepted)
  com.example.app:/oauth2redirect/extra 302 -> refused: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  com.example.app://oauth2redirect     302 -> refused: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  COM.EXAMPLE.APP:/oauth2redirect      302 -> refused: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  com.example.evil:/oauth2redirect     302 -> refused: The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
== 3. Code interception: Mallory's app registered com.example.app too (default Hydra: PKCE not enforced)
      [ui] login accepted for asha (client mobile), remember=true
      [ui] consent screen shown to asha for client mobile (skip=false), redirect_uri com.example.app:/oauth2redirect
      [ui] consent granted by the user: asha -> client mobile, scopes [openid offline_access invoices:read], redirect_uri com.example.app:/oauth2redirect
  Asha's app forgot PKCE; after login and consent the browser opens: com.example.app:/oauth2redirect?code=...&scope=openid+offline_access+invoices%3Aread&state=v60cU83YXjj6XHxe2xFDUg
  the OS hands it to Mallory's app, which redeems it with client_id only: {"active": true, "sub": "asha", "client_id": "mobile"}
      [ui] login skipped: existing Hydra session for asha (client mobile)
      [ui] consent screen shown to asha for client mobile (skip=false), redirect_uri com.example.app:/oauth2redirect
      [ui] consent granted by the user: asha -> client mobile, scopes [openid offline_access invoices:read], redirect_uri com.example.app:/oauth2redirect
  Asha's app with PKCE: app
  Mallory's app redeems the intercepted code without the verifier: invalid_grant: The PKCE code verifier must be at least 43 characters.
== 4. Restart Hydra with pkce-enforced.yml
  client "mobile" registered: HTTP 201
== 5. With oauth2.pkce.enforced_for_public_clients: true
      [ui] login accepted for asha (client mobile), remember=true
      [ui] consent screen shown to asha for client mobile (skip=false), redirect_uri com.example.app:/oauth2redirect
      [ui] consent granted by the user: asha -> client mobile, scopes [openid offline_access invoices:read], redirect_uri com.example.app:/oauth2redirect
  request without code_challenge: error: This client must include a code_challenge when performing the authorize code flow, but it is missing.
      [ui] login skipped: existing Hydra session for asha (client mobile)
      [ui] consent screen shown to asha for client mobile (skip=false), redirect_uri com.example.app:/oauth2redirect
      [ui] consent granted by the user: asha -> client mobile, scopes [openid offline_access invoices:read], redirect_uri com.example.app:/oauth2redirect
  Asha's app with PKCE: app, tokens: {"active": true, "sub": "asha", "client_id": "mobile"}, refresh token: True
== 6. Consent is remembered, but is it skipped? (the UI auto-accepts only when Hydra says skip=true)
      [ui] login skipped: existing Hydra session for asha (client mobile)
      [ui] consent screen shown to asha for client mobile (skip=false), redirect_uri com.example.app:/oauth2redirect
  again via com.example.app:/oauth2redirect:            consent-screen
      [ui] login skipped: existing Hydra session for asha (client mobile)
  again via com.example.app:/oauth2redirect, prompt=none: error: consent_required
      [ui] login skipped: existing Hydra session for asha (client mobile)
      [ui] consent skipped (Hydra says skip=true): asha -> client mobile, scopes [openid offline_access invoices:read], redirect_uri https://app.example.com/oauth2redirect
  again via https://app.example.com/oauth2redirect:   app: https://app.example.com/oauth2redirect?code=...&scope=openid+offline_access+invoices%3Aread&state=zlYvnKpEyL1JZ31ngcL4tA
== 7. Mallory's app impersonates the client: same client_id, same scheme, its own PKCE pair
      [ui] login skipped: existing Hydra session for asha (client mobile)
      [ui] consent screen shown to asha for client mobile (skip=false), redirect_uri com.example.app:/oauth2redirect
  Mallory's app opens the system browser: consent-screen (Asha sees the real app's name)
      [ui] login skipped: existing Hydra session for asha (client mobile)
      [ui] consent screen shown to asha for client mobile (skip=false), redirect_uri com.example.app:/oauth2redirect
      [ui] consent granted by the user: asha -> client mobile, scopes [openid offline_access invoices:read], redirect_uri com.example.app:/oauth2redirect
  if Asha taps Allow, Mallory's verifier works: {"active": true, "sub": "asha", "client_id": "mobile"}
== 8. A refresh token copied off the phone (backup, rooted device)
  Mallory refreshes from her laptop with client_id only: {"active": true, "sub": "asha", "client_id": "mobile"}
  Asha's app refreshes with the same token later: invalid_grant: The refresh token was already used.
  Mallory's access token now: {"active": false, "sub": null, "client_id": null}
```

### Reading the output

- **Step 1.** Hydra registered the client with both redirect URIs, and also accepted `myapp:/callback`, a scheme with no dot. RFC 8252 §8.4 says such schemes "SHOULD be rejected"; Hydra leaves that to your registration review.
- **Step 2.** For a private-use scheme, Hydra compares the redirect URI as an exact string: an extra path segment, a double slash, an upper-case scheme and a different scheme were all refused, and the refusal went to Hydra's error page rather than to the requested URI. The loopback port exception (RFC 8252 §7.3) does not apply here.
- **Step 3, T1 and T2.** With Hydra's defaults, Asha's app made a request without PKCE; she signed in and approved the consent screen (the `[ui]` lines), and the browser opened `com.example.app:/oauth2redirect?code=…`. Given to Mallory's app, the code was redeemed with only `client_id=mobile`, and introspection shows a token for `asha`. With PKCE, the intercepted code was useless to Mallory without the verifier ("The PKCE code verifier must be at least 43 characters", Hydra's answer to a missing verifier). The demo makes exactly one attempt per intercepted code.
- **Step 5, T2 closed.** With `enforced_for_public_clients: true`, a request without a challenge was refused. Note the `[ui]` lines: Asha still went through login and consent before Hydra refused to issue the code, so the error reaches the app only at the end of the flow. The app with PKCE then received tokens, including a refresh token.
- **Step 6, T4 closed by Hydra.** Asha had approved `mobile` with `remember: true` twice. Even so, a new request through the private-use scheme got a consent screen (`skip=false`), and `prompt=none` got `consent_required`, so no silent issuance is possible through that redirect. The same client through its claimed HTTPS redirect got `skip=true` and the code was issued without a screen. This is `consent/strategy_default.go`, `requestConsent`, which quotes RFC 8252 §8.6 and accepts HTTPS redirects (or plain HTTP to a `localhost` name or loopback address) as identity proof.
- **Step 7, T3.** Mallory's app, using the real client ID, the shared scheme and its own PKCE pair, reached a consent screen showing the real app's registered name. When Asha tapped Allow, Mallory's own verifier redeemed the code: PKCE did its job and protected the wrong party. On a claimed HTTPS redirect, the operating system would have delivered the redirect to the real app instead.
- **Step 8, T7.** A refresh token copied from Asha's phone worked from Mallory's laptop with only `client_id`. When Asha's app later refreshed with the same token, Hydra detected the reuse, refused it, and revoked the grant, so Mallory's new access token became inactive. Reuse detection limits a one-time copy; it does not help if the real app is not used again, or if Mallory keeps copying the newest token from a compromised device.

## How it looks in Ory

| RFC 8252 or RFC 9700 expectation for native apps | Hydra v26.2.0 | Evidence |
|---|---|---|
| Support private-use scheme, claimed HTTPS and loopback redirects (RFC 8252 §7) | All three can be registered | Step 1; [[07 - OAuth for Native Apps and CLIs]] |
| Exact match, except the port for loopback redirects (§8.4) | Yes; any port for loopback IP literals, not for `localhost` | Step 2; [[12 - OAuth Attacks and the Security BCP]] step 2 |
| Reject private-use schemes without a period (§8.4, SHOULD) | Not enforced | Step 1 |
| Public clients registered as such (§8.4) | `token_endpoint_auth_method: none` | Step 1 |
| PKCE required for public native clients (§6, §8.1) | Supported; enforcement is opt-in (`oauth2.pkce.enforced_for_public_clients`) | Steps 3 and 5 |
| Do not auto-process requests for clients whose identity is not proven (§8.6) | Built in: no `skip` for public clients unless the redirect is HTTPS or plain HTTP to a `localhost` name or loopback address; `prompt=none` returns `consent_required` | Step 6; `consent/strategy_default.go` |
| Refresh tokens for public clients rotated or sender-constrained (RFC 9700 §2.2.2) | Rotation with reuse detection; no sender constraint | Step 8 |
| Blocking embedded user agents (§8.12, MAY) | Not done by Hydra; your login UI can add checks | — |

## Security review checklist

- [ ] The client's redirect URIs are claimed HTTPS URIs; any remaining private-use scheme is reverse-domain and has a retirement date; `assetlinks.json` and `apple-app-site-association` list only your signing identities.
- [ ] Hydra has `oauth2.pkce.enforced_for_public_clients: true` (or `enforced: true`); a request from `mobile` without `code_challenge` fails.
- [ ] A remembered consent still shows the consent screen for a private-use scheme redirect, and `prompt=none` returns `consent_required`; the consent app never auto-accepts on its own memory.
- [ ] Code review finds no embedded web view loading `auth.example.com`; login opens the system browser or an in-app browser tab.
- [ ] Refresh tokens live only in Keychain or Keystore-backed storage excluded from backups; a device backup contains no usable token.
- [ ] Refresh token rotation is on, the per-client refresh token lifespan is short, and a reuse event raises an alert.
- [ ] The app checks `state` on every redirect and uses one redirect URI per authorization server.
- [ ] A release build refuses a proxy's certificate, and the SDK list is reviewed; no code or token appears in logs or crash reports.
- [ ] Scopes are minimal and each API has an audience.
- [ ] Asha can see and revoke each device's grant on its own, and a password reset revokes all of her grants.

## Key takeaways

- A mobile app is a public client: anything in the binary is public, and the redirect URI routed by the operating system is the only thing that decides which app gets the code.
- Private-use URI schemes can be claimed by any app. PKCE stops an intercepted code from being redeemed, but it does not stop an impersonating app from running its own flow.
- Claimed HTTPS redirects (App Links, Universal Links) are the only redirect type where the operating system vouches for the receiving app. Prefer them, and retire private-use schemes.
- Hydra enforces exact matching, can enforce PKCE for public clients, and already refuses to skip consent for private-use scheme redirects. Turn on PKCE enforcement and keep your consent app from undoing the consent rule.
- Use the system browser or an in-app browser tab, never an embedded web view.
- Store refresh tokens in protected key storage, excluded from backups. A copied refresh token works from anywhere until rotation, revocation or expiry stops it.

## Common misconceptions

- **"We use PKCE, so another app cannot get our users' tokens."** PKCE stops a different app from redeeming *your* code. An app that starts its own flow with its own verifier is not stopped by PKCE at all (step 7).
- **"A client secret in the app proves it is our app."** Anyone can extract it. RFC 8252 §8.5: a server that requires one "MUST treat the client as a public client".
- **"An embedded web view is fine for our own app."** RFC 8252 §8.12 forbids it even for first-party apps: it gives the app the user's full credentials and trains users to type passwords without an address bar.
- **"Our custom scheme is unique because nobody else would use it."** Any app can declare any scheme. Reverse-domain names help in disputes; only claimed HTTPS gives verification.
- **"The consent screen protects users from fake apps."** It shows the registered client's name, which an impersonator reuses. It helps only if users read carefully, and they usually do not.

## Self-check questions

1. In step 3, what made the intercepted code redeemable by Mallory's app, and what changed when Asha's app used PKCE?
2. Why does Hydra show a consent screen in step 6 for the private-use scheme but not for the claimed HTTPS redirect, even though Asha had approved the same client?
3. In step 7, PKCE worked correctly, yet Mallory got tokens. Explain why, and name the control that would have stopped it.
4. What does RFC 8252 say about embedded web views, and why does it apply even to the authorization server's own app?
5. A refresh token was copied from a backup. What limits how long Mallory can use it in Hydra v26.2.0, and what does not?
6. Which RFC 8252 recommendation does Hydra not enforce at registration, as step 1 shows?

> [!success]- Answers
> 1. The client is public and the request had no code challenge, so Hydra required nothing at the token endpoint beyond the code and `client_id`. With PKCE, redeeming the code also needs the verifier, which only the app instance that made the request holds, so Mallory's attempt failed.
> 2. Hydra treats an HTTPS redirect URI (or a plain-HTTP one to a `localhost` name or loopback address) as proof of the public client's identity, following RFC 8252 §8.6, so it lets the consent app skip the screen when consent was remembered. A private-use scheme can be claimed by any app, so Hydra never offers `skip` for it and `prompt=none` fails with `consent_required`.
> 3. Mallory's app started its own flow with the real `client_id`, the shared scheme and its own verifier. PKCE guarantees that the code returns to the instance that started the flow, and that instance was Mallory's. A claimed HTTPS redirect URI would have been routed by the operating system only to the real app, so Mallory's app could not receive the code.
> 4. "Native apps MUST NOT use embedded user-agents to perform authorization requests" (§8.12). An app hosting a web view can read keystrokes and cookies, so it gets the user's credentials rather than just a grant, and users cannot verify the page. For a first-party app, it still violates least privilege and trains users to enter credentials without an address bar.
> 5. Rotation with reuse detection: as soon as the real app refreshes with the same token, Hydra revokes the grant (step 8). Also the refresh token lifetime and any revocation of consent sessions. What does not limit it: CORS, PKCE, or any proof of possession, because Hydra has no sender-constrained tokens, and the lifetime slides forward on each refresh Mallory makes.
> 6. Rejecting private-use URI schemes without a period, such as `myapp` (§8.4, SHOULD).

## Exercises

1. Remove `com.example.app:/oauth2redirect` from `client.json`, keeping only the claimed HTTPS redirect, and adapt `mobile.py` so Mallory's app uses the HTTPS redirect. Which steps change, and what does the simulation now assume about the operating system?
2. Extend `audit.py` from [[03 - Threat Model - OAuth Clients]] to flag any public client that still has a private-use scheme redirect URI next to a claimed HTTPS one, as a reminder to retire it.
3. Add a step to `mobile.py` that lists Asha's consent sessions (`GET /admin/oauth2/auth/sessions/consent?subject=asha`) after step 7. Can you tell Asha's grant from Mallory's? What would you add to make a "signed-in devices" page possible?
4. Write the `assetlinks.json` and `apple-app-site-association` files for `app.example.com` for one Android package and one iOS app, using the platform documentation linked above, and list who in your organisation can change them.
5. Run [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] and compare the loopback redirect's risks on a desktop with the private-use scheme's risks on a phone.

## What changed in your mental model?

Before: a mobile app is like a web client with a different redirect URI, and PKCE makes it safe. After: on a phone, the redirect URI is a routing request to the operating system, and the security of the whole flow depends on whether the operating system can attribute that route to one app. PKCE protects the code in transit; it says nothing about which app asked. The authorization server can only compensate (by refusing to skip consent), the app can only do its part (system browser, protected storage, `state`), and the strongest control lives outside both: a verified domain association.

## Can you explain this to a teammate?

A teammate says: "Our Android app uses a custom scheme and PKCE, so we are covered against malicious apps." In two minutes, using steps 3, 6 and 7, explain which attack PKCE stops, which it does not, and why switching to App Links changes the picture.

## Red-team this design

> The Invoices app for Android ships a client secret in its resources and uses `client_secret_post` "so Hydra knows it is our app". Login happens in a WebView so the app can style the page. The redirect URI is `invoices://callback`. Tokens are stored in SharedPreferences, and the app allows backups. Refresh tokens have a 1-year lifetime. The consent app auto-approves any client that the user approved before, because "users complained about seeing consent twice". There is no way for users to see which devices are signed in.

What can go wrong?

> [!success]- Discussion
> - **Secret in the app (RFC 8252 §8.5):** extractable from the APK, so it proves nothing and gives a false sense of identity. Register the app as a public client.
> - **WebView login (T5):** the app can read Asha's password and second factor and the session cookie; it violates RFC 8252 §8.12. Use Custom Tabs or the system browser.
> - **`invoices://callback` (T1, T3, T13):** not reverse-domain, claimable by any app. Use App Links with `https://app.example.com/oauth2redirect`; if a scheme is needed meanwhile, use `com.example.app`.
> - **SharedPreferences with backups (T6):** tokens leak through backups and rooted devices. Use Keystore-backed encryption and exclude token storage from backups.
> - **1-year refresh tokens (T7, T12):** long-lived bearer credentials that Hydra extends on every refresh. Shorten them and revoke on password reset.
> - **Consent app auto-approves on its own memory (T4):** it undoes Hydra's refusal to skip consent for private-use schemes, so an impersonating app would get silent tokens. Honour Hydra's `skip` flag only.
> - **No device list (T14):** a lost phone cannot be signed out individually. Build one on Hydra's consent sessions.
> - **Better design:** public client, PKCE enforced, App Links redirect, Custom Tabs, Keystore-protected refresh tokens excluded from backups, short lifetimes with rotation, consent decisions left to Hydra's `skip`, and a signed-in devices page.

## Common interview and system-design question

*"Design login for a mobile app with OAuth."* A strong answer registers the app as a public client, uses the authorization code flow with PKCE through the system browser or an in-app browser tab (never a web view, RFC 8252 §8.12), and chooses a claimed HTTPS redirect over a private-use scheme because only the former identifies the receiving app. It enforces PKCE at the authorization server, checks `state`, stores refresh tokens in the Keychain or Keystore excluded from backups, uses rotation with reuse detection, and offers per-device revocation. Strong candidates explain the difference between code interception (stopped by PKCE) and client impersonation (not stopped by PKCE), and mention that the authorization server should not silently skip consent for clients whose identity it cannot verify.

## What to build next

Do exercise 3, then sketch the signed-in devices page it suggests: it is the control users notice. After that, read how a backend for frontend moves tokens off the client entirely, which is the architecture the next model examines.

**Next:** [[06 - Threat Model - Backend for Frontend]]
