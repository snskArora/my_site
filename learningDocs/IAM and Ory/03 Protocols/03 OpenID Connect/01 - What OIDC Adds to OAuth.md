#iam-ory #protocols #hydra

# What OIDC adds to OAuth

> [!abstract] What you will learn
> - Why OAuth 2.0 on its own tells a client nothing reliable about who the user is, and why "log in with an access token" is an impersonation bug.
> - What OpenID Connect (OIDC) adds on top of OAuth: the `openid` scope, the ID token, the UserInfo endpoint, standard claims, `nonce`, and a family of companion specifications.
> - The vocabulary shift: OpenID Provider, Relying Party and End-User, and how they map onto OAuth's authorization server, client and resource owner.
> - The line between "the user logged in" (an ID token, for the client) and "the app may call an API" (an access token, for the API).
> - A captured run against real Ory Hydra v26.2.0: the same client with and without `openid`, and Mallory's app replaying Asha's tokens into another app.
> - How Hydra builds its ID tokens from your login and consent app, and one place where it answers more than the specification asks.

## The problem

OAuth 2.0 was designed for delegation. A client asks the authorization server for permission to call an API on a user's behalf, and gets an access token ([[01 - The Problem OAuth Solves]]). The access token answers one question: *may the holder call this API with these scopes?* It does not say who the user is, when they logged in, how, or which client the token was issued to. RFC 6749 is explicit that the access token "is usually opaque to the client" ([RFC 6749 §1.4](https://www.rfc-editor.org/rfc/rfc6749#section-1.4)).

