#iam-ory #ory-stack #kratos

# Social sign-in and account linking

> [!abstract] What you will learn
> - What Kratos does when a user clicks "Sign in with …": the OpenID Connect (OIDC) round trip, the encrypted `state`, PKCE, and the callback, request by request against a real provider.
> - How the generic, Google and GitHub providers differ, and why GitHub (which is not an OIDC provider) needs extra care.
> - How a Jsonnet mapper turns provider claims into identity traits, verified addresses and metadata, and why it runs only once.
> - How Kratos links a social account to an existing account, why open-source Kratos never links automatically, and what that protects you from.
> - How users link and unlink providers in settings, and the rule that stops them from locking themselves out.
> - Why the default `ciphers.algorithm: noop` leaves upstream tokens readable in the database and the PKCE verifier readable in the `state` parameter, measured on v26.2.0, and the one-line fix.

## The problem

Asha does not want another password. She already has an account at a provider she trusts, so she clicks "Sign in with Example IdP", approves, and lands in your app. Behind that click, Kratos acts as an OIDC relying party (RP: the application that relies on someone else to authenticate the user) and the provider acts as the OpenID Provider (OP). Module 03 explained the protocol in the abstract ([[03 Protocols/_landing]]). This chapter is about the decisions you make when Kratos is the RP:

- **Which user is this?** The provider gives you a subject identifier (`sub`) and some claims such as `email`. Only `iss` plus `sub` is a stable identifier. OpenID Connect Core 1.0 §5.7 says the two "are the only Claims that an RP can rely upon as a stable identifier for the End-User" and that "an Issuer MAY re-use an email Claim Value across different End-Users at different points in time" ([OIDC Core §5.7](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability)).
- **What goes into the identity?** Provider claims have to be translated into your identity schema's traits ([[02 - Identity Schemas and Traits]]).
- **What if the email already has an account?** This is the account-linking question, and getting it wrong is an account takeover: if Kratos linked any social login whose email matches an existing account, then anyone who can make a provider assert `ravi@example.com` could log in as Ravi.

## Concepts

### The actors and what each trusts

| Actor | Does | Trusts |
|---|---|---|
| Asha's browser | Follows redirects between Kratos, the provider and your UI; carries Kratos's continuity cookie | The pages it is sent to |
| Kratos (`auth.example.com`) | Acts as OIDC relying party: builds the authorization request, checks `state`, exchanges the code, verifies the ID token, maps claims, finds or creates the identity, issues the Kratos session | The provider's signed ID token (or GitHub's API answers) for `sub`; the provider's `email_verified` only as far as your mapper chooses |
| The provider (`idp.example.com`) | Authenticates Asha, asks for consent, returns a code, issues tokens | Its own user database |
| Your app | Reads the Kratos session | Kratos |
| Mallory | Controls her own provider account, possibly with someone else's email address in it; can send links | That Kratos trusts the email claim too much |

### The round trip, request by request

```mermaid
sequenceDiagram
    participant B as Browser
    participant K as Kratos
    participant P as Provider (OP)
    B->>K: POST /self-service/login?flow=F (method=oidc, provider=idp, csrf_token)
    K-->>B: 303 (or 422 + redirect_browser_to) to P /oauth2/auth?client_id&redirect_uri&state&code_challenge + Set-Cookie ory_kratos_continuity
    B->>P: GET /oauth2/auth?...
    Note over B,P: The provider signs Asha in and asks for consent
    P-->>B: 303 to K /self-service/methods/oidc/callback/idp?code&state
    B->>K: GET /callback/idp?code&state (+ continuity cookie)
    K->>P: POST /oauth2/token (code, code_verifier, client secret)
    P-->>K: access_token, id_token
    Note over K: verify ID token, run the Jsonnet mapper, find or create the identity
    K-->>B: 303 to the return URL + Set-Cookie ory_kratos_session
```

What Kratos checks on the callback (`ValidateCallback` and `HandleCallback` in `selfservice/strategy/oidc/strategy.go`):

1. **`state` decrypts** with the configured cipher, and names a provider. If the callback URL's provider (`/callback/idp`) differs from the one in `state`, Kratos refuses with "provider mismatch between internal state and URL". One callback path per provider is the mix-up defence RFC 9700 §4.4.2.2 describes ("Mix-Up Defense via Distinct Redirect URIs", [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700#section-4.4.2.2)).
2. **`state` matches the continuity cookie** (`ory_kratos_continuity`) set in the browser that started the flow. This binds the response to that browser, which is OAuth's protection against login CSRF ([[06 - CSRF]]).
3. **The flow is still valid**: not expired, and for settings, the session still matches.
4. **The code exchange succeeds**, with the PKCE `code_verifier` taken from `state` when PKCE is in use.
5. **The ID token verifies**: for the generic and Google providers Kratos uses `go-oidc`'s verifier with the configured `client_id` as audience, so signature, issuer, audience and expiry are all checked (`verifyAndDecodeClaimsWithProvider` in `provider_generic_oidc.go`). With `claims_source: userinfo` Kratos also fetches the UserInfo endpoint and refuses the answer if its `sub` differs from the ID token's, as OIDC Core requires.

The resulting credential identifier is `<provider id>:<sub>`, for example `idp:248289761001` (`OIDCUniqueID` in `identity/credentials_oidc.go`). It uses the provider `id` you chose in the config, not the issuer URL, so never reuse a provider `id` for a different provider.

