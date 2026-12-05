#iam-ory #protocols #hydra

# The problem OAuth solves

> [!abstract] What you will learn
> - What "delegated authorization" means: letting one application act on your behalf at another service, for a limited purpose, without handing over your password.
> - The password-sharing anti-pattern that OAuth 2.0 replaced, and the five concrete problems RFC 6749 lists with it, each reproduced in a demo.
> - The four OAuth roles (resource owner, client, authorization server, resource server) and the one new credential, the access token, that sits between them.
> - What OAuth gives you that a shared password cannot: scoped access, per-application revocation, and no password in third-party hands, shown against a real Ory Hydra v26.2.0.
> - Why OAuth alone is not a login protocol: a working access token says "someone allowed some client to do something", not "this user is here now", and a demo shows a sign-in feature built on that mistake being hijacked.
> - Where Ory Hydra fits: an OAuth 2.0 authorization server that deliberately has no user database.

## The problem

Asha keeps her holiday photos at a photo-sharing service, `photos.example.com`. She wants PrintShop, a separate company, to print some of them. PrintShop needs to read her photos. How does it get access?

Before OAuth, the common answer was: give PrintShop your username and password, and it logs in as you. RFC 6749, the OAuth 2.0 specification, opens by describing exactly that arrangement: "In order to provide third-party applications access to restricted resources, the resource owner shares its credentials with the third party. This creates several problems and limitations" ([RFC 6749 §1](https://www.rfc-editor.org/rfc/rfc6749#section-1)). It then lists them:

| Problem RFC 6749 §1 lists | What it means for Asha |
|---|---|
| "Third-party applications are required to store the resource owner's credentials for future use, typically a password in clear-text." | PrintShop's database now holds Asha's photo password, in a form it can replay |
| "Servers are required to support password authentication, despite the security weaknesses inherent in passwords." | The photo service cannot require MFA or passkeys for API access, because PrintShop's server cannot answer an MFA prompt |
| "Third-party applications gain overly broad access … leaving resource owners without any ability to restrict duration or access to a limited subset of resources." | PrintShop needs to read photos, but the password also deletes photos and changes the password |
| "Resource owners cannot revoke access to an individual third party without revoking access to all third parties, and must do so by changing the third party's password." | To cut off PrintShop, Asha changes her password, which also breaks her backup app |
| "Compromise of any third-party application results in compromise of the end-user's password and all of the data protected by that password." | A breach at PrintShop is a breach of Asha's photo account |

This is what the book calls **delegated authorization**: Asha (the owner of the photos) authorizes PrintShop (someone else's software) to act on her behalf at the photo service, for a limited purpose. OAuth 2.0 is the standard way to do that.

## The idea: a different credential for the delegate

OAuth's answer is to never give the delegate the owner's credential. RFC 6749 §1: "In OAuth, the client requests access to resources controlled by the resource owner and hosted by the resource server, and is issued a different set of credentials than those of the resource owner. Instead of using the resource owner's credentials to access protected resources, the client obtains an access token -- a string denoting a specific scope, lifetime, and other access attributes."

The specification's own example is this chapter's scenario: "an end-user (resource owner) can grant a printing service (client) access to her protected photos stored at a photo-sharing service (resource server), without sharing her username and password with the printing service. Instead, she authenticates directly with a server trusted by the photo-sharing service (authorization server), which issues the printing service delegation-specific credentials (access token)."

### The four roles

RFC 6749 §1.1 defines four roles. Every OAuth conversation in this book uses them, so learn them by the photo example:

| Role | In the example | Definition ([RFC 6749 §1.1](https://www.rfc-editor.org/rfc/rfc6749#section-1.1)) |
|---|---|---|
| Resource owner | Asha | "An entity capable of granting access to a protected resource. When the resource owner is a person, it is referred to as an end-user." |
| Client | PrintShop | "An application making protected resource requests on behalf of the resource owner and with its authorization." The word says nothing about where it runs: a web server, a phone app and a CLI are all clients |
| Authorization server | `auth.example.com` (Ory Hydra in this book) | "The server issuing access tokens to the client after successfully authenticating the resource owner and obtaining authorization." |
| Resource server | The photo API, `api.example.com` | "The server hosting the protected resources, capable of accepting and responding to protected resource requests using access tokens." |

[[02 - Roles, Clients and Client Authentication]] goes deeper into each role, especially the client.

```mermaid
flowchart LR
    RO["Asha (resource owner)"]
    C["PrintShop (client)"]
    AS["auth.example.com (authorization server)"]
    RS["Photo API (resource server)"]
    RO -->|"1. signs in and approves 'read my photos' (only here)"| AS
    AS -->|"2. access token: photos.read, 1 hour, for PrintShop"| C
    C -->|"3. GET /photos with the access token"| RS
    RS -.->|"4. is this token valid, and for what? (introspection or signature)"| AS
```

Three things changed compared with sharing the password:

1. **Asha types her password only at the authorization server.** PrintShop never sees it ([[03 - Authorization Code Flow with PKCE]] shows every redirect that makes this work).
2. **The access token is narrower than Asha.** It carries a *scope* (here `photos.read`), a lifetime, and the identity of the client it was issued to. [[04 - Scopes, Consent and Grants]] covers scopes.
3. **The grant is per client.** Asha can withdraw PrintShop's grant without touching her password or any other application's grant.

### What each party trusts

| Party | Trusts | Does not need to trust |
|---|---|---|
| Asha | The authorization server with her password; the consent screen to describe the request honestly | PrintShop with her password |
| PrintShop | The authorization server to issue tokens the photo API accepts | Anything about how Asha logs in (password, passkey, MFA) |
| Authorization server | Its own login and consent decisions; the client's registration (redirect URIs, allowed scopes) | The client's claims about who the user is |
| Photo API | The authorization server's statement about the token: active, which user, which client, which scopes | PrintShop's word about anything |

## Seeing it: one password versus three tokens

The demo reproduces RFC 6749's list. It runs three things locally:

- **Ory Hydra v26.2.0** as the authorization server, with a small login-and-consent app (the shared one in `demos/03-protocols/02-00-login-consent/`, explained in [[03 - Authorization Code Flow with PKCE]]). curl plays Asha's browser and submits her password on Hydra's login page.
- **A photo API** that accepts two kinds of credential: Asha's password over HTTP Basic authentication (the pre-OAuth world) and bearer access tokens, which it checks by asking Hydra (introspection, [[09 - Introspection and Revocation]]). A token needs scope `photos.read` to list photos and `photos.delete` to delete; changing the account password needs the password itself.
- **PrintShop's "Sign in with Photos" endpoint**, built the wrong way on purpose for Part C.

Three OAuth clients are registered: `printshop`, `backupbox`, and Mallory's `quizapp` ("Which Bollywood Star Are You?").

The heart of the photo API, `main.go` (Go 1.27.4, standard library plus the Ory Hydra Go SDK `github.com/ory/hydra-client-go/v26` v26.2.0):

```go
func authenticate(r *http.Request) (caller, string) {
	if u, p, ok := r.BasicAuth(); ok {
		mu.Lock()
		defer mu.Unlock()
		if pw, found := pass[u]; found && pw == p {
			return caller{user: u, how: "password"}, ""
		}
		return caller{}, "wrong password"
	}
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return caller{}, "no credentials"
	}
	in, _, err := admin.IntrospectOAuth2Token(r.Context()).Token(tok).Execute()
	if err != nil {
		return caller{}, "introspection failed: " + err.Error()
	}
	if !in.Active {
		return caller{}, "token not active"
	}
	return caller{user: in.GetSub(), how: "token from client " + in.GetClientId(), scopes: strings.Fields(in.GetScope())}, ""
}

func (c caller) may(scope string) bool { return c.how == "password" || slices.Contains(c.scopes, scope) }
```

A password caller may do everything; a token caller may do what its scopes allow. PrintShop's sign-in endpoint is the flawed pattern this chapter warns about: it accepts any access token, asks the photo API who the token belongs to, and logs that person in.

```go
mux.HandleFunc("POST /login-with-photos", func(w http.ResponseWriter, r *http.Request) {
	req, _ := http.NewRequest("GET", "http://127.0.0.1:20205/userinfo", nil)
	req.Header.Set("Authorization", "Bearer "+r.FormValue("access_token"))
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		http.Error(w, "login failed", http.StatusUnauthorized)
		return
	}
	defer resp.Body.Close()
	var who struct{ User string }
	json.NewDecoder(resp.Body).Decode(&who)
	logger.Printf("[printshop] POST /login-with-photos -> session created for %q", who.User)
	fmt.Fprintf(w, "Welcome back, %s. Your saved addresses and card ending 4242 are on file.\n", who.User)
})
```

> [!warning] Toy code
> The photo API keeps passwords in plain text in memory, has no TLS, and the login endpoint above is deliberately broken. The point is the shape of each credential, not the implementation.

The core of `run.sh`, with some `echo` lines removed (the full script, the photo API and the Hydra configuration are in `demos/03-protocols/02-01-delegation/`). Its `token_for` function runs the whole authorization code flow with PKCE through curl, using Asha's password on Hydra's login page and approving the consent screen:

```bash
echo "######## Part A: the password-sharing anti-pattern"
echo "== A1. PrintShop stores Asha's password and uses it to fetch her photos"
call -u asha:correct-horse-battery $API/photos
echo "== A2. BackupBox has the same password, for nightly backups"
call -u asha:correct-horse-battery $API/photos
echo "== A3. PrintShop is breached. Mallory uses the stored password"
call -u asha:correct-horse-battery -X DELETE $API/photos/2
call -u asha:correct-horse-battery -d new=mallory-owns-this $API/account/password
echo "== A4. Asha's only way to cut PrintShop off was to change her password. Mallory got there first; BackupBox is now locked out too"
call -u asha:correct-horse-battery $API/photos
call -u asha:mallory-owns-this $API/photos

echo "######## Part B: delegated authorization with OAuth 2.0 (Hydra)"
PT=$(token_for printshop photos.read); BT=$(token_for backupbox photos.read)
call -H "Authorization: Bearer $PT" $API/photos
call -H "Authorization: Bearer $PT" -X DELETE $API/photos/3
call -H "Authorization: Bearer $PT" -d new=x $API/account/password
curl -s -o /dev/null -w 'HTTP %{http_code}\n' -X DELETE "$ADM/admin/oauth2/auth/sessions/consent?subject=asha&client=printshop"
call -H "Authorization: Bearer $PT" $API/photos
call -H "Authorization: Bearer $BT" $API/photos

echo "######## Part C: why an access token is not a login"
QT=$(token_for quizapp photos.read)
call -d access_token=$QT $SHOP/login-with-photos
curl -s -d token=$QT $ADM/admin/oauth2/introspect | json 'json.dumps({k:d.get(k) for k in ("active","sub","client_id","scope","aud")})'
```

Output (Ory Hydra v26.2.0, Go 1.27.4, curl 8.14.1, captured 2026-11-29; a second run produced identical output apart from the random token values):

```text
Hydra v26.2.0, go1.27.4

######## Part A: the password-sharing anti-pattern
== A1. PrintShop stores Asha's password and uses it to fetch her photos
HTTP 200  ["1:goa-beach.jpg","2:passport-scan.jpg","3:family.jpg"]
== A2. BackupBox has the same password, for nightly backups
HTTP 200  ["1:goa-beach.jpg","2:passport-scan.jpg","3:family.jpg"]
== A3. PrintShop is breached. Mallory uses the stored password
HTTP 200  deleted photo 2
HTTP 200  password changed
== A4. Asha's only way to cut PrintShop off was to change her password. Mallory got there first; BackupBox is now locked out too
HTTP 401  wrong password
HTTP 200  ["1:goa-beach.jpg","3:family.jpg"]

######## Part B: delegated authorization with OAuth 2.0 (Hydra)
== B1. Asha signs in at Hydra's login page and approves scope photos.read for PrintShop, then for BackupBox
PrintShop holds:  ory_at_CQ97tIbvWMmVQ...   (not Asha's password)
BackupBox holds:  ory_at_T2hS4S-rB9hYz...
== B2. What PrintShop's token can and cannot do
HTTP 200  ["1:goa-beach.jpg","3:family.jpg"]
HTTP 403  forbidden: needs photos.delete
HTTP 403  forbidden: needs the account password
== B3. Asha revokes PrintShop, and only PrintShop (DELETE /admin/oauth2/auth/sessions/consent?subject=asha&client=printshop)
HTTP 204
== B4. PrintShop's token, BackupBox's token, Asha's own login
HTTP 401  token not active
HTTP 200  ["1:goa-beach.jpg","3:family.jpg"]
remaining grants for asha: ['backupbox: photos.read']

######## Part C: why an access token is not a login
== C1. Asha plays Mallory's quiz app and grants it photos.read. Mallory now holds a token for Asha
quiz app token: ory_at_Hp-nrBSOfDPqY...
== C2. Mallory posts that token to PrintShop's 'Sign in with Photos' endpoint
HTTP 200  Welcome back, asha. Your saved addresses and card ending 4242 are on file.
== C3. Who was that token actually issued to?
{"active": true, "sub": "asha", "client_id": "quizapp", "scope": "photos.read", "aud": []}

== Log (Photos API, PrintShop, login-consent app)
[photos-api] GET /photos user=asha via password -> 200
[photos-api] GET /photos user=asha via password -> 200
[photos-api] DELETE /photos/2 user=asha via password -> 200
[photos-api] POST /account/password user=asha via password -> 200
[photos-api] GET /photos -> 401 (wrong password)
[photos-api] GET /photos user=asha via password -> 200
[login-consent] GET /login client=PrintShop requested_scope=[photos.read] skip=false -> show login form
[login-consent] PUT /admin/oauth2/auth/requests/login/accept subject=asha remember=false
[login-consent] GET /consent client=PrintShop subject=asha requested_scope=[photos.read] requested_audience=[] skip=false
[login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false
[login-consent] GET /login client=BackupBox requested_scope=[photos.read] skip=false -> show login form
[login-consent] PUT /admin/oauth2/auth/requests/login/accept subject=asha remember=false
[login-consent] GET /consent client=BackupBox subject=asha requested_scope=[photos.read] requested_audience=[] skip=false
[login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false
[photos-api] GET /photos user=asha via token from client printshop -> 200
[photos-api] DELETE /photos/3 user=asha via token from client printshop -> 403 (needs photos.delete)
[photos-api] POST /account/password user=asha via token from client printshop -> 403 (needs the account password)
[photos-api] GET /photos -> 401 (token not active)
[photos-api] GET /photos user=asha via token from client backupbox -> 200
[login-consent] GET /login client=Which Bollywood Star Are You? requested_scope=[photos.read] skip=false -> show login form
[login-consent] PUT /admin/oauth2/auth/requests/login/accept subject=asha remember=false
[login-consent] GET /consent client=Which Bollywood Star Are You? subject=asha requested_scope=[photos.read] requested_audience=[] skip=false
[login-consent] PUT /admin/oauth2/auth/requests/consent/accept grant_scope="photos.read" remember=false
[photos-api] GET /userinfo user=asha via token from client quizapp -> 200
[printshop] POST /login-with-photos -> session created for "asha"
```

### Reading the output

**Part A is RFC 6749's list, live.** PrintShop and BackupBox both hold the same password (A1, A2). When PrintShop is breached, the stolen password is Asha herself: Mallory deletes the passport scan and changes the password (A3). The photo API cannot tell PrintShop, BackupBox and Mallory apart, because they all present the same credential. Asha's only lever, changing the password, is now in Mallory's hands, and changing it again would break BackupBox as well (A4).

**Part B is the same situation with OAuth.**

- PrintShop and BackupBox each hold their own `ory_at_…` access token. Neither ever saw Asha's password; she typed it into Hydra's login page, as the `[login-consent]` lines show.
- PrintShop's token lists photos (`200`), but cannot delete (`403 needs photos.delete`) and cannot touch the account (`403`). The photo API's log names the client behind each call: `via token from client printshop`. The resource server knows *who is acting for whom*, which a shared password can never tell it.
- Revoking PrintShop's grant at Hydra (`204`) made its token inactive on the very next call (`401 token not active`) while BackupBox's token kept working (`200`) and Asha's password did not change. Hydra deletes the access and refresh tokens tied to that consent when it is revoked (`revokeConsentSession` in `persistence/sql/persister_consent.go` deletes rows from the access and refresh token tables). [[04 - Scopes, Consent and Grants]] looks at grants in detail.

**Part C is the trap.** Asha willingly gave Mallory's quiz app read access to her photos. Mallory then posted that token to PrintShop's "Sign in with Photos" endpoint and was logged in *as Asha* at PrintShop, with Asha's saved card. Introspection (C3) tells the whole story: the token is perfectly valid, it is Asha's (`sub: asha`), and it was issued to `client_id: quizapp`, not to PrintShop. PrintShop asked "whose token is this?" and should have asked "was this token issued to me, for signing in, just now?". OAuth access tokens cannot answer that second question. That is the next section.

## OAuth is not a login protocol

The authorization server *does* authenticate Asha: RFC 6749 §3.1 says it "MUST first verify the identity of the resource owner", and then adds "The way in which the authorization server authenticates the resource owner (e.g., username and password login, session cookies) is beyond the scope of this specification" ([RFC 6749 §3.1](https://www.rfc-editor.org/rfc/rfc6749#section-3.1)). Authentication happens, but the result is not delivered to the client in any standard form. The client receives an access token meant for the resource server.

An access token says "the holder may do X at resource server Y". It does not say:

- **That the user is present.** Tokens are bearer credentials; whoever holds one can use it, including another client (Part C) or a server long after the user left.
- **That the token was issued to this client.** RFC 6749 gives the client no standard way to check. Its security considerations describe the attack in Part C under the name "Misuse of Access Token to Impersonate Resource Owner in Implicit Flow": "An attacker may then attempt to impersonate the resource owner by providing the access token to a legitimate public client", and "Any public client that makes the assumption that only the resource owner can present it with a valid access token for the resource is vulnerable to this type of attack" ([RFC 6749 §10.16](https://www.rfc-editor.org/rfc/rfc6749#section-10.16)). The same section is blunt about scope: "Authenticating resource owners to clients is out of scope for this specification."
- **When or how the user authenticated.** Password, passkey, a remembered session from last week: the token does not say.
- **Who the user is, in a standard format.** `sub` in Hydra's introspection response is Hydra's convention for its admin API; other servers return nothing, or an opaque string you cannot parse.

OpenID Connect (OIDC) exists to fill exactly this gap: "OpenID Connect 1.0 is a simple identity layer on top of the OAuth 2.0 protocol. It enables Clients to verify the identity of the End-User based on the authentication performed by an Authorization Server" ([OpenID Connect Core 1.0 incorporating errata set 2, §1](https://openid.net/specs/openid-connect-core-1_0.html#Introduction)). It adds an ID token whose audience is the client and which records when and how the user authenticated, so the quiz app's token from Part C would be rejected by PrintShop. [[01 - What OIDC Adds to OAuth]] picks up there.

> [!danger] Production-critical
> Never build "Sign in with X" by accepting an access token and calling an API to see whose it is. Use OpenID Connect and validate the ID token's `iss`, `aud` (your own client ID), signature, expiry and `nonce` ([[02 - ID Tokens and Their Validation]]). If a mobile app or SPA sends your backend a token to log in, the backend must verify that token was issued to your client.

## OAuth versus things it is often confused with

| Thing | What it is | Relation to OAuth |
|---|---|---|
| OAuth 1.0 ([RFC 5849](https://www.rfc-editor.org/rfc/rfc5849)) | The 2010 predecessor, with per-request signatures | RFC 6749 "replaces and obsoletes" it; the two are not compatible |
| OpenID Connect | Authentication (login) on top of OAuth 2.0 | Uses OAuth's flows; adds the ID token, UserInfo and discovery |
| SAML 2.0 | XML-based single sign-on for enterprises | Solves login, not API delegation ([[01 - Why Enterprises Still Use SAML]]) |
| API keys | A long-lived secret for one caller | No user, no consent, no scope negotiation ([[15 - API Keys and Service Credentials]]) |
| Sessions | Server-side state for one site | OAuth tokens are for crossing to another service ([[10 - Tokens vs Sessions]]) |
| "OAuth 2.1" | An IETF draft consolidating OAuth 2.0 plus its security best practices | Same protocol, fewer options ([[01 - OAuth 2.1 and the Consolidated Rules]]) |

OAuth also covers machines acting for themselves, with no user at all: RFC 6749's abstract says the framework lets a third-party application obtain access "either on behalf of a resource owner … or by allowing the third-party application to obtain access on its own behalf." That second case is [[06 - Client Credentials]].

## How it looks in Ory

**Ory Hydra is the authorization server.** It implements the OAuth 2.0 endpoints (`/oauth2/auth`, `/oauth2/token`, `/oauth2/revoke`, `/admin/oauth2/introspect`) and OpenID Connect on top. It deliberately has **no user database and no login page**. When a browser arrives at `/oauth2/auth`, Hydra redirects it to a login URL you configure (`urls.login`) with a `login_challenge`; your login app authenticates the user however it likes and tells Hydra the result through the admin API (`PUT /admin/oauth2/auth/requests/login/accept` with a `subject`). Consent works the same way (`urls.consent`, `PUT …/consent/accept` with `grant_scope`). The `[login-consent]` log lines above are exactly those calls. In the capstone, Ory Kratos is that login app ([[03 - The Login and Consent Challenge Flow]], [[09 - Hydra and Kratos Together]]).

That split is why Hydra fits this chapter's model so cleanly: Hydra decides about *clients and tokens*; whoever owns the users decides about *users*. Hydra never needs Asha's password.

| Part of the demo | Hydra v26.2.0 mechanism |
|---|---|
| Asha's login | Your login app, reached via `urls.login`; Hydra stores only the `subject` you accept |
| The consent screen | Your consent app via `urls.consent`; Hydra stores the granted scopes per subject and client |
| The `ory_at_…` token | Opaque access token, the default `strategies.access_token: opaque` |
| The photo API's check | `POST /admin/oauth2/introspect` on the admin port |
| Revoking PrintShop | `DELETE /admin/oauth2/auth/sessions/consent?subject=…&client=…`, which also deletes that grant's tokens |

> [!warning] Trap
> The introspection endpoint is on Hydra's **admin** API, which can also create clients and accept logins. The demo's photo API calls it directly because everything is on one laptop. In production, do not hand resource servers the admin port; put introspection behind your gateway or Oathkeeper ([[09 - Introspection and Revocation]]).

## In the homelab

The capstone uses OAuth only where delegation is real. Browser access to homelab tools uses one Kratos session cookie checked at the gateway, not OAuth tokens ([[10 - Tokens vs Sessions]]). Hydra appears where a tool must be an OAuth or OIDC client in its own right (Grafana's generic OAuth login is the planned example) and for machine clients. Today Grafana in the homelab signs users in with its own admin account (`admin.existingSecret: grafana-admin` in `apps/homelab/monitoring/grafana/grafana.yaml`), which is the "every app has its own password" world Part A started from.

## Failure modes

| Symptom | Likely cause |
|---|---|
| A third-party integration breaks every time a user changes their password | It stores the user's password instead of a token: the anti-pattern |
| A partner can do far more than its feature needs | Tokens issued with broad scopes, or the partner holds a password or admin API key |
| Revoking one integration logs the user out everywhere | Revocation is per user, not per client grant; or there is only one shared credential |
| Users can be impersonated at your app by anyone who runs another app on the same provider | Your "login" accepts access tokens without checking they were issued to you (Part C) |
| Your API accepts a token and the code reads `sub` as "the logged-in user" without checking the client | The API confuses "acting on behalf of" with "is"; also see client-credentials confusion in [[06 - Client Credentials]] |
| A breach at a partner exposes user accounts | Partner stored passwords or long-lived unscoped credentials |

## Debugging

- **Ask what credential crosses each boundary.** Draw the four roles and label every arrow with what travels on it. If a user's password crosses from the user to anything other than the authorization server, you are in Part A.
- **Introspect the token** (`curl -s -d token=… http://127.0.0.1:4445/admin/oauth2/introspect` against Hydra's admin port) and read `client_id`, `sub` and `scope`. Most "why could it do that?" questions are answered by those three fields.
- **List a user's grants** with `GET /admin/oauth2/auth/sessions/consent?subject=<user>` to see which clients hold what.
- **For login bugs, check which token the client used.** If the code logs users in from an access token, that is the bug; switch to the ID token ([[02 - ID Tokens and Their Validation]]).

## When to use OAuth

| Situation | Use |
|---|---|
| A third-party app needs to call your API on a user's behalf | OAuth 2.0 authorization code flow with PKCE ([[03 - Authorization Code Flow with PKCE]]) |
| Your own first-party web app needs to know who is logged in | OpenID Connect for sign-in, then your own session ([[10 - Tokens vs Sessions]]) |
| A user signs in once and uses several of your apps | SSO via OpenID Connect or SAML ([[01 - What SSO Really Means]]) |
| A backend job calls an API for itself, no user involved | Client credentials ([[06 - Client Credentials]]) |
| A CLI or TV needs user-delegated access | Device flow or loopback redirect ([[07 - Device Authorization Flow]]) |
| One internal script calls one internal API | An API key may be enough ([[15 - API Keys and Service Credentials]]) |

## Key takeaways

- OAuth 2.0 is delegated authorization: a client gets a narrow, revocable credential (the access token) to act for a resource owner at a resource server, without the owner's password.
- RFC 6749 §1 lists the five failures of password sharing: stored passwords, forced password auth, broad access, all-or-nothing revocation, and total compromise on any breach. The demo reproduced each.
- Four roles: resource owner, client, authorization server, resource server. The user types credentials only at the authorization server.
- Grants are per client: revoking one client's grant leaves others and the password untouched. In Hydra it also deletes that grant's tokens.
- An access token is not proof of login. It can come from another client, at any time. Sign-in needs OpenID Connect and its ID token.
- Ory Hydra is the authorization server with no user database: your login and consent apps decide about users, Hydra decides about clients and tokens.

## Common misconceptions

- **"OAuth is a login protocol."** It authorizes clients to call APIs. Login is OpenID Connect, built on top.
- **"If the API accepts the token, the user is here."** The token could be hours old, or stolen, or issued to a different client (Part C).
- **"OAuth is about third parties only."** First-party mobile apps, SPAs, CLIs and services use it too, wherever one component calls an API on someone's behalf.
- **"An access token is the user's password in another form."** It is narrower: scoped, time-limited, tied to one client, and revocable on its own.
- **"OAuth encrypts or protects the API traffic."** It defines how to get and present a token. TLS protects the traffic; the resource server still has to check every token.

## Self-check questions

1. Name the four OAuth roles in the PrintShop example and say which of them ever sees Asha's password.
2. Which two items in RFC 6749's list of password-sharing problems did Part A step A4 demonstrate?
3. After Asha revoked PrintShop's grant, why did BackupBox's token keep working?
4. In Part C, which field of the introspection response proves the token was not issued to PrintShop?
5. Why does RFC 6749 not solve the Part C problem, and what does?
6. Where does Hydra store users' passwords?

> [!success]- Answers
> 1. Resource owner: Asha. Client: PrintShop. Authorization server: `auth.example.com` (Hydra plus its login app). Resource server: the photo API. Only the authorization server (more precisely, its login app) sees the password.
> 2. That access cannot be revoked for one third party without changing the password for all, and that a third-party compromise compromises the password itself (and with it, everything the password protects).
> 3. Grants and their tokens are per client. The revocation targeted `subject=asha&client=printshop`, which deleted only PrintShop's consent and tokens.
> 4. `client_id: quizapp`. PrintShop's own client ID is `printshop`.
> 5. RFC 6749 says authenticating resource owners to clients is out of scope and gives the client no standard way to learn whom a token was issued to. OpenID Connect adds an ID token whose `aud` is the client, so a client can reject tokens meant for someone else.
> 6. Nowhere. Hydra has no user database. Your login app (Kratos in this book) authenticates users and tells Hydra the subject.

## Exercises

1. Run `demos/03-protocols/02-01-delegation/run.sh`. Then change PrintShop's `token_for` call to request `photos.read photos.delete` and rerun. What does the consent screen (the `[login-consent]` log) now show, and what can PrintShop do?
2. Fix PrintShop's `/login-with-photos` without OpenID Connect: introspect the token and reject it unless `client_id` is `printshop`. Explain why this still is not a proper login (hint: what does it say about when Asha authenticated?).
3. Revoke all of Asha's grants with `DELETE /admin/oauth2/auth/sessions/consent?subject=asha&all=true` and confirm every token stops working.
4. List three services you use that still ask for another service's password (email clients with "app passwords" count). For each, describe what an OAuth-based replacement would change.

## What changed in your mental model?

Before: OAuth is "the login with Google button", and a valid token means a logged-in user. After: OAuth is a way to hand an application a narrow, revocable key instead of your password. The key says what a client may do at an API, not who is sitting at the keyboard. Login is a separate question, answered by OpenID Connect on top of the same machinery, and every "Sign in with…" feature that skips that layer is the Part C bug waiting to happen.

## Can you explain this to a teammate?

A teammate proposes letting a partner's server log in to your API with your users' usernames and passwords "because OAuth is a lot of work". Using Part A and Part B of the demo, explain in two minutes what goes wrong at the first partner breach, and what OAuth changes about scope, revocation and who sees the password.

## Red-team this design

> A fitness startup adds "Sign in with Photos". Its mobile app runs the OAuth flow against the photo service, receives an access token, and posts it to the startup's backend at `/api/login`. The backend calls `https://api.photos.example/me` with the token, reads the user ID from the response, and creates a session for that user. To import workout photos later, the backend also stores the access token in its database. "Since the photo service requires a password and MFA, our login is as strong as theirs."

What can go wrong?

> [!success]- Discussion
> - **Token substitution (Part C).** Any other app integrated with the photo service can collect users' tokens and present them to `/api/login`. The backend never checks that the token was issued to its own client. Use OpenID Connect and validate the ID token's `aud`, or at minimum check the token's client via introspection.
> - **No proof of presence or recency.** A token from yesterday logs the user in today. MFA at the photo service says nothing about who holds the token now.
> - **Strength is not inherited.** The startup's login is as strong as the weakest app that can obtain a token for the same user, not as strong as the photo service's MFA.
> - **Stored access tokens.** The database now holds bearer credentials for users' photos. They should be scoped narrowly, short-lived, and refreshed through a refresh token held server-side, with encryption at rest.
> - **Mobile app handles the token.** If the app is the OAuth client, it is a public client; the backend should verify which client the token came from. Better: the backend is the confidential client (BFF pattern, [[10 - Tokens vs Sessions]]).
> - **Better design:** OpenID Connect sign-in validated on the backend (issuer, audience, signature, nonce), a backend session for the startup, and a separately consented `photos.read` grant with tokens stored server-side.

## Common interview and system-design question

*"What problem does OAuth solve, and is it an authentication protocol?"* A strong answer tells the printing-service story from RFC 6749, names the four roles, and lists what password sharing breaks: stored passwords, broad access, all-or-nothing revocation, total compromise on breach. It explains the access token as a separate, scoped, revocable credential issued per client. Then it says clearly that OAuth is authorization, gives the token-substitution attack as the reason access tokens cannot prove login, and names OpenID Connect and the ID token's audience as the fix. Strong candidates mention that the authorization server *does* authenticate the user, but OAuth does not standardise telling the client about it, and that servers like Ory Hydra delegate that authentication to a separate login system.

## What to build next

Do exercise 2, then read [[02 - Roles, Clients and Client Authentication]]: the client role hides most of OAuth's real-world complexity, starting with the question of whether a client can keep a secret at all.

**Next:** [[02 - Roles, Clients and Client Authentication]]