Login is a different question: *who is this person, and did they just authenticate to me?* Around 2010 many sites answered it with OAuth anyway. They ran an OAuth flow, called the provider's "who am I" API (Facebook's `/me`, for example) with the access token, and logged in whoever came back. That works until someone hands your app an access token that was issued to a *different* app. RFC 6749 warns about this for public clients: "A resource owner may willingly delegate access to a resource by granting an access token to an attacker's malicious client … An attacker may then attempt to impersonate the resource owner by providing the access token to a legitimate public client" ([RFC 6749 §10.16](https://www.rfc-editor.org/rfc/rfc6749#section-10.16)). The access token carries no audience the client can check, so the client cannot tell its own tokens from someone else's.

OpenID Connect fixes this by adding a token that *is* meant for the client and says exactly who logged in, for whom, and when.

## What OpenID Connect is

The core specification describes itself in its first sentence: "OpenID Connect 1.0 is a simple identity layer on top of the OAuth 2.0 protocol. It enables Clients to verify the identity of the End-User based on the authentication performed by an Authorization Server, as well as to obtain basic profile information about the End-User in an interoperable and REST-like manner" ([OpenID Connect Core 1.0 incorporating errata set 2](https://openid.net/specs/openid-connect-core-1_0.html), 15 December 2023).

"On top of" is literal. An OIDC login *is* an OAuth authorization code flow with a few extra parameters and one extra token in the response. Everything you learned in [[03 - Authorization Code Flow with PKCE]] still applies: redirect URIs, `state`, PKCE (Proof Key for Code Exchange, a per-login secret that binds the code to the client instance that asked for it), client authentication at the token endpoint.

### New names for the same parties

| OAuth 2.0 role | OIDC name | Core's definition (§1.2) |
|---|---|---|
| Authorization server | **OpenID Provider (OP)** | "OAuth 2.0 Authorization Server that is capable of Authenticating the End-User and providing Claims to a Relying Party about the Authentication event and the End-User" |
| Client | **Relying Party (RP)** | "OAuth 2.0 Client application requiring End-User Authentication and Claims from an OpenID Provider" |
| Resource owner | **End-User** | "Human participant" |

A **claim** is a "piece of information asserted about an Entity" (§1.2): `sub`, `email`, `auth_time`. The OP is the *issuer* of claims; the RP *relies* on them, hence the name.

### What OIDC adds

| Addition | What it is | Where it is defined |
|---|---|---|
| `openid` scope | Turns an OAuth request into an OIDC request. "If the openid scope value is not present, the behavior is entirely unspecified" | Core §3.1.2.1 |
| **ID token** | A signed JWT (JSON Web Token) for the RP, with claims about the authentication event: issuer, subject, audience, expiry, `auth_time`, `nonce`, `acr`, `amr` | Core §2 |
| `nonce` | A per-login random value the RP sends and the OP copies into the ID token, so the RP can tell its ID token from a replayed one | Core §2, §3.1.2.1 |
| Authentication parameters | `prompt` (`none`, `login`, `consent`, `select_account`), `max_age`, `id_token_hint`, `login_hint`, `acr_values`, `display`, `ui_locales` | Core §3.1.2.1 |
| **UserInfo endpoint** | An OAuth-protected API on the OP that returns claims about the user | Core §5.3 |
| Standard claims and scopes | `profile`, `email`, `address`, `phone` scopes mapping to claims such as `name`, `email`, `email_verified` | Core §5.1, §5.4 |
| Subject identifier types | `public` (same `sub` for every RP) or `pairwise` (a different `sub` per RP, so RPs cannot correlate a user) | Core §8 |
| Discovery | A JSON document at `/.well-known/openid-configuration` listing endpoints, keys and capabilities | [OpenID Connect Discovery 1.0](https://openid.net/specs/openid-connect-discovery-1_0.html) |
| Logout | RP-initiated, front-channel and back-channel logout | Three separate specifications ([[07 - Session Management and Logout in OIDC]]) |

The rest of this sub-module takes these one at a time: ID token validation ([[02 - ID Tokens and Their Validation]]), discovery and keys ([[03 - Discovery, JWKS and Key Rotation]]), UserInfo and claims ([[04 - UserInfo, Claims and Scopes]]), the three anti-replay values ([[05 - state, nonce and PKCE - Who Protects Against What]]), SSO ([[06 - SSO Across Two Applications]]) and logout ([[07 - Session Management and Logout in OIDC]]).

## The line between "logged in" and "may call the API"

One OIDC login usually produces two tokens with two different readers. Mixing them up is the most common OIDC bug ([[14 - Access, ID and Refresh Tokens]] covers all three tokens in depth).

| | ID token | Access token |
|---|---|---|
| Answers | Who authenticated, to which RP, when and how | May the holder call this API with these scopes |
| Intended reader | The RP (the client) | The resource server (the API) |
| `aud` (audience) | The RP's `client_id`: Core §2 says it "MUST contain the OAuth 2.0 client_id of the Relying Party" | The API, or nothing at all |
| Format | Always a signed JWT | Opaque string or JWT, the server's choice |
| Sent to | Nowhere. The RP validates it and starts its own session | APIs, as `Authorization: Bearer …` |
| After login | Not needed again, except as `id_token_hint` for logout or silent re-checks | Used until it expires |

The ID token is a *receipt for a login*, addressed to one RP. The RP checks the receipt once and then runs its own session, usually a cookie ([[10 - Tokens vs Sessions]]). Core says so in the definition of `exp`: "The ID Token expiration time is unrelated the lifetime of the authenticated session between the RP and the OP" (§2).

## The flow, message by message

```mermaid
sequenceDiagram
    participant B as Browser (Asha)
    participant RP as app.example.com (RP)
    participant OP as auth.example.com (OP)
    B->>RP: GET /login
    RP-->>B: 302 to OP /oauth2/auth with scope=openid email, state, nonce, code_challenge
    B->>OP: GET /oauth2/auth?response_type=code&scope=openid%20email&...
    Note over B,OP: The OP authenticates Asha (password, passkey, existing session) and gets consent
    OP-->>B: 303 to app.example.com/callback?code=...&state=...
    B->>RP: GET /callback?code=...&state=...
    RP->>OP: POST /oauth2/token (code, code_verifier, client authentication)
    OP-->>RP: 200 access_token, id_token, expires_in, scope
    Note over RP: Validate the ID token: signature, iss, aud, exp, nonce. Then create a local session
    RP-->>B: 302 to /, Set-Cookie: session=...
    opt More profile claims
        RP->>OP: GET /userinfo with Authorization: Bearer access_token
        OP-->>RP: 200 sub, email, email_verified, ...
    end
```

Compared with plain OAuth, three things changed: `scope` contains `openid`, the request carries a `nonce`, and the token response contains an `id_token`. Core §3.1.3.3 requires it: "In addition to the response parameters specified by OAuth 2.0, the following parameters MUST be included in the response: id_token".

### Three flows, one recommended

Core §3 defines three ways to get an ID token, selected by `response_type`:

| `response_type` | Flow | Where tokens come from | Today |
|---|---|---|---|
| `code` | Authorization code | Token endpoint, server to server | Use this, with PKCE |
| `id_token`, `id_token token` | Implicit | Authorization endpoint, through the browser | Legacy; tokens pass through the browser and its history ([[11 - Legacy Grants - Implicit and Password]]) |
| `code id_token`, `code token`, `code id_token token` | Hybrid | Both | Rare; the older FAPI 1.0 Advanced banking profile used `code id_token`, FAPI (Financial-grade API) 2.0 uses the code flow with PAR (pushed authorization requests) and PKCE ([[06 - FAPI 2.0 Overview]]) |

Core's own table summarises why the code flow wins: with it, all tokens come from the token endpoint, tokens are "not revealed to User Agent", and the client "can be authenticated" (§3). The implicit flow fails all three. The OAuth security best current practice says clients "SHOULD NOT use the implicit grant (response type token) or other response types issuing access tokens in the authorization response" ([RFC 9700 §2.1.2](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.2)).

## What each party trusts

| Party | Trusts | Must check |
|---|---|---|
| RP | The OP's signing keys (from discovery) and the TLS connection to the token endpoint | That the ID token's `iss` is the expected OP, `aud` contains its own `client_id`, the signature, `exp`, and that `nonce` matches the value it stored before redirecting |
| OP | Its own authentication of the user, its client registry | Redirect URI exact match, client authentication, PKCE, that the code goes to the client it was issued to |
| End-User | That the login page is really the OP (address bar, passkey origin binding) | Which app is asking and for what (the consent screen) |
| API (resource server) | The access token, never the ID token | Audience and scopes of the access token |

## Seeing it: OAuth versus OIDC on Hydra

The program below drives a real Hydra v26.2.0. A small Go server plays Hydra's login and consent app: Hydra redirects the browser to it, and it accepts the login and consent through Hydra's admin API (the full mechanism is [[03 - The Login and Consent Challenge Flow]]). The program then:

1. Runs an authorization code flow with PKCE and `scope=reports:read`: plain OAuth.
2. Runs the same flow with `scope=openid email reports:read`: OIDC.
3. Plays Mallory: Asha also logs in to Mallory's quiz app, a second registered client. Mallory hands the quiz app's tokens to `app-web`, once as "log in with this access token" and once as "log in with this ID token".

`hydra.yml` (memory database, plain HTTP on loopback, development mode):

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 20400
  admin:
    host: 127.0.0.1
    port: 20401
urls:
  self:
    issuer: http://127.0.0.1:20400
  login: http://127.0.0.1:20402/login
  consent: http://127.0.0.1:20402/consent
secrets:
  system:
    - this-is-a-local-demo-secret-change-me
log:
  level: warn
```

The heart of `main.go` (Go 1.27.4, standard library only; the helpers `call`, `show` and `claims` send JSON or form requests, print shortened JSON, and base64url-decode a JWT segment; full source in `demos/03-protocols/03-01-what-oidc-adds/`):

```go
func loginAndConsent() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("login_challenge")
		_, lr := call("GET", admin+"/oauth2/auth/requests/login?login_challenge="+ch, nil, "", "", "")
		fmt.Printf("-- login app: Hydra asks who the user is (requested_scope=%v, skip=%v)\n", lr["requested_scope"], lr["skip"])
		_, res := call("PUT", admin+"/oauth2/auth/requests/login/accept?login_challenge="+ch,
			map[string]any{"subject": "asha", "amr": []string{"pwd"}, "acr": "urn:example:pwd"}, "", "", "")
		http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
	})
	mux.HandleFunc("GET /consent", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("consent_challenge")
		_, req := call("GET", admin+"/oauth2/auth/requests/consent?consent_challenge="+ch, nil, "", "", "")
		scopes := []string{}
		for _, s := range req["requested_scope"].([]any) {
			scopes = append(scopes, s.(string))
		}
		idt := map[string]any{}
		if slices.Contains(scopes, "email") {
			idt["email"], idt["email_verified"] = "asha@example.com", true
		}
		_, res := call("PUT", admin+"/oauth2/auth/requests/consent/accept?consent_challenge="+ch, map[string]any{
			"grant_scope": scopes, "session": map[string]any{"id_token": idt},
		}, "", "", "")
		http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
	})
	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		codeCh <- r.URL.Query()
		fmt.Fprintln(w, "ok")
	})
	ln, err := net.Listen("tcp", "127.0.0.1:20402")
	if err != nil {
		log.Fatal(err)
	}
	go http.Serve(ln, mux)
}