### PKCE in Kratos

PKCE (Proof Key for Code Exchange, RFC 7636: the client sends a hash of a random secret with the authorization request and the secret itself with the token request, so a stolen code is useless) is controlled per provider by `pkce` (`auto`, `never`, `force`; default `auto`). With `auto`, Kratos reads the provider's discovery document and uses PKCE only if it advertises `S256` (`maybePKCE` in `selfservice/strategy/oidc/pkce.go`). That needs an `issuer_url`. For providers without discovery, such as GitHub, `auto` logs "Failed to autodiscover PKCE support" and continues without PKCE. `force` sends PKCE regardless, but changes the redirect URI to the provider-independent `/self-service/methods/oidc/callback` (`Configuration.Redir` in `provider_config.go`), which you must register at the provider instead.

Kratos keeps the PKCE verifier inside the `state` parameter. That is safe only if `state` is encrypted, which leads to the most important configuration line in this chapter (see "The noop cipher" below).

### Providers

Kratos v26.2.0 ships these provider types (`selfServiceOIDCProvider.provider` in `embedx/config.schema.json`): `github`, `github-app`, `gitlab`, `generic`, `google`, `microsoft`, `discord`, `salesforce`, `slack`, `facebook`, `auth0`, `vk`, `yandex`, `apple`, `spotify`, `netid`, `dingtalk`, `patreon`, `line`, `linkedin`, `linkedin_v2`, `lark`, `x`, `fedcm-test`, `amazon` and `uaepass`.

| Provider | How Kratos gets claims | Notes |
|---|---|---|
| `generic` | Verifies the ID token from any OIDC provider found through `issuer_url` discovery; optionally UserInfo | Use for Keycloak, Hydra, Authentik, Entra ID as plain OIDC, or any standards-compliant OP |
| `google` | The generic provider with `issuer_url` fixed to `https://accounts.google.com` (`NewProviderGoogle`) | Kratos strips `offline_access` from the requested scopes |
| `github` | No ID token: Kratos calls GitHub's REST API (`/user`, and `/user/emails` when the `user:email` scope was granted) | `sub` is GitHub's numeric user ID; `issuer` is set to GitHub's token URL constant; every configured scope must be granted or the login fails with `ErrScopeMissing` (`provider_github.go`) |

Kratos also stores the provider's tokens from the first sign-in (`initial_id_token`, `initial_access_token`, `initial_refresh_token` in `CredentialsOIDCProvider`), so your backend can call the provider's API later through the admin API with `include_credential=oidc`.

### The Jsonnet mapper

Jsonnet is a small configuration language: JSON plus variables, conditionals and functions. Kratos runs the mapper at `mapper_url` with the verified claims available as `std.extVar('claims')` and reads up to four keys from the result (`newIdentityFromClaims` and `strategy_registration.go`):

| Output key | Effect |
|---|---|
| `identity.traits` | Required. Becomes the new identity's traits and must validate against the schema |
| `identity.verified_addresses` | Array of `{via, value}`. Matching verifiable addresses are created already verified, so no verification email is sent |
| `identity.metadata_public` | Copied to public metadata (visible to the user) |
| `identity.metadata_admin` | Copied to admin metadata (visible only through the admin API) |

The mapper used below:

```jsonnet
local claims = std.extVar('claims');
{
  identity: {
    traits: {
      email: claims.email,
      [if 'name' in claims then 'name']: claims.name,
    },
    // Only addresses the provider says it verified are marked verified in Kratos.
    verified_addresses: if std.get(claims, 'email_verified', false) then [
      { via: 'email', value: claims.email },
    ] else [],
    metadata_admin: {
      idp_subject: claims.sub,
    },
  },
}
```

> [!warning] Trap: the mapper runs only at registration
> `ProcessLogin` in `selfservice/strategy/oidc/strategy_login.go` finds the identity by its `<provider>:<sub>` identifier and logs it in. It does not run the mapper again. When Asha changes her name or email at the provider, her Kratos traits do not change. If you need fresh provider data, read it from the provider with the stored tokens, or update traits through the admin API from your own code.