// login runs one authorization code flow with PKCE in a fresh cookie jar and returns the token response.
func login(id, secret, scope string) map[string]any {
	vb := make([]byte, 32)
	rand.Read(vb)
	verifier := base64.RawURLEncoding.EncodeToString(vb)
	ch := sha256.Sum256([]byte(verifier))
	q := url.Values{
		"response_type": {"code"}, "client_id": {id}, "redirect_uri": {callback},
		"scope": {scope}, "state": {"state-0123456789"}, "nonce": {"nonce-n-0S6_WzA2Mj"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(ch[:])}, "code_challenge_method": {"S256"},
	}
	jar, _ := cookiejar.New(nil)
	browser := &http.Client{Jar: jar}
	resp, err := browser.Get(public + "/oauth2/auth?" + q.Encode())
	if err != nil {
		log.Fatal(err)
	}
	resp.Body.Close()
	cb := <-codeCh
	if cb.Get("error") != "" {
		log.Fatalf("authorization error: %v", cb)
	}
	_, tok := call("POST", public+"/oauth2/token", url.Values{
		"grant_type": {"authorization_code"}, "code": {cb.Get("code")},
		"redirect_uri": {callback}, "code_verifier": {verifier},
	}, id, secret, "")
	return tok
}

// verifyIDToken is deliberately minimal: signature, iss and aud. Chapter 02 does the full list.
func verifyIDToken(idt, clientID string) string {
	p := strings.Split(idt, ".")
	sig, _ := base64.RawURLEncoding.DecodeString(p[2])
	sum := sha256.Sum256([]byte(p[0] + "." + p[1]))
	_, jwks := call("GET", public+"/.well-known/jwks.json", nil, "", "", "")
	ok := false
	for _, k := range jwks["keys"].([]any) {
		k := k.(map[string]any)
		if k["kid"] != claims(idt, 0)["kid"] {
			continue
		}
		n, _ := base64.RawURLEncoding.DecodeString(k["n"].(string))
		e, _ := base64.RawURLEncoding.DecodeString(k["e"].(string))
		pub := &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
		ok = rsa.VerifyPKCS1v15(pub, crypto.SHA256, sum[:], sig) == nil
	}
	if !ok {
		return "REJECT: bad signature"
	}
	c := claims(idt, 1)
	if c["iss"] != public {
		return "REJECT: wrong issuer"
	}
	if !slices.Contains(c["aud"].([]any), any(clientID)) {
		return fmt.Sprintf("REJECT: aud %v does not contain this app's client_id", c["aud"])
	}
	return fmt.Sprintf("ACCEPT: logged in as sub=%v", c["sub"])
}

func newClient(name string) (string, string) {
	_, c := call("POST", admin+"/clients", map[string]any{
		"client_name": name, "grant_types": []string{"authorization_code"},
		"response_types": []string{"code"}, "scope": "openid email reports:read",
		"redirect_uris": []string{callback},
	}, "", "", "")
	return c["client_id"].(string), c["client_secret"].(string)
}

func main() {
	loginAndConsent()
	id, secret := newClient("app-web")
	fmt.Printf("app-web client_id = %s\n", id)

	fmt.Println("################ 1. Plain OAuth 2.0: scope=reports:read")
	tok := login(id, secret, "reports:read")
	show("token response", tok)
	at := tok["access_token"].(string)
	st, ui := call("GET", public+"/userinfo", nil, "", "", at)
	show(fmt.Sprintf("GET /userinfo with that access token [HTTP %d]", st), ui)
	_, in := call("POST", admin+"/oauth2/introspect", url.Values{"token": {at}}, "", "", "")
	show("admin introspection of that access token (what an API learns)", in)

	fmt.Println("################ 2. OpenID Connect: scope=openid email reports:read")
	tok = login(id, secret, "openid email reports:read")
	show("token response", tok)
	idt := tok["id_token"].(string)
	show("ID token header", claims(idt, 0))
	show("ID token claims", claims(idt, 1))
	st, ui = call("GET", public+"/userinfo", nil, "", "", tok["access_token"].(string))
	show(fmt.Sprintf("GET /userinfo with the new access token [HTTP %d]", st), ui)
	fmt.Printf("== app-web checks its own ID token: %s\n", verifyIDToken(idt, id))

	fmt.Println("################ 3. Mallory's quiz app replays Asha's tokens into app-web")
	qid, qsecret := newClient("mallory-quiz")
	fmt.Printf("mallory-quiz client_id = %s\n", qid)
	qtok := login(qid, qsecret, "openid email")
	st, ui = call("GET", public+"/userinfo", nil, "", "", qtok["access_token"].(string))
	fmt.Printf("== app-web, 'log in with an access token' (calls /userinfo): HTTP %d, would log in as sub=%v\n", st, ui["sub"])
	fmt.Printf("== app-web, 'log in with an ID token' (validates it): %s\n", verifyIDToken(qtok["id_token"].(string), id))
}
```

> [!warning] Toy code
> The login app accepts everyone as Asha without a password, and `verifyIDToken` checks only three things. [[02 - ID Tokens and Their Validation]] builds the complete validator.

`run.sh` starts Hydra, waits for `/health/ready`, runs the program and stops Hydra:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
export TZ=UTC
HYDRA=${ORY_BIN:-../../bin}/hydra
go build -o demo . || exit 1
$HYDRA version | head -1
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > hydra.log 2>&1 &
PID=$!
until curl -sf http://127.0.0.1:20400/health/ready > /dev/null; do sleep 0.2; done
./demo
kill $PID; wait $PID 2>/dev/null
rm -f demo
```

Output (Ory Hydra v26.2.0 built from source with SQLite support, Go 1.27.4, captured 2026-11-29; two consecutive runs were identical apart from client IDs, token values, `jti`, `sid`, `kid`, `at_hash` and timestamps, which are random or time-based):