> [!info] Standard versus implementation
> `email_verified` comes from OIDC Core: "True if the End-User's e-mail address has been verified … the OP took affirmative steps to ensure that this e-mail address was controlled by the End-User at the time the verification was performed" ([OIDC Core §5.1](https://openid.net/specs/openid-connect-core-1_0.html#StandardClaims)). Kratos does not interpret it. Your mapper decides whether a provider's word is good enough to mark the address verified in Kratos, and for GitHub Kratos sets it from the `verified` flag on the primary email returned by `/user/emails`.

### Account linking

When a social sign-in brings an email that already belongs to an identity, three outcomes are possible: refuse, link automatically, or ask the user to prove they own the existing account first. Open-source Kratos always does the third.

What happens, from the source:

1. `ProcessLogin` finds no identity with this `<provider>:<sub>`. The conflict policy hook (`conflictingIdentityPolicy`) is unset in open-source Kratos, so the verdict is "reject", and Kratos turns the login into a registration (`strategy_login.go`). This is why a first social login creates an account without a separate sign-up step.
2. Creating the identity fails with a unique violation on the email identifier. The registration hook records the new OIDC credential as "duplicate credentials" in the flow's internal context (`selfservice/flow/registration/hook.go`).
3. Kratos converts the registration flow into a login flow, adds message `1010016` ("You tried to sign in with … but that email is already used by another account …") and offers only the existing account's other login methods (`populateAccountLinkingUI` in `strategy.go`).
4. If the user then logs in with one of those methods, and the identity they logged in to has the duplicate identifier, the stored OIDC credential is linked to it (`maybeLinkCredentials` and `checkDuplicateCredentialsIdentifierMatch` in `selfservice/flow/login/hook.go`).

> [!info] Automatic linking is Ory Network or enterprise only
> The provider option `account_linking_mode: automatic` "silently links accounts if the provider verifies email ownership. This is only effective in the Ory Network" (the schema's own description). The `use_auto_link` flag on imported OIDC credentials can be stored through the open-source admin API, but Ory's account-linking documentation says it requires a feature flag that "is only available for Ory Network or self-hosted enterprise customers" ([Account linking](https://www.ory.com/docs/kratos/social-signin/link-multiple-provider-account), read 2026-11-29). In open source, linking always needs the existing credential.

### Linking and unlinking in settings

A logged-in user's settings flow lists `link` buttons for unlinked providers and `unlink` buttons for linked ones (group `oidc`). Linking runs the same round trip as sign-in, but the callback attaches the new credential to the current identity (`linkProvider` in `strategy_settings.go`). Unlinking removes it, unless it would leave the identity with fewer than two first-factor credentials (`CountActiveFirstFactorCredentials` and `UnlinkAllFirstFactorConnectionsError`). Both need a privileged session, that is, one authenticated within `selfservice.flows.settings.privileged_session_max_age` (default 1h).

## Seeing it: social sign-in against a local OIDC provider

The demo uses Ory Hydra v26.2.0 as "the social provider", so the whole round trip is real OIDC with signed ID tokens and PKCE, with no account at GitHub or Google required. A 90-line Go program (`idp-ui/main.go`) is Hydra's login and consent UI. It knows three provider accounts and signs in whichever one the `?user=` parameter names:

| Provider account | `sub` | `email` | `email_verified` |
|---|---|---|---|
| asha | `248289761001` | `asha@example.com` | true |
| ravi | `ravi-77` | `ravi@example.com` | true |
| mallory | `m-666` | `ravi@example.com` | false |

> [!warning] Toy code
> `idp-ui` signs in anyone who asks and grants every requested scope. It exists to make the provider scriptable.

The Kratos side, `kratos.yml.tmpl` (the run script fills in the client ID and secret that Hydra generates):

```yaml
selfservice:
  default_browser_return_url: http://127.0.0.1:21019/
  methods:
    password:
      enabled: true
    oidc:
      enabled: true
      config:
        providers:
          - id: idp
            provider: generic
            label: Example IdP
            issuer_url: http://127.0.0.1:21012/
            client_id: __CLIENT_ID__
            client_secret: __CLIENT_SECRET__
            scope: [openid, email, profile]
            mapper_url: file://./idp.mapper.jsonnet
  flows:
    login: { ui_url: http://127.0.0.1:21019/login }
    registration:
      ui_url: http://127.0.0.1:21019/registration
      after:
        password: { hooks: [{ hook: session }] }
        oidc: { hooks: [{ hook: session }] }
    settings: { ui_url: http://127.0.0.1:21019/settings }
    error: { ui_url: http://127.0.0.1:21019/error }
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
```

Kratos listens on 21010 (public) and 21011 (admin), Hydra on 21012 and 21013, `idp-ui` on 21014. The identity schema has `email` (password identifier, verifiable, recoverable) and an optional `name`. `run.sh` starts Hydra, registers Kratos as a client with the redirect URI `http://127.0.0.1:21010/self-service/methods/oidc/callback/idp`, migrates a SQLite database, starts Kratos and runs `demo.py`. It then repeats the first sign-in with `CIPHERS_ALGORITHM=xchacha20-poly1305` on a fresh database. The central lines of `run.sh` (excerpt; the real script also redirects each command's output to a log file):

```bash
CLIENT=$(curl -s -X POST http://127.0.0.1:21013/admin/clients -H 'Content-Type: application/json' -d '{
  "client_name": "Kratos at auth.example.com",
  "grant_types": ["authorization_code"], "response_types": ["code"],
  "scope": "openid email profile",
  "redirect_uris": ["http://127.0.0.1:21010/self-service/methods/oidc/callback/idp"],
  "token_endpoint_auth_method": "client_secret_basic"}')
ID=$(echo "$CLIENT" | jq -r .client_id); SECRET=$(echo "$CLIENT" | jq -r .client_secret)
sed -e "s/__CLIENT_ID__/$ID/" -e "s/__CLIENT_SECRET__/$SECRET/" kratos.yml.tmpl > "$RUN/kratos.yml"
export DSN="sqlite://$PWD/$RUN/kratos.sqlite?_fk=true&mode=rwc"
"$BIN/kratos" migrate sql -e --yes -c "$RUN/kratos.yml"
"$BIN/kratos" serve --dev -c "$RUN/kratos.yml" &
python3 demo.py "$RUN/kratos.sqlite"
```

`demo.py` drives one cookie jar per person. It starts a Kratos browser login flow, submits `method=oidc`, and then follows every redirect like a browser (sending `Accept: text/html`, as browsers do, so that Kratos's callback answers with redirects rather than JSON) until it reaches the app UI on port 21019. The key parts (abridged: the `print` calls are removed):

```python
def oidc_login(b, user, show_state=False):
    _, _, f = b.call("GET", "/self-service/login/browser")
    st, _, out = b.call("POST", f"/self-service/login?flow={f['id']}",
                        {"method": "oidc", "provider": "idp", "csrf_token": csrf(f)})
    if show_state:
        inspect_state(out["redirect_browser_to"])   # look inside the state parameter
    return follow(b, out["redirect_browser_to"], user)

def inspect_state(auth_url):
    q = parse_qs(urlsplit(auth_url).query)
    state, challenge = bytes.fromhex(q["state"][0]), q["code_challenge"][0]
    leaked = [m.decode() for m in re.findall(rb"[A-Za-z0-9_-]{43,128}", state)
              if base64.urlsafe_b64encode(hashlib.sha256(m).digest()).rstrip(b"=").decode() == challenge]
```

`inspect_state` looks for any string in the `state` bytes whose SHA-256 equals the `code_challenge` sent in the same URL. A match means the PKCE verifier is readable by anyone who sees the authorization request.

Output (Kratos and Hydra built from the v26.2.0 tags with `-tags sqlite`, Go 1.27.4, Python 3.13, captured 2026-11-29):

```text
== 1. Asha signs in with the IdP for the first time (she has no Kratos account)
   POST login method=oidc -> 422 browser_location_change_required
   authorization request: code_challenge_method=S256, state is 88 bytes, code_verifier readable in state: yes (U638nePI...)
   hops: hydra/oauth2/auth(302) -> idp-ui/login(302) -> hydra/oauth2/auth(302) -> idp-ui/consent(302) -> hydra/oauth2/auth(303) -> kratos/self-service/methods/oidc/callback/idp(303)
   landed on: http://127.0.0.1:21019/
   whoami: {'email': 'asha@example.com', 'name': 'Asha'} [('oidc', 'idp')] aal1
   traits={'email': 'asha@example.com', 'name': 'Asha'} credentials={'oidc': ['idp:248289761001'], 'password': ['asha@example.com']} verified=[('asha@example.com', True)] metadata_admin={'idp_subject': '248289761001'}
   password credential config: {}
   upstream tokens as the admin API returns them: {'initial_id_token': 'eyJhbGciOiJS...', 'initial_access_token': 'ory_at_FGse4...'}
   initial_id_token as stored in the database: 65794a68624763694f694a53... = hex of eyJhbGciOiJS
== 2. Ravi has a password account, then signs in with the IdP (same verified email)
   before: traits={'email': 'ravi@example.com'} credentials={'password': ['ravi@example.com']} verified=[('ravi@example.com', False)] metadata_admin=None
   POST login method=oidc -> 422 browser_location_change_required
   hops: hydra/oauth2/auth(302) -> idp-ui/login(302) -> hydra/oauth2/auth(302) -> idp-ui/consent(302) -> hydra/oauth2/auth(303) -> kratos/self-service/methods/oidc/callback/idp(303)
   landed on: http://127.0.0.1:21019/login with flow=7a4d3909-2c54-488f-86d8-2818d8f8a195&no_org_ui=true
   login flow messages: ['1010016 You tried to sign in with "ravi@example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "ravi@example.com" at "Example IdP" as another way to sign in.']
   login flow offers: ['password'] identifier prefilled: ravi@example.com
   Ravi enters his password -> 200 [('password', None), ('oidc', 'idp')]
   after: traits={'email': 'ravi@example.com'} credentials={'oidc': ['idp:ravi-77'], 'password': ['ravi@example.com']} verified=[('ravi@example.com', False)] metadata_admin=None
== 3. Mallory's IdP account claims ravi@example.com (email_verified=false)
   POST login method=oidc -> 422 browser_location_change_required
   hops: hydra/oauth2/auth(302) -> idp-ui/login(302) -> hydra/oauth2/auth(302) -> idp-ui/consent(302) -> hydra/oauth2/auth(303) -> kratos/self-service/methods/oidc/callback/idp(303)
   login flow messages: ['1010016 You tried to sign in with "ravi@example.com", but that email is already used by another account. Sign in to your account with one of the options below to add your account "ravi@example.com" at "Example IdP" as another way to sign in.']
   Ravi's identity is unchanged: traits={'email': 'ravi@example.com'} credentials={'oidc': ['idp:ravi-77'], 'password': ['ravi@example.com']} verified=[('ravi@example.com', False)] metadata_admin=None
   identities with the IdP subject m-666: None
== 4. Ravi unlinks the IdP in settings, then links it again
   oidc nodes: [('unlink', 'idp')]
   unlink -> 200 success ['1050001 Your changes have been saved!']
   traits={'email': 'ravi@example.com'} credentials={'oidc': [], 'password': ['ravi@example.com']} verified=[('ravi@example.com', False)] metadata_admin=None
   link -> 422 browser_location_change_required
   hops: hydra/oauth2/auth(302) -> idp-ui/login(302) -> hydra/oauth2/auth(302) -> idp-ui/consent(302) -> hydra/oauth2/auth(303) -> kratos/self-service/methods/oidc/callback/idp(303)
   landed on: http://127.0.0.1:21019/settings
   traits={'email': 'ravi@example.com'} credentials={'oidc': ['idp:ravi-77'], 'password': ['ravi@example.com']} verified=[('ravi@example.com', False)] metadata_admin=None
== 5. Asha (IdP is her only login method) tries to unlink it
   unlink -> 400 ['4000001 can not unlink OpenID Connect connection because it is the last remaining first factor credential']
   kratos log lines warning about the noop cipher: 1
== 6. Same first sign-in with ciphers.algorithm: xchacha20-poly1305 (fresh database)
   authorization request: code_challenge_method=S256, state is 128 bytes, code_verifier readable in state: no
   upstream tokens as the admin API returns them: {'initial_id_token': 'eyJhbGciOiJS...', 'initial_access_token': 'ory_at_adImk...'}
   initial_id_token as stored in the database: cbc9626021deed317715c2db... = hex of binary (not readable)
```

Two consecutive runs produced the same output apart from random values: flow IDs, the verifier and token prefixes, and the encrypted bytes in step 6.

### Reading the output

**The round trip (step 1).** Six hops: Kratos sent the browser to Hydra's authorization endpoint, Hydra bounced through the login and consent UI, and Hydra's `303` brought the browser to Kratos's per-provider callback, which answered `303` to the app with a session. Hydra advertises `S256`, so `pkce: auto` turned PKCE on (`code_challenge_method=S256`).

**First login creates the account (step 1).** Asha had no Kratos identity, yet she used the *login* flow and ended up registered and logged in. Kratos converted the login into a registration behind the scenes. The mapper did its three jobs: `name` became a trait, the address was created already verified because the provider said `email_verified: true`, and the provider's `sub` landed in admin metadata. The credentials show two entries: `oidc` with `idp:248289761001`, and a `password` credential with the identifier `asha@example.com` but an empty config (no password hash). Because the schema marks `email` as the password identifier, Kratos reserves it under the password credential type, and that is what makes the duplicate check in step 2 work.

**Linking requires the existing credential (step 2).** Ravi's provider account had the same email, verified. Kratos did not link it. It sent the browser to the login UI with message `1010016`, offered only `password` (the provider just used is hidden), and prefilled the identifier. Only after Ravi typed his password did the session show two authentication methods, `password` and `oidc`, and the identity gained `idp:ravi-77`. His address is still unverified: `verified_addresses` from the mapper applies only when an identity is created, not when a provider is linked.

**The protection that matters (step 3).** Mallory's provider account claimed `ravi@example.com` with `email_verified: false`. She reached the same "sign in to link" screen and could go no further without Ravi's password. Ravi's identity was unchanged and no identity was created for `idp:m-666`. If Kratos linked by email, Mallory would now be Ravi. Note what the screen did reveal: that `ravi@example.com` has an account. Social sign-in is an account-enumeration oracle wherever email identifiers are unique. Kratos's `security.account_enumeration.mitigate` setting (default `false`, `driver/config/config.go`) does not change this: in v26.2.0 the OIDC strategy reads it only when deciding which provider buttons to show in the identifier-first login style (`PopulateLoginMethodIdentifierFirstCredentials` in `selfservice/strategy/oidc/strategy_login.go`), never on the account-linking path.

**Settings (steps 4 and 5).** Ravi's settings flow offered `unlink: idp`. Unlinking emptied the `oidc` identifiers. Linking again went through the same six hops and came back to the settings UI with `idp:ravi-77` restored. Asha, whose only first factor is the provider, could not unlink: "it is the last remaining first factor credential".

**The noop cipher (steps 1, 5 and 6).** With the default configuration, the `state` parameter contained a string whose SHA-256 equals the `code_challenge`: the PKCE verifier travelled through the browser and the provider in readable form. The upstream ID token was stored in the database as plain hex (`65794a68…` is hex for `eyJhbG…`, the start of a JWT, a JSON Web Token). Kratos logged one warning about it. With `xchacha20-poly1305`, the state grew by 40 bytes (a 24-byte nonce and a 16-byte tag), no verifier could be found in it, and the stored token was ciphertext. The admin API returned the tokens decrypted in both cases, which is its job.

## The noop cipher

> [!danger] Set `ciphers.algorithm` before you enable social sign-in
> The v26.2.0 schema defaults `ciphers.algorithm` to `noop` (enum `noop`, `aes`, `xchacha20-poly1305`). The noop cipher's `Encrypt` is `hex.EncodeToString(message)` (`cipher/noop.go`), and the registry logs "No encryption configuration found. The default algorithm (noop) will be used, resulting in sensitive data being stored in plaintext" (`Cipher` in `driver/registry_default.go`). Two things depend on it:
> - **The OAuth `state`.** Kratos puts the flow ID, the provider and the PKCE `code_verifier` in `state` (`GenerateState` in `selfservice/strategy/oidc/state.go`). With noop, anyone who can read the authorization request (browser history, proxy and provider logs, a `Referer` leak) can read the verifier. RFC 9700 says clients "SHOULD use PKCE code challenge methods that do not expose the PKCE verifier in the authorization request. Otherwise, attackers that can read the authorization request … can break the security provided by PKCE" ([RFC 9700 §2.1.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.1)). Kratos uses `S256` correctly and then ships the verifier next to it. Because Kratos is a confidential client, an attacker also needs the client secret to redeem a stolen code, so PKCE here is defence in depth, and noop removes it.
> - **Stored provider tokens.** `initial_id_token`, `initial_access_token` and `initial_refresh_token` are stored in `identity_credentials.config` as hex-encoded plaintext. A database backup is then a bag of live provider refresh tokens.
>
> Fix: `ciphers: { algorithm: xchacha20-poly1305 }` with `secrets.cipher` set to 32-character random strings (the first encrypts; the others still decrypt, for rotation). Switching an existing installation from noop changes the stored format: tokens written earlier as noop hex are not valid XChaCha20-Poly1305 ciphertext, so the new cipher cannot decrypt them. Plan the switch before go-live, or test it on a copy of the database (exercise 4).

## Configuring real providers

### Generic OIDC (Keycloak, Authentik, Entra ID, your own Hydra)

Register a confidential client at the provider with the redirect URI `https://auth.example.com/self-service/methods/oidc/callback/<id>`, then:

```yaml
- id: keycloak
  provider: generic
  label: Company SSO
  issuer_url: https://idp.example.com/realms/example
  client_id: kratos
  client_secret: ...
  scope: [openid, email, profile]
  mapper_url: file:///etc/kratos/keycloak.jsonnet
  # pkce: auto (default) works when the provider advertises S256
  # claims_source: id_token (default) | userinfo
```

### GitHub

GitHub's OAuth Apps are not OpenID Connect: there is no ID token and no discovery document ([[09 - Identity Providers and the Role Map]] showed `github.com` returning 404 for the discovery document). Kratos's `github` provider calls GitHub's API instead.

1. In GitHub, open Settings → Developer settings → OAuth Apps → New OAuth App (`https://github.com/settings/developers`), and set **Authorization callback URL** to `https://auth.example.com/self-service/methods/oidc/callback/github`. Generate a client secret.
2. Configure Kratos:

```yaml
- id: github
  provider: github
  label: GitHub
  client_id: Ov23li...
  client_secret: ...
  scope: [user:email]
  mapper_url: file:///etc/kratos/github.jsonnet
```

3. Map only verified email, as Ory's own example does (Ory's GitHub guide, with its comments removed):

```jsonnet
local claims = { email_verified: false } + std.extVar('claims');
{
  identity: {
    traits: {
      [if 'email' in claims && claims.email_verified then 'email' else null]: claims.email,
    },
  },
}
```

The `sub` Kratos stores is GitHub's numeric user ID, which survives username changes. The `scope` list is enforced: if the user (or an organization policy) does not grant every listed scope, Kratos fails the login with `ErrScopeMissing`. PKCE autodiscovery needs an issuer URL, which the `github` provider does not have, so `pkce: auto` runs without PKCE. The `state` check still protects the callback.

> [!question] Verify against current documentation
> This chapter's GitHub steps follow Ory's GitHub guide ([Add GitHub as a social sign-in provider](https://www.ory.com/docs/kratos/social-signin/github), read 2026-11-29) and the v26.2.0 provider code. They were not run against github.com, because that needs an OAuth App registered by you. GitHub's UI labels change from time to time.

## How it looks in Ory

| Item | v26.2.0 value or location |
|---|---|
| Enable | `selfservice.methods.oidc.enabled: true` |
| Providers | `selfservice.methods.oidc.config.providers[]` with required `id`, `provider`, `client_id`, `mapper_url` |
| Callback path | `/self-service/methods/oidc/callback/<id>`; `/self-service/methods/oidc/callback` with `pkce: force` |
| Override callback base | `selfservice.methods.oidc.config.base_redirect_uri` (default: `serve.public.base_url`) |
| Claims source | `claims_source: id_token` (default) or `userinfo` |
| Extra claims request | `requested_claims` (the OIDC `claims` request parameter) |
| After hooks | `selfservice.flows.registration.after.oidc.hooks` (`session`, `web_hook`, `show_verification_ui`); `selfservice.flows.login.after.oidc.hooks` (`revoke_active_sessions`, `require_verified_address`, `web_hook`) |
| Credential identifier | `<provider id>:<sub>` |
| Stored tokens | `credentials.oidc.config.providers[].initial_*`, readable with `GET /admin/identities/{id}?include_credential=oidc` |
| Session method | `authentication_methods: [{method: oidc, provider: <id>, aal: aal1}]` |
| Encryption of `state` and tokens | `ciphers.algorithm` (default `noop`) with `secrets.cipher` |
| Automatic linking | Ory Network or enterprise only (`account_linking_mode: automatic`, `use_auto_link`) |
| SAML (Security Assertion Markup Language) providers | Not in open-source Kratos's browser flows; use Polis ([[01 - Ory Polis - Enterprise SSO as OAuth]]) |

A social login gives an AAL1 session (authentication assurance level 1, one factor). If the provider performed MFA (multi-factor authentication), Kratos does not know that by default. See [[08 - MFA, Passkeys and Step-Up in Kratos]] for Kratos's own second factors.

## In the homelab

GitHub is the first social provider the homelab plans to use ([[07 - Federating GitHub]]). Two decisions from this chapter carry over: set `ciphers.algorithm` before the first user signs in, and decide whether a GitHub account alone may create a homelab identity. Kratos converts first logins into registrations, so with GitHub enabled anyone with a GitHub account can create an identity. For a personal homelab you will probably want to restrict registration, for example with a before-registration web hook that allows only listed GitHub IDs ([[09 - Hooks, Webhooks and Customization]]). That choice belongs to the capstone.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Provider shows "redirect_uri mismatch" | The registered callback is not exactly `<base>/self-service/methods/oidc/callback/<id>`; or `pkce: force` changed it to `/callback`; or `serve.public.base_url` differs from the public URL |
| "the query state parameter does not match the state parameter from the session cookie" | The continuity cookie was not sent: different hostname for start and callback, `Secure` cookie over HTTP, or the flow started in another browser |
| "provider mismatch between internal state and URL" | A callback for one provider arrived on another provider's path |
| "OpenID Connect Jsonnet mapper did not return an object for key identity.traits" | Mapper syntax or logic error, often a missing claim |
| Registration fails schema validation after the provider round trip | The mapper produced traits that violate the schema, for example no `email` when GitHub returned none or an unverified one |
| GitHub login fails with a missing-scope error | A configured scope was not granted |
| Social login lands on a "sign in to link" screen | The email already belongs to an identity; expected behaviour |
| User changed their name at the provider, Kratos still shows the old one | The mapper only runs at registration |
| "can not unlink … last remaining first factor credential" | The identity has no other way to sign in |

## Debugging

- **Follow the hops with real headers.** Use the browser's network panel or a script like `demo.py` that sends `Accept: text/html`. With `Accept: application/json`, Kratos answers the callback with JSON instead of a redirect, which looks like a failure but is not.
- **Decode the authorization request.** Check `client_id`, `redirect_uri`, `scope`, `code_challenge_method`. If `state` hex-decodes to readable text, you are on the noop cipher.
- **Test the mapper offline.** Save a claims object as JSON and run `jsonnet --ext-code claims="$(cat claims.json)" mapper.jsonnet` with any Jsonnet implementation. Kratos uses go-jsonnet.
- **Look at the identity, not just the session.** `GET /admin/identities/{id}?include_credential=oidc` shows which `<provider>:<sub>` is linked and the stored tokens.
- **Debug logs include claims only if allowed.** The mapper input and output are logged with `WithSensitiveField`, visible only with `log.leak_sensitive_values: true`. Use that on a development machine only.

## When to use which provider setup

| Situation | Choose |
|---|---|
| Any standards-compliant OIDC provider (Keycloak, Authentik, Entra ID, Hydra) | `generic` with `issuer_url`, `pkce: auto` |
| Google consumer accounts | `google` |
| GitHub users | `github` (OAuth App) with `user:email`, mapping only verified email |
| A provider without discovery that supports PKCE | Its specific provider type, or `generic` with explicit `auth_url` and `token_url`, plus `pkce: force` |
| Enterprise SAML customers | Polis in front of Kratos ([[01 - Ory Polis - Enterprise SSO as OAuth]]) |
| You need provider data to stay current | Read it from the provider with stored tokens, or sync through the admin API; do not rely on the mapper |
| You want frictionless linking by email | Not available in open-source Kratos; and consider whether you want it at all |

## Key takeaways

- Kratos is an OIDC relying party. It binds the callback to the browser with an encrypted `state` and a continuity cookie, uses one callback path per provider, verifies the ID token, and keys the account on `<provider id>:<sub>`.
- A first social login silently becomes a registration. That is convenient, and it means anyone with a provider account can create an identity unless you add a hook.
- The Jsonnet mapper builds traits, verified addresses and metadata, and it runs only when the identity is created.
- Open-source Kratos never links by email automatically. A matching email leads to a "sign in to link" screen that requires the existing credential, which defeats providers that let users claim arbitrary emails.
- Users can link and unlink providers in settings, but never remove their last first factor.
- GitHub is not OIDC: Kratos uses its API, the `sub` is the numeric user ID, every configured scope is enforced, and PKCE autodiscovery is not possible.
- The default `ciphers.algorithm: noop` leaves the PKCE verifier readable in `state` and provider tokens readable in the database. Set `xchacha20-poly1305` before go-live.

## Common misconceptions

- **"Social login means we trust the provider's email."** Kratos trusts the provider's `sub`. Whether the email counts as verified is your mapper's decision.
- **"If the emails match, it is the same person."** OIDC Core says email may be reassigned and is not unique across issuers. Kratos asks for the existing credential instead.
- **"The mapper keeps traits in sync."** It runs once.
- **"PKCE is on, so the code exchange is safe."** Only if the verifier is not shipped in readable form next to the challenge. Check the cipher.
- **"`secrets.cipher` is set, so tokens are encrypted."** Not unless `ciphers.algorithm` is set too. The default is `noop`.
- **"GitHub sign-in is OpenID Connect."** GitHub OAuth Apps return no ID token. Kratos builds claims from the REST API.

## Self-check questions

1. Which two checks bind an OIDC callback to the browser that started the flow in Kratos, and which attack does that prevent?
2. In step 1, Asha used the login flow but got a new account. Explain the path through the code.
3. Why was Mallory not linked to Ravi's account in step 3, and what did the screen still reveal?
4. After step 2, Ravi's address was still unverified although the provider said `email_verified: true`. Why?
5. What did step 1's "code_verifier readable in state: yes" mean, and what single setting changed it?
6. Why does `pkce: auto` not enable PKCE for the `github` provider?

> [!success]- Answers
> 1. The `state` must decrypt and name the same provider as the callback path, and it must equal the state stored in the `ory_kratos_continuity` cookie set in the starting browser. Together they stop login CSRF (an attacker's code injected into the victim's browser) and mix-up between providers.
> 2. `ProcessLogin` found no identity with `idp:248289761001`. With no conflict policy configured (open source), the verdict was "reject", so Kratos created a registration flow, ran `processRegistration` with the same claims, evaluated the mapper, created the identity and issued a session.
> 3. Creating an identity with `ravi@example.com` violated uniqueness, so Kratos stored the OIDC credential as a pending duplicate and asked for an existing credential of the account with that identifier. Mallory does not have Ravi's password. The screen still revealed that an account with that email exists.
> 4. The mapper's `verified_addresses` is applied only when an identity is created. Linking adds a credential to an existing identity without re-running the mapper.
> 5. The PKCE verifier could be read from the `state` parameter in the authorization request, because the default `noop` cipher only hex-encodes. Setting `ciphers.algorithm: xchacha20-poly1305` (with `secrets.cipher`) encrypted `state` and the stored tokens.
> 6. Autodiscovery reads the provider's OIDC discovery document from `issuer_url`. The `github` provider has no issuer URL and GitHub publishes no discovery document, so discovery fails and Kratos continues without PKCE.

## Exercises

1. Change the mapper so that it refuses to create an identity unless `email_verified` is true (hint: produce traits that fail schema validation, or use `error` in Jsonnet). Rerun step 3 with a new email for Mallory and capture the error.
2. Set `claims_source: userinfo` and confirm in Hydra's logs that Kratos calls `/userinfo`. Then make `idp-ui` return a different `sub` there (it cannot, because Hydra controls `sub`; explain why the check still matters for other providers).
3. Add a before-registration `web_hook` that rejects any OIDC registration whose `sub` is not on an allow-list ([[09 - Hooks, Webhooks and Customization]]).
4. Switch an existing database from `noop` to `xchacha20-poly1305` and read Asha's identity with `include_credential=oidc`. Record what happens to tokens stored before the switch.
5. Register a GitHub OAuth App for `http://127.0.0.1:21010` and repeat step 1 with `provider: github`.

## What changed in your mental model?

Before: social sign-in is a button that returns a user's email, and the email is the account. After: Kratos keys the account on `<provider>:<sub>`, treats email as a claim whose trustworthiness you decide in a mapper, and refuses to link by email without proof of the existing account. The security of the round trip depends on things you configure, such as the cipher that protects `state`, the scopes you enforce, and whether first logins may create accounts, more than on the provider.

## Can you explain this to a teammate?

A teammate asks "why does Kratos make users type their password when they sign in with Google for the first time? Google already verified their email." Using steps 2 and 3, explain in two minutes what automatic linking would let Mallory do, what Ory offers instead, and why that trade-off is worth the extra click.

## Red-team this design

> A team configures three providers: `google`, `github` and a `generic` provider pointing at a partner's self-hosted OIDC server where anyone can register. Their mapper copies `claims.email` into `traits.email` and always lists it under `verified_addresses`. They left `ciphers.algorithm` unset. To "fix" the linking prompt, they wrote a login after-hook that looks up an existing identity by email through the admin API and copies the new OIDC credential into it. The GitHub provider's `scope` is empty "to avoid consent prompts". Registration is open.

What can go wrong?

> [!success]- Discussion
> - **The custom linking hook is account takeover.** Mallory registers `ravi@example.com` at the partner's open OIDC server, signs in through the generic provider, and the hook links her to Ravi's identity. Remove it. Linking must require an existing credential, as Kratos does.
> - **Every email is marked verified.** The mapper ignores `email_verified`, so the partner's unverified addresses become verified in Kratos. Anything that trusts verified addresses (recovery, notifications, `require_verified_address`) now trusts Mallory. Map verification only from providers and claims you trust.
> - **Empty GitHub scope.** Without `user:email`, Kratos gets no email from GitHub, so registration fails schema validation or creates identities without a usable address.
> - **noop cipher.** Provider refresh tokens sit in the database as hex, and the PKCE verifier rides in `state`.
> - **Open registration through any provider.** Anyone with a GitHub or partner account becomes a user. Decide whether that is intended, and gate it with a before-registration hook if not.
> - **Partner provider as a peer of Google.** A provider where anyone can register is equivalent to self-registration with an unverified email. Treat its claims accordingly.

## Common interview and system-design question

*"How would you add 'Sign in with Google and GitHub' to an existing email-and-password product?"* A strong answer covers: the authorization code flow with PKCE and `state` bound to the browser; keying federated accounts on issuer plus subject, never on email; mapping provider claims into your user model once and deciding how fresh data is obtained later; treating `email_verified` per provider; account linking that requires proof of the existing account (or a verified-email policy limited to providers you trust, with the risks spelled out); unlinking rules that prevent lockout; encrypting stored provider tokens; GitHub's non-OIDC API and scope handling; and controlling who may create accounts through social sign-in.

## What to build next

Do [[Lab 05 - OIDC Login Against a Local IdP]] if you have not, then extend this chapter's demo with Keycloak as the generic provider. Read [[08 - MFA, Passkeys and Step-Up in Kratos]] next: a social login is one factor, and Kratos's second factors and step-up apply to it too.

**Next:** [[08 - MFA, Passkeys and Step-Up in Kratos]]