```text
Version:    v26.2.0
app-web client_id = 56694767-dcf6-49ce-a345-78899c907782
################ 1. Plain OAuth 2.0: scope=reports:read
-- login app: Hydra asks who the user is (requested_scope=[reports:read], skip=false)
== token response
{
  "access_token": "ory_at_N0SeoW15kLDqTNRc5...cBxV08",
  "expires_in": 3599,
  "scope": "reports:read",
  "token_type": "bearer"
}
== GET /userinfo with that access token [HTTP 200]
{
  "acr": "urn:example:pwd",
  "amr": [
    "pwd"
  ],
  "aud": [
    "56694767-dcf6-49ce-a345-78899c907782"
  ],
  "auth_time": 1795922636,
  "iat": 1795922637,
  "iss": "http://127.0.0.1:20400",
  "rat": 1795922636,
  "sub": "asha"
}
== admin introspection of that access token (what an API learns)
{
  "active": true,
  "aud": [],
  "client_id": "56694767-dcf6-49ce-a345-78899c907782",
  "exp": 1795926237,
  "iat": 1795922637,
  "iss": "http://127.0.0.1:20400",
  "nbf": 1795922637,
  "scope": "reports:read",
  "sub": "asha",
  "token_type": "Bearer",
  "token_use": "access_token"
}
################ 2. OpenID Connect: scope=openid email reports:read
-- login app: Hydra asks who the user is (requested_scope=[openid email reports:read], skip=false)
== token response
{
  "access_token": "ory_at_pfTVlEkp377I6HVXZ...mYUuCw",
  "expires_in": 3599,
  "id_token": "eyJhbGciOiJSUzI1NiIsImtp...bRVx-w",
  "scope": "openid email reports:read",
  "token_type": "bearer"
}
== ID token header
{
  "alg": "RS256",
  "kid": "43ca116d-495d-42f0-a320-bdb3d7df9ca4",
  "typ": "JWT"
}
== ID token claims
{
  "acr": "urn:example:pwd",
  "amr": [
    "pwd"
  ],
  "at_hash": "TIVTJ2mAGGfrQZqrW-dKfg",
  "aud": [
    "56694767-dcf6-49ce-a345-78899c907782"
  ],
  "auth_time": 1795922637,
  "email": "asha@example.com",
  "email_verified": true,
  "exp": 1795926237,
  "iat": 1795922637,
  "iss": "http://127.0.0.1:20400",
  "jti": "66ff540c-66cb-4e5b-b242-6453569f3eb1",
  "nonce": "nonce-n-0S6_WzA2Mj",
  "rat": 1795922637,
  "sid": "24aa1ac6-7258-4bba-a17f-ee2d0c300835",
  "sub": "asha"
}
== GET /userinfo with the new access token [HTTP 200]
{
  "acr": "urn:example:pwd",
  "amr": [
    "pwd"
  ],
  "aud": [
    "56694767-dcf6-49ce-a345-78899c907782"
  ],
  "auth_time": 1795922637,
  "email": "asha@example.com",
  "email_verified": true,
  "iat": 1795922637,
  "iss": "http://127.0.0.1:20400",
  "rat": 1795922637,
  "sub": "asha"
}
== app-web checks its own ID token: ACCEPT: logged in as sub=asha
################ 3. Mallory's quiz app replays Asha's tokens into app-web
mallory-quiz client_id = f12e328a-2d24-4d21-b75e-4f1244f21f5f
-- login app: Hydra asks who the user is (requested_scope=[openid email], skip=false)
== app-web, 'log in with an access token' (calls /userinfo): HTTP 200, would log in as sub=asha
== app-web, 'log in with an ID token' (validates it): REJECT: aud [f12e328a-2d24-4d21-b75e-4f1244f21f5f] does not contain this app's client_id
```

### Reading the output

- **Part 1: Hydra authenticated Asha even in plain OAuth.** The login app was asked "who is the user?" in both flows. Authentication happens at the OP either way; the difference is what the *client* is told. The plain OAuth token response contains only an opaque `ory_at_…` access token: the client learns nothing about the user from it.
- **Part 1: Hydra's UserInfo endpoint still answered.** With a token from a request *without* `openid`, `GET /userinfo` returned `200` with `sub`, `auth_time`, `acr` and `amr`. Core leaves non-OIDC requests "entirely unspecified" (§3.1.2.1) and describes UserInfo as used "using an Access Token obtained through OpenID Connect Authentication" (§5.3). Hydra's handler (`getOidcUserInfo` in `oauth2/handler.go` at v26.2.0) introspects the token as an access token and returns the stored ID token claims without checking for the `openid` scope. This is what makes part 3's first attack work so smoothly.
- **Part 1: introspection is for the API.** It tells a resource server that the token is active, for which client, with which scopes, and `sub: asha`. It says nothing about when or how Asha authenticated, and it lives on Hydra's admin port, which clients should not reach.
- **Part 2: the ID token.** `aud` is `app-web`'s client ID. `nonce` echoes the request. `auth_time` records the login, `acr` and `amr` came from the login app's accept call, `email` and `email_verified` came from the consent app's `session.id_token`, `at_hash` binds the ID token to the access token issued with it, and `sid` names Hydra's login session (used for logout in [[07 - Session Management and Logout in OIDC]]). `rat` (requested at) is not a registered claim; Hydra's OAuth library adds it.
- **Part 2: UserInfo returns the same claims minus the protocol ones.** Hydra removes `nonce`, `at_hash`, `c_hash`, `exp`, `sid` and `jti` and returns the rest. [[04 - UserInfo, Claims and Scopes]] looks at this in detail.
- **Part 3, the point of the chapter.** Mallory's quiz app received perfectly valid tokens for Asha. An app that logs users in by calling UserInfo with *any* access token it is handed logs Mallory in as Asha (`HTTP 200, would log in as sub=asha`). An app that requires an ID token and checks its audience rejects the quiz app's ID token, because its `aud` is the quiz app's client ID. This is the `aud` check that OAuth access tokens lack and OIDC ID tokens have. Core §16.11 calls the general class "token substitution" and names the ID token's `iss`, `sub`, `aud`, `at_hash` and `c_hash` claims as the means to detect it.

> [!info] Standard versus implementation
> Hydra's UserInfo response here includes `aud`, `iat`, `iss` and `rat`. Core §5.3.2 requires `iss` and `aud` only when the response is *signed*; for a plain JSON response it requires `sub` and permits other claims. Do not write RP code that depends on these extra members being present at other providers.

## How it looks in Ory

**Hydra is the OpenID Provider; Kratos is not.** Ory Hydra implements the OP side of OIDC and OAuth, with no user database of its own ([[01 - What Hydra Is]]). Ory Kratos manages identities and sessions and acts as an OIDC *Relying Party* when it federates to GitHub or Google ([[07 - Social Sign-In and Account Linking]]). When your applications need "Log in with your company account" against your own stack, Hydra is the OP and Kratos is its login and consent provider ([[09 - Hydra and Kratos Together]]).

**Where each ID token claim comes from in Hydra v26.2.0** (`updateSessionWithRequest` in `oauth2/handler.go`):

| Claim | Source |
|---|---|
| `iss` | `urls.self.issuer` |
| `sub` | The `subject` your login app passed to `PUT /admin/oauth2/auth/requests/login/accept`, or its pairwise form if the client uses `subject_type: pairwise` |
| `aud` | The client's ID, always a one-element array |
| `auth_time` | When the login was accepted (or the original time, if Hydra skipped the login screen because of an existing session) |
| `acr`, `amr` | The `acr` and `amr` fields of the login accept call |
| `nonce` | The authorization request's `nonce`, unchanged |
| `sid` | Hydra's login session ID |
| `at_hash`, `exp`, `iat`, `jti`, `rat` | Added by Hydra's token strategy |
| Everything else (`email`, `name`, …) | The `session.id_token` object of `PUT /admin/oauth2/auth/requests/consent/accept` |

| Setting (v26.2.0 `.schema/config.schema.json`) | Default | Notes |
|---|---|---|
| `urls.self.issuer` | (required in practice) | Becomes `iss` and the discovery `issuer`. Must be `https` outside `--dev` |
| `ttl.id_token` | `1h` | Per-client overrides through `PUT /admin/clients/{id}/lifespans` |
| `webfinger.oidc_discovery.supported_scope` | `[]` | Hydra always adds `offline_access`, `offline` and `openid` |
| ID token signing key set | `hydra.openid.id-token`, RS256 | Generated on first use; rotation in [[03 - Discovery, JWKS and Key Rotation]] |

> [!warning] Trap: Hydra does not decide which claims a scope releases
> Hydra copies whatever your consent app puts into `session.id_token` into the ID token and the UserInfo response. If your consent app adds `email` regardless of the granted scopes, every client gets it. Mapping scopes to claims is your consent app's job ([[04 - UserInfo, Claims and Scopes]]).

> [!question] Verify against current documentation
> The UserInfo behaviour for tokens without `openid`, the extra UserInfo members and the `rat` claim are observations of Hydra v26.2.0. Re-run `demos/03-protocols/03-01-what-oidc-adds/run.sh` against the version you deploy.

## In the homelab

Grafana at `grafana.lab.sanskararora.in` currently logs users in with its own admin password (the `grafana.ini` block in `apps/homelab/monitoring/grafana/grafana.yaml` has no OAuth section). In the capstone it becomes an OIDC Relying Party of Hydra through Grafana's generic OAuth integration, which, according to Grafana's documentation, recommends `openid profile email` as scopes for OIDC providers and requires an email for every user ([Grafana generic OAuth](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/generic-oauth/), read 2026-11-29). Grafana then keeps its own session cookie, which is exactly the "ID token once, local session afterwards" model of this chapter.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Token response has no `id_token` | `openid` missing from `scope`, or the client is not allowed to request `openid` |
| Users can log in to your app with tokens from another app | Login based on an access token plus UserInfo, with no ID token `aud` check |
| APIs accept ID tokens | The API validates "any JWT signed by the OP" instead of checking the access token's audience ([[13 - JWT Validation and Attacks]]) |
| Users are logged out of your app after exactly one hour | The app ties its session to the ID token's `exp` instead of running its own session |
| Two users merged into one account | The app keys users on `email` instead of `iss` plus `sub` (Core §5.7, [[02 - ID Tokens and Their Validation]]) |
| Login works with one provider and breaks with another | The code assumes provider-specific extras (such as Hydra's `rat` or UserInfo `aud`) |

## Debugging

- **Decode the ID token** and read `iss`, `aud`, `sub`, `nonce`, `auth_time` before anything else ([[11 - JWT Anatomy]]).
- **Check the scope that was granted**, not the one requested: the token response's `scope` shows what the OP actually granted.
- **Look at the login request your login app receives**: `GET /admin/oauth2/auth/requests/login?login_challenge=…` shows `requested_scope`, `client`, `skip` and `oidc_context` (`login_hint`, `acr_values`, `ui_locales`, `display`, `id_token_hint_claims`).
- **Compare ID token and UserInfo `sub`**: they must be identical (Core §5.3.2); a mismatch means token substitution or a bug.

## When to use OIDC

| Situation | Use |
|---|---|
| Your app needs to know who the user is | OIDC authorization code flow with PKCE; validate the ID token; then your own session |
| Your app needs to call an API on the user's behalf, and does not care who they are | Plain OAuth 2.0 |
| Both | OIDC: one flow returns the ID token for you and the access token for the API |
| A service calls another service with no user | OAuth client credentials ([[06 - Client Credentials]]); OIDC adds nothing |
| An enterprise customer only offers SAML | SAML 2.0, or a bridge such as Ory Polis that exposes SAML as OAuth ([[10 - SAML vs OIDC]]) |
| Login across your own subdomains with one identity system | A shared session (Kratos) may be simpler than OIDC between your own apps ([[10 - SSO Concepts]]) |

## Key takeaways

- OAuth 2.0 delegates access; it does not authenticate users to clients. An access token has no audience a client can check.
- OIDC is OAuth plus the `openid` scope, a `nonce`, the ID token, UserInfo, standard claims and discovery.
- The ID token is a receipt for one login, addressed to one RP. The RP validates it once and runs its own session.
- The access token is for APIs. Never accept it as proof of login, and never send the ID token to an API.
- Use the authorization code flow with PKCE; implicit and hybrid flows expose tokens to the browser.
- In Ory, Hydra is the OP. Your login app supplies `sub`, `acr` and `amr`; your consent app supplies every other claim.

## Common misconceptions

- **"OAuth is an authentication protocol."** It is a delegation protocol. Authentication happens at the authorization server, but plain OAuth does not tell the client who authenticated.
- **"If UserInfo returns a `sub`, the user logged in to my app."** UserInfo returns the owner of whatever token you send it, including tokens issued to other apps.
- **"The ID token is a session token."** Its `exp` is "unrelated" to the RP session (Core §2). The RP's own session decides how long Asha stays logged in.
- **"OIDC replaces OAuth."** It is built on OAuth. Every OIDC login is an OAuth flow.
- **"Kratos is an OpenID Provider."** In the open-source stack, Hydra is the OP; Kratos is an identity and session system that can be an RP of other providers.

## Self-check questions

1. What exactly does a plain OAuth access token fail to tell a client, and why does that enable impersonation?
2. Name the three things that change in an authorization code flow when it becomes an OIDC flow.
3. In the demo's part 1, Hydra's login app was asked who the user was. Why is the plain OAuth flow still not "login" for `app-web`?
4. Why did `app-web` reject the quiz app's ID token but would have accepted the quiz app's access token through UserInfo?
5. Which claims in Hydra's ID token come from the login accept call, and which from the consent accept call?
6. Why is the implicit flow discouraged even though Core defines it?

> [!success]- Answers
> 1. Who the user is, when and how they authenticated, and which client the token was issued to. Without an audience, a client cannot tell its own tokens from tokens issued to another client, so an attacker who obtained a token through their own client can present it to yours and be treated as the victim (RFC 6749 §10.16).
> 2. `scope` contains `openid`, the request carries a `nonce` (optional in the code flow per Core §3.1.2.1 but good practice, since RFC 9700 §4.5.3.2 counts it as a code injection defence; required in the implicit flow), and the token response contains an `id_token`.
> 3. Hydra authenticated Asha, but it told `app-web` nothing about it: the response held only an opaque access token meant for an API. `app-web` has no verifiable statement, addressed to it, that Asha just logged in.
> 4. The ID token's `aud` is the client it was issued to, so `app-web` saw the quiz app's client ID and refused. UserInfo answers for any valid access token, regardless of which client it was issued to, so nothing in that path ties the token to `app-web`.
> 5. From the login accept call: `sub` (the `subject`), `acr` and `amr`, plus `auth_time` (when the login was accepted). From the consent accept call: everything in `session.id_token`, such as `email` and `email_verified`.
> 6. Tokens are returned through the browser (URL fragment or form post), where history, logs, extensions and injected scripts can see them; the client cannot be authenticated; there are no refresh tokens. Core's own comparison table and RFC 9700 §2.1.2 both point to the code flow.

## Exercises

1. Run the demo, then change the consent app to put `email` into `session.id_token` even when `email` is not in the requested scopes. Request `scope=openid` and observe what the ID token and UserInfo return. Who is responsible for the leak?
2. Modify part 3 so `app-web` checks the UserInfo response's `aud` member before logging the user in. Does that close the hole at Hydra? Would it at an OP that does not include `aud` in UserInfo?
3. Draw the sequence diagram for the same login using `response_type=id_token` (implicit). Mark every place a token passes through the browser.
4. Read the login request JSON your login app receives (`GET /admin/oauth2/auth/requests/login`). Which OIDC parameters from the authorization request does Hydra pass through in `oidc_context`?

## What changed in your mental model?

Before: OAuth and OpenID Connect are two names for "the login with Google thing". After: OAuth hands out access to APIs and never promises the client anything about who the user is; OIDC adds one artifact, the ID token, that is addressed to the client and says who logged in, when and how. Everything else in OIDC (nonce, discovery, UserInfo, logout) exists to make that receipt trustworthy and useful. Login is checking the receipt and starting your own session.

## Can you explain this to a teammate?

A teammate's mobile app sends the Google access token to the backend, which calls Google's UserInfo and logs the user in. Using part 3 of the demo, explain in two minutes what Mallory can do with a quiz app of her own, and what the backend should verify instead.

## Red-team this design

> A single-page app on `app.example.com` runs the implicit flow with `response_type=token` against `auth.example.com` and stores the access token in `localStorage`. To show the user's name, it calls `/userinfo`. The backend API trusts the `sub` from a `/userinfo` call it makes with the bearer token it receives from the browser, and creates accounts keyed on the returned `email`.

What can go wrong?

> [!success]- Discussion
> - **No ID token at all:** the app never receives a statement addressed to it, so any access token issued to any client for that user logs the user in (RFC 6749 §10.16, part 3 of the demo).
> - **Implicit flow:** the access token travels in the URL fragment and lands in browser storage; RFC 9700 §2.1.2 says not to use it.
> - **`localStorage`:** any cross-site scripting bug steals the token ([[07 - XSS, Clickjacking and CSP]], [[10 - Tokens vs Sessions]]).
> - **Backend trusts UserInfo's `sub` for any presented token:** the same substitution problem, now on the server side.
> - **Accounts keyed on `email`:** Core §5.7 says `email` "MUST NOT be used as unique identifiers"; key on `iss` plus `sub`.
> - **Better design:** authorization code flow with PKCE run by a backend for frontend (BFF), ID token validated by the backend (signature, `iss`, `aud`, `exp`, `nonce`), a local cookie session, accounts keyed on `iss` plus `sub`, and access tokens kept server-side.

## Common interview and system-design question

*"What is the difference between OAuth 2.0 and OpenID Connect?"* A strong answer says OAuth is delegated authorization: a client gets an access token for an API, and the token is not meant for the client to read. OIDC is an identity layer on top: the `openid` scope adds an ID token, a signed JWT addressed to the client (`aud` = `client_id`) with `iss`, `sub`, `auth_time`, `nonce`, `acr` and `amr`. It explains why "login with an access token" is an impersonation bug (no audience), mentions UserInfo, discovery and standard claims, recommends the code flow with PKCE, and closes with "validate the ID token once, then run your own session". Strong candidates add that `iss` plus `sub`, not `email`, identifies a user.

## What to build next

Do exercise 1 and see for yourself that the OP does not stop over-sharing claims. Then read [[02 - ID Tokens and Their Validation]], which turns the three-line `verifyIDToken` into the full validation the specification requires.

**Next:** [[02 - ID Tokens and Their Validation]]
