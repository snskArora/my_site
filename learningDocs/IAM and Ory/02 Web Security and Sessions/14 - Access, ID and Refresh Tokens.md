#iam-ory #web-security #hydra

# Access, ID and refresh tokens

> [!abstract] What you will learn
> - The three tokens an OAuth 2.0 and OpenID Connect login produces, what each one is for, and who is allowed to read it.
> - Why an ID token must never be sent to an API, and why a refresh token must never leave the client.
> - Opaque versus JSON Web Token (JWT) access tokens, and the JWT access token profile (RFC 9068).
> - What Hydra v26.2.0 actually issues in a real authorization code flow: every claim in the ID token and the access token, what introspection says about each token, and how refresh token rotation and reuse detection behave.
> - Why revoking a token family at the authorization server does not stop a resource server that validates JWTs locally.

## The problem

A user logs in through OpenID Connect and the client receives up to three tokens in one response. They look alike (two of them are often JWTs, all of them are long strings) and they are easy to mix up. Mixing them up is the source of a whole class of bugs: APIs that accept ID tokens, single-page apps that send refresh tokens to APIs, resource servers that read the user's identity from the wrong token. Each token has exactly one intended audience and one job.

## The three tokens

| | Access token | ID token | Refresh token |
|---|---|---|---|
| Defined by | OAuth 2.0 ([RFC 6749 §1.4](https://www.rfc-editor.org/rfc/rfc6749#section-1.4)) | OpenID Connect ([Core §2](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)) | OAuth 2.0 ([RFC 6749 §1.5](https://www.rfc-editor.org/rfc/rfc6749#section-1.5)) |
| Job | Authorises calls to an API | Tells the client who logged in, how and when | Gets new access (and ID) tokens without the user |
| Intended reader | The resource server (API) | The client (relying party) | The authorization server only |
| Client should read it? | No: "usually opaque to the client" | Yes: the client validates it | No |
| Format | Opaque or JWT, the server's choice | Always a JWT | Opaque in practice |
| Sent to | The API, as `Authorization: Bearer …` | Nowhere; the client consumes it | The token endpoint only |
| Typical lifetime | Minutes to an hour | Minutes to an hour (only matters at login) | Days to months |

The definitions are precise about readers. RFC 6749: "Access tokens are credentials used to access protected resources. An access token is a string representing an authorization issued to the client. The string is usually opaque to the client." For refresh tokens: "Refresh tokens are credentials used to obtain access tokens … Unlike access tokens, refresh tokens are intended for use only with authorization servers and are never sent to resource servers." OpenID Connect Core: "The ID Token is a security token that contains Claims about the Authentication of an End-User by an Authorization Server when using a Client", and its `aud` "MUST contain the OAuth 2.0 client_id of the Relying Party as an audience value" ([OpenID Connect Core 1.0 incorporating errata set 2](https://openid.net/specs/openid-connect-core-1_0.html)).

That last rule is why **an ID token is not an access token**. Its audience is the client, not the API. An API that accepts ID tokens accepts tokens issued to *any* client for that user, including ones it never trusted, and has no scopes to check. The client should use the ID token to learn who logged in and then keep its own session ([[10 - Tokens vs Sessions]]).

## ID token claims, briefly

[[02 - ID Tokens and Their Validation]] covers validation in full. The claims you will meet in every ID token:

| Claim | Meaning |
|---|---|
| `iss`, `sub` | Who issued it, and the stable user identifier at that issuer. The pair identifies the user; `sub` alone does not |
| `aud` | The client's `client_id` |
| `exp`, `iat` | Validity window |
| `auth_time` | When the user actually authenticated (not when the token was issued) |
| `nonce` | The value the client sent in the authorization request; checking it binds the token to that request ([[05 - state, nonce and PKCE - Who Protects Against What]]) |
| `amr`, `acr` | How the user authenticated (`pwd`, `otp`, …) and to what assurance level |
| `at_hash` | "the base64url encoding of the left-most half of the hash of the octets of the ASCII representation of the access_token value": binds the ID token to the access token issued with it |
| `sid` | The login session at the OpenID provider, used for logout ([[07 - Session Management and Logout in OIDC]]) |

## Opaque versus JWT access tokens

RFC 6749 leaves the format open: the token "may denote an identifier used to retrieve the authorization information or may self-contain the authorization information in a verifiable manner". The two options map onto the trade-offs of [[10 - Tokens vs Sessions]]:

- **Opaque**: a random reference. The resource server asks the authorization server about it through introspection ([RFC 7662](https://www.rfc-editor.org/rfc/rfc7662)). Revocation is immediate; the resource server needs network access to the authorization server, and the response can be cached briefly.
- **JWT**: self-contained and signed. The resource server validates locally with the issuer's public keys ([[12 - JWT Algorithms, Keys and JWKS]]). No call per request; no revocation until `exp`.

### The JWT access token profile (RFC 9068)

Before 2021 every vendor put different claims in JWT access tokens. [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068) standardises them:

- **Required claims** (§2.2): `iss`, `exp`, `aud`, `sub`, `client_id`, `iat` and `jti`.
- **Scopes** (§2.2.3): when the request asked for scopes, the token "SHOULD include a "scope" claim", a space-separated string.
- **Explicit type** (§2.1): JWT access tokens "MUST include this media type in the "typ" header parameter", with the value `at+jwt`. Resource servers (§4) "MUST verify that the "typ" header value is "at+jwt" or "application/at+jwt" and reject tokens carrying any other value." This is what stops an ID token, which is also a JWT signed by the same issuer, from being accepted as an access token.

## Seeing it: every token from a real Hydra login

The program below drives Hydra v26.2.0 through two runs.

- **Run 1, default configuration:** a `client_credentials` client gets an opaque access token, which is then introspected.
- **Run 2, `strategies.access_token: jwt`:** the same client-credentials request returns a JWT access token. Then a full authorization code flow with PKCE (Proof Key for Code Exchange) runs for Asha (`scope=openid offline_access reports:read`, with a `nonce`). A tiny login and consent app on port 9562 accepts both steps through Hydra's admin API and adds an `email` claim to the ID token. The program decodes all three tokens and introspects the ID token and the refresh token. It then waits three seconds, refreshes, replays the *old* refresh token, tries the new one, and checks the newest access token by introspection and by local JWT validation.

`hydra.yml` and `jwt.yml` (the second file is layered on top for run 2):

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 9560
  admin:
    host: 127.0.0.1
    port: 9561
urls:
  self:
    issuer: http://127.0.0.1:9560
  login: http://127.0.0.1:9562/login
  consent: http://127.0.0.1:9562/consent
secrets:
  system:
    - this-is-a-local-demo-secret-change-me
log:
  level: warn
```

```yaml
strategies:
  access_token: jwt
```

`main.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"strings"
	"time"
)

const (
	public = "http://127.0.0.1:9560"
	admin  = "http://127.0.0.1:9561/admin"
	app    = "http://127.0.0.1:9562"
	api    = "https://api.example.com"
)

var codeCh = make(chan string, 1)

func call(method, u string, body any, user, pass string) map[string]any {
	var rd io.Reader
	ct := "application/json"
	switch b := body.(type) {
	case url.Values:
		rd, ct = strings.NewReader(b.Encode()), "application/x-www-form-urlencoded"
	case nil:
	default:
		j, _ := json.Marshal(b)
		rd = bytes.NewReader(j)
	}
	req, _ := http.NewRequest(method, u, rd)
	req.Header.Set("Content-Type", ct)
	if user != "" {
		req.SetBasicAuth(url.QueryEscape(user), url.QueryEscape(pass))
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	out := map[string]any{}
	json.NewDecoder(resp.Body).Decode(&out)
	out["_status"] = resp.StatusCode
	return out
}

func short(s string) string {
	if len(s) > 40 {
		return s[:28] + "..." + s[len(s)-8:]
	}
	return s
}

func show(title string, v any) {
	if m, ok := v.(map[string]any); ok {
		if st, ok := m["_status"]; ok {
			title += fmt.Sprintf(" [HTTP %v]", st)
		}
		c := map[string]any{}
		for k, x := range m {
			if k == "_status" {
				continue
			}
			if s, ok := x.(string); ok && (strings.HasSuffix(k, "_token") || k == "token") {
				x = short(s)
			}
			c[k] = x
		}
		v = c
	}
	j, _ := json.MarshalIndent(v, "", "  ")
	fmt.Printf("== %s\n%s\n", title, j)
}

func part(jwt string, i int) map[string]any {
	b, _ := base64.RawURLEncoding.DecodeString(strings.Split(jwt, ".")[i])
	m := map[string]any{}
	json.Unmarshal(b, &m)
	return m
}

func localVerify(jwt string) string {
	keys := call("GET", public+"/.well-known/jwks.json", nil, "", "")["keys"].([]any)
	p := strings.Split(jwt, ".")
	sig, _ := base64.RawURLEncoding.DecodeString(p[2])
	sum := sha256.Sum256([]byte(p[0] + "." + p[1]))
	for _, k := range keys {
		k := k.(map[string]any)
		if k["kid"] != part(jwt, 0)["kid"] {
			continue
		}
		n, _ := base64.RawURLEncoding.DecodeString(k["n"].(string))
		e, _ := base64.RawURLEncoding.DecodeString(k["e"].(string))
		pub := &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
		if rsa.VerifyPKCS1v15(pub, crypto.SHA256, sum[:], sig) != nil {
			return "bad signature"
		}
		if exp := int64(part(jwt, 1)["exp"].(float64)); time.Now().Unix() >= exp {
			return "expired"
		}
		return "signature valid, not expired: ACCEPT"
	}
	return "unknown kid"
}

func loginAndConsent() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("login_challenge")
		res := call("PUT", admin+"/oauth2/auth/requests/login/accept?login_challenge="+ch,
			map[string]any{"subject": "asha", "amr": []string{"pwd"}}, "", "")
		http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
	})
	mux.HandleFunc("GET /consent", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("consent_challenge")
		req := call("GET", admin+"/oauth2/auth/requests/consent?consent_challenge="+ch, nil, "", "")
		res := call("PUT", admin+"/oauth2/auth/requests/consent/accept?consent_challenge="+ch, map[string]any{
			"grant_scope":                 req["requested_scope"],
			"grant_access_token_audience": req["requested_access_token_audience"],
			"session": map[string]any{
				"id_token": map[string]any{"email": "asha@example.com"},
			},
		}, "", "")
		http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
	})
	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		codeCh <- r.URL.Query().Get("code")
		fmt.Fprintln(w, "ok")
	})
	ln, err := net.Listen("tcp", "127.0.0.1:9562")
	if err != nil {
		log.Fatal(err)
	}
	go http.Serve(ln, mux)
}

func createClient(body map[string]any) (string, string) {
	c := call("POST", admin+"/clients", body, "", "")
	return c["client_id"].(string), c["client_secret"].(string)
}

func clientCredentials(mode string) {
	id, secret := createClient(map[string]any{
		"client_name": "reports-batch", "grant_types": []string{"client_credentials"},
		"scope": "reports:read", "audience": []string{api},
	})
	tok := call("POST", public+"/oauth2/token", url.Values{
		"grant_type": {"client_credentials"}, "scope": {"reports:read"}, "audience": {api},
	}, id, secret)
	show("client_credentials token response ("+mode+")", tok)
	at := tok["access_token"].(string)
	if mode == "opaque" {
		show("introspection of that access token (admin API)",
			call("POST", admin+"/oauth2/introspect", url.Values{"token": {at}}, "", ""))
		return
	}
	show("access token header", part(at, 0))
	show("access token claims", part(at, 1))
}

func authorizationCode() {
	id, secret := createClient(map[string]any{
		"client_name": "app-web", "grant_types": []string{"authorization_code", "refresh_token"},
		"response_types": []string{"code"}, "scope": "openid offline_access reports:read",
		"audience": []string{api}, "redirect_uris": []string{app + "/callback"},
	})
	vb := make([]byte, 32)
	rand.Read(vb)
	verifier := base64.RawURLEncoding.EncodeToString(vb)
	ch := sha256.Sum256([]byte(verifier))
	q := url.Values{
		"response_type": {"code"}, "client_id": {id}, "redirect_uri": {app + "/callback"},
		"scope": {"openid offline_access reports:read"}, "audience": {api},
		"state": {"af0ifjsldkj-state-123"}, "nonce": {"n-0S6_WzA2Mj-nonce-456"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(ch[:])}, "code_challenge_method": {"S256"},
	}
	jar, _ := cookiejar.New(nil)
	browser := &http.Client{Jar: jar}
	resp, err := browser.Get(public + "/oauth2/auth?" + q.Encode())
	if err != nil {
		log.Fatal(err)
	}
	resp.Body.Close()
	code := <-codeCh

	tok := call("POST", public+"/oauth2/token", url.Values{
		"grant_type": {"authorization_code"}, "code": {code},
		"redirect_uri": {app + "/callback"}, "code_verifier": {verifier},
	}, id, secret)
	show("authorization_code token response", tok)
	idt, at, rt := tok["id_token"].(string), tok["access_token"].(string), tok["refresh_token"].(string)
	show("ID token header", part(idt, 0))
	show("ID token claims", part(idt, 1))
	show("access token header", part(at, 0))
	show("access token claims", part(at, 1))

	in := func(t string) map[string]any {
		return call("POST", admin+"/oauth2/introspect", url.Values{"token": {t}}, "", "")
	}
	show("introspect the ID token as if it were an access token", in(idt))
	show("introspect the refresh token", in(rt))

	ref := func(t string) map[string]any {
		return call("POST", public+"/oauth2/token", url.Values{
			"grant_type": {"refresh_token"}, "refresh_token": {t},
		}, id, secret)
	}
	e1 := in(rt)["exp"]
	time.Sleep(3 * time.Second)
	tok2 := ref(rt)
	show("refresh_token grant response", tok2)
	idt2, at2, rt2 := tok2["id_token"].(string), tok2["access_token"].(string), tok2["refresh_token"].(string)
	c1, c2 := part(idt, 1), part(idt2, 1)
	fmt.Printf("== refreshed ID token vs original\nsub same: %v  aud same: %v  auth_time same: %v  iat %.0f -> %.0f  nonce in new: %v\n",
		c1["sub"] == c2["sub"], fmt.Sprint(c1["aud"]) == fmt.Sprint(c2["aud"]),
		c1["auth_time"] == c2["auth_time"], c1["iat"], c2["iat"], c2["nonce"])
	fmt.Printf("== refresh token exp: old %.0f (active now: %v), new %.0f\n", e1, in(rt)["active"], in(rt2)["exp"])

	show("replay the OLD refresh token", ref(rt))
	show("then try the NEW refresh token", ref(rt2))
	show("introspect the newest access token", in(at2))
	fmt.Printf("== local JWT validation of that same access token\n%s\n", localVerify(at2))
}

func main() {
	mode := os.Args[1]
	loginAndConsent()
	clientCredentials(mode)
	if mode == "jwt" {
		authorizationCode()
	}
}
```

> [!warning] Toy code
> The login and consent app accepts every request for `asha` without asking anyone, and token values are shortened in the output. A real login app authenticates the user ([[Lab 09 - Kratos as Hydra's Login and Consent Provider]]).

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
go build -o tokens . || exit 1
start() {
  $HYDRA serve all --dev --sqa-opt-out "$@" > hydra.log 2>&1 &
  PID=$!
  until curl -sf http://127.0.0.1:9560/health/ready > /dev/null; do sleep 0.2; done
}
$HYDRA version | head -1
echo "######## run 1: default config (strategies.access_token unset)"
start -c hydra.yml
./tokens opaque
kill $PID; wait $PID 2>/dev/null
echo "######## run 2: strategies.access_token: jwt"
start -c hydra.yml -c jwt.yml
./tokens jwt
kill $PID; wait $PID 2>/dev/null
```

Output (Hydra v26.2.0 built from source, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output apart from random identifiers, token values, hashes and timestamps):

```text
Version:    v26.2.0
######## run 1: default config (strategies.access_token unset)
== client_credentials token response (opaque) [HTTP 200]
{
  "access_token": "ory_at_jAuXdWcMx6EahISlZ8_Ju...xAxtqlMs",
  "expires_in": 3599,
  "scope": "reports:read",
  "token_type": "bearer"
}
== introspection of that access token (admin API) [HTTP 200]
{
  "active": true,
  "aud": [
    "https://api.example.com"
  ],
  "client_id": "5d8a0fbb-14c3-4ab7-b9f9-6cceb5ab37c5",
  "exp": 1795925074,
  "iat": 1795921474,
  "iss": "http://127.0.0.1:9560",
  "nbf": 1795921474,
  "scope": "reports:read",
  "sub": "5d8a0fbb-14c3-4ab7-b9f9-6cceb5ab37c5",
  "token_type": "Bearer",
  "token_use": "access_token"
}
######## run 2: strategies.access_token: jwt
== client_credentials token response (jwt) [HTTP 200]
{
  "access_token": "eyJhbGciOiJSUzI1NiIsImtpZCI6...vbJpnE3E",
  "expires_in": 3599,
  "scope": "reports:read",
  "token_type": "bearer"
}
== access token header
{
  "alg": "RS256",
  "kid": "afbbb27f-8b88-4e12-bf67-f943e43cf23d",
  "typ": "JWT"
}
== access token claims
{
  "aud": [
    "https://api.example.com"
  ],
  "client_id": "69c8eedd-ba2e-4592-9a9a-53d34680751f",
  "exp": 1795925075,
  "ext": {},
  "iat": 1795921475,
  "iss": "http://127.0.0.1:9560",
  "jti": "d13989d8-5f59-46d4-97df-1184f1829d88",
  "nbf": 1795921475,
  "scp": [
    "reports:read"
  ],
  "sub": "69c8eedd-ba2e-4592-9a9a-53d34680751f"
}
== authorization_code token response [HTTP 200]
{
  "access_token": "eyJhbGciOiJSUzI1NiIsImtpZCI6...IXXWMhe0",
  "expires_in": 3599,
  "id_token": "eyJhbGciOiJSUzI1NiIsImtpZCI6...M_Ylj7qg",
  "refresh_token": "ory_rt_XgRfe6ylsV8D24kfuunrl...CxzvJmLQ",
  "scope": "openid offline_access reports:read",
  "token_type": "bearer"
}
== ID token header
{
  "alg": "RS256",
  "kid": "ddf4fae8-1fa9-4d59-9a3a-8b172e66a7fe",
  "typ": "JWT"
}
== ID token claims
{
  "amr": [
    "pwd"
  ],
  "at_hash": "qSOnAbBke73tC-Ibhkj8KA",
  "aud": [
    "b9ecd5f7-3e45-474e-99f8-634c9752dd39"
  ],
  "auth_time": 1795921475,
  "email": "asha@example.com",
  "exp": 1795925076,
  "iat": 1795921476,
  "iss": "http://127.0.0.1:9560",
  "jti": "2130b247-8516-4a6a-b79d-df8f2cd54fc5",
  "nonce": "n-0S6_WzA2Mj-nonce-456",
  "rat": 1795921475,
  "sid": "51d9a0f3-b4ef-4b53-806a-e65048c090b5",
  "sub": "asha"
}
== access token header
{
  "alg": "RS256",
  "kid": "afbbb27f-8b88-4e12-bf67-f943e43cf23d",
  "typ": "JWT"
}
== access token claims
{
  "aud": [
    "https://api.example.com"
  ],
  "client_id": "b9ecd5f7-3e45-474e-99f8-634c9752dd39",
  "exp": 1795925076,
  "ext": {},
  "iat": 1795921476,
  "iss": "http://127.0.0.1:9560",
  "jti": "2150158d-0844-4578-9780-af37ba76c806",
  "nbf": 1795921476,
  "scp": [
    "openid",
    "offline_access",
    "reports:read"
  ],
  "sub": "asha"
}
== introspect the ID token as if it were an access token [HTTP 200]
{
  "active": false
}
== introspect the refresh token [HTTP 200]
{
  "active": true,
  "aud": [
    "https://api.example.com"
  ],
  "client_id": "b9ecd5f7-3e45-474e-99f8-634c9752dd39",
  "exp": 1798513476,
  "iat": 1795921476,
  "iss": "http://127.0.0.1:9560",
  "nbf": 1795921476,
  "scope": "openid offline_access reports:read",
  "sub": "asha",
  "token_type": "Bearer",
  "token_use": "refresh_token"
}
== refresh_token grant response [HTTP 200]
{
  "access_token": "eyJhbGciOiJSUzI1NiIsImtpZCI6...5IS7KJ3U",
  "expires_in": 3599,
  "id_token": "eyJhbGciOiJSUzI1NiIsImtpZCI6...vHeWVoKI",
  "refresh_token": "ory_rt_jpNg7zy-0h4F6e1nDEXdO...e-dJUhos",
  "scope": "openid offline_access reports:read",
  "token_type": "bearer"
}
== refreshed ID token vs original
sub same: true  aud same: true  auth_time same: true  iat 1795921476 -> 1795921479  nonce in new: n-0S6_WzA2Mj-nonce-456
== refresh token exp: old 1798513476 (active now: false), new 1798513479
== replay the OLD refresh token [HTTP 400]
{
  "error": "invalid_grant",
  "error_description": "The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. The refresh token was already used."
}
== then try the NEW refresh token [HTTP 400]
{
  "error": "invalid_grant",
  "error_description": "The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. The refresh token is malformed or not valid."
}
== introspect the newest access token [HTTP 200]
{
  "active": false
}
== local JWT validation of that same access token
signature valid, not expired: ACCEPT
```

### Reading the output

**Opaque access tokens (run 1).** The access token is `ory_at_` followed by random characters: it says nothing to whoever holds it. Introspection on the admin API returns everything a resource server needs: `active`, `aud`, `scope`, `sub`, `client_id`, `exp`, and `token_use: access_token`. For a client-credentials token, `sub` is the client's ID.

**JWT access tokens (run 2).** The same request now returns an `eyJ…` JWT whose claims mirror the introspection response, with `jti` added, and `scp` (a list) instead of `scope`. The header says `typ: JWT`. Compared with RFC 9068: all seven required claims are present, but `typ` is not `at+jwt` and the scopes are not in a `scope` string ([[11 - JWT Anatomy]] has the source references and the `strategies.jwt.scope_claim` setting).

**The ID token.**
- `aud` is the client's ID (`b9ecd5f7-…`), while the access token's `aud` is `https://api.example.com`. Same login, different intended readers.
- `nonce` echoes the request's value; `auth_time` records the login; `amr: ["pwd"]` came from the login app's accept call; `email` came from the consent app's `session.id_token`; `at_hash` binds it to the access token; `sid` identifies the Hydra login session. `rat` (requested at, the time the authorization request was made) is not a registered claim: Hydra's OAuth engine adds it (`RequestedAt` with JSON name `rat` in `fosite/token/jwt/claims_id_token.go`).
- The ID token and the access token are signed with different keys (`kid` `ddf4fae8-…` and `afbbb27f-…`), from Hydra's separate `hydra.openid.id-token` and `hydra.jwt.access-token` key sets.

**Introspecting the ID token returned `{"active": false}`.** Hydra's introspection only recognises access and refresh tokens it issued. A resource server that introspects therefore cannot be fooled into accepting an ID token. A resource server that validates JWTs locally, checking only the signature and expiry against Hydra's published key set (JWKS), could be, because the ID token is a valid signed JWT from the same issuer, and `typ: JWT` does not tell the two apart. The local validator must check `aud` against its own identifier.

**The refresh token** introspects as `token_use: refresh_token` with an expiry 30 days after issue (`exp − iat` = 2,592,000 seconds, the `ttl.refresh_token` default of 720h). It is only issued because the client asked for `offline_access` and has the `refresh_token` grant type.

**Refreshing.** The refresh returned a new access token, a new ID token and a **new refresh token**: Hydra rotates refresh tokens on every use, and the old one immediately introspected as inactive. The refreshed ID token kept `sub`, `aud` and `auth_time`, with a new `iat`, as OpenID Connect Core §12.2 requires. It also kept the original `nonce`. Core §12.2 says a refreshed ID token "SHOULD NOT have a nonce Claim, even when the ID Token issued at the time of the original authentication contained nonce; however, if it is present, its value MUST be the same", so Hydra's behaviour is permitted but not the recommended one. Clients must not treat the nonce check on a refreshed ID token as proof of a fresh request.

**The new refresh token's expiry moved forward** by the three seconds the program waited: each rotation starts a fresh 720h lifetime (`flow_refresh.go` sets the new refresh token's expiry to now plus the lifespan). A client that refreshes regularly can therefore keep a refresh-token chain alive indefinitely. Refresh grants never pass through the login app, so its `remember_for` does not bound them. Bound the total session length elsewhere: have the client force a new login after a maximum session age, deny refreshes past a cut-off from Hydra's token hook (`oauth2.token_hook` is called for every grant type, and a `403` answer denies the request, `oauth2/token_hook.go`), or revoke the consent session.

**Reuse detection.** Replaying the *old* refresh token failed with `invalid_grant` "The refresh token was already used." Then the *new* refresh token failed too ("malformed or not valid"), and the newest access token introspected as inactive. That is fosite's reuse handling (`handleRefreshTokenReuse` in `fosite/handler/oauth2/flow_refresh.go`): on reuse it revokes the refresh token and the access tokens of the whole grant, because, as the code comment puts it, the server "cannot determine whether the attacker or the legitimate client is trying to access". RFC 9700 requires refresh tokens for public clients to be either sender-constrained or rotated (§2.2.2); rotation with reuse detection is what Hydra provides ([[05 - Refresh Tokens and Rotation]]).

**The last line is the lesson of [[10 - Tokens vs Sessions]] again.** The newest access token was revoked at Hydra (introspection: inactive), but the local JWT validator said "signature valid, not expired: ACCEPT". Resource servers that validate JWT access tokens locally keep accepting a revoked token until its `exp`.

## Who trusts what

| Party | Reads | Must check | Must never |
|---|---|---|---|
| Client | ID token | `iss`, `aud` = own `client_id`, signature, `exp`, `nonce` (at login), `at_hash` if present | Parse the access token for user identity; send the ID token or refresh token to APIs |
| Resource server | Access token | Signature or introspection, `iss`, `aud` = itself, `exp`, scopes, `typ` if RFC 9068 | Accept ID tokens; assume a valid signature means not revoked |
| Authorization server | Refresh token | Client authentication, binding to the client, rotation and reuse | Accept a refresh token from a different client |

## How it looks in Ory

| Hydra v26.2.0 setting | Default | Notes |
|---|---|---|
| `strategies.access_token` | `opaque` | `jwt` makes access tokens JWTs; the schema itself warns "jwt is a bad idea" |
| `strategies.jwt.scope_claim` | `list` | `scp` array; `string` gives RFC 9068's `scope`; `both` emits both |
| `ttl.access_token` | `1h` | |
| `ttl.id_token` | `1h` | |
| `ttl.refresh_token` | `720h` | Restarts at each rotation |
| `oauth2.grant.refresh_token.rotation_grace_period` | `0s` | How long a used refresh token stays valid after rotation, to tolerate clients racing; the schema caps it at 5 minutes unless a reuse count is set |
| `oauth2.grant.refresh_token.rotation_grace_reuse_count` | `0` | How many times a refresh token may be reused within the grace period |

- Opaque tokens carry the prefixes `ory_at_` (access) and `ory_rt_` (refresh), which makes them easy to spot in logs and for secret scanners.
- Introspection is on the **admin** API (`POST /admin/oauth2/introspect`). Do not expose the admin port to resource servers you do not fully trust; put introspection behind your gateway or Oathkeeper.
- Revocation is `POST /oauth2/revoke` on the public API, authenticated as the client. Revoking a refresh token revokes the access tokens from the same grant ([RFC 7009](https://www.rfc-editor.org/rfc/rfc7009): it "will invalidate the actual token and, if applicable, other tokens based on the same authorization grant").
- Extra claims: your consent app adds ID token claims through `session.id_token` and access token claims through `session.access_token`. In JWT access tokens, those access token claims are placed under `ext` (while `oauth2.mirror_top_level_claims` is at its default `true`), and only names listed in `oauth2.allowed_top_level_claims` are also copied to the top level (`GetJWTClaims` in `oauth2/session.go`).

> [!danger] Production-critical
> Do not enable a refresh rotation grace period or reuse count without a concrete client bug that needs it: each one widens the window in which a stolen refresh token can be used without triggering reuse detection.

> [!question] Verify against current documentation
> Hydra's JWT access token `typ`, scope claim default, refresh token lifetime behaviour and nonce handling on refresh can change between releases. Re-run this demo against the version you deploy.

## In the homelab

If the capstone keeps tokens out of browsers ([[10 - Tokens vs Sessions]]), the three tokens appear in two places only. Grafana's OAuth login against Hydra: Grafana is the client and consumes the ID token (or calls userinfo) to create its own session. With `offline_access` and `use_refresh_token`, as [[09 - Grafana and Airflow via OIDC]] configures it, Grafana also holds a refresh token, server-side, to keep its OAuth access token current; leave `offline_access` out if you do not want that. Machine clients (backup jobs, CI): client-credentials access tokens, opaque by default, introspected at the gateway. Any homelab client that holds refresh tokens must be a confidential client keeping them server-side, as Grafana does.

## Failure modes

| Symptom | Likely cause |
|---|---|
| An API accepts tokens minted for an unrelated app | API accepts ID tokens, or does not check `aud` |
| `invalid_grant` "The refresh token was already used" and the user is logged out everywhere | Two tabs or two app instances refreshing with the same token, or a real token theft; reuse detection revoked the grant |
| Refreshing works for months without re-login | Refresh token lifetime restarts at each rotation; bound the session elsewhere |
| No refresh token in the token response | Client did not request `offline_access`, lacks the `refresh_token` grant type, or consent did not grant the scope |
| Revoked access token still works at some APIs | Those APIs validate JWTs locally |
| A strict JWT library rejects Hydra's access tokens | RFC 9068 `typ: at+jwt` check |
| The client reads user data from the access token and breaks when Hydra switches to opaque | The client parsed a token it was not meant to read |

## Debugging

- **Identify the token**: `ory_at_`, `ory_rt_` or `eyJ`. For a JWT, compare `aud` with the client ID (ID token) or the API identifier (access token).
- **Introspect everything Hydra issued**: `token_use` says whether it is an access or a refresh token; `active: false` for an ID token is expected.
- **For refresh failures**, read `error_description`: "already used" means reuse detection fired; "malformed or not valid" means the token was revoked or never existed.
- **Compare a refreshed ID token with the original**: `sub`, `aud`, `auth_time` must match.

## When to use which

| Need | Token |
|---|---|
| Show who is logged in, start a client session | ID token, validated once at login |
| Call an API on the user's behalf | Access token for that API's audience |
| Keep calling APIs after the access token expires | Refresh token, held by a confidential client or a backend-for-frontend (BFF), rotated |
| Machine-to-machine | Client-credentials access token; no refresh token needed (just ask again) |
| Instant revocation at APIs | Opaque access tokens with introspection |
| No network call from APIs | Short-lived JWT access tokens, validated fully including `aud` |

## Key takeaways

- Access tokens are for APIs, ID tokens are for clients, refresh tokens are for the authorization server. Each has exactly one intended reader.
- An ID token's `aud` is the client; APIs must never accept it. Hydra's introspection reports ID tokens as inactive, but local JWT validators must check `aud` themselves.
- Opaque access tokens give instant revocation through introspection; JWT access tokens give local validation and no revocation until `exp`.
- RFC 9068 requires `iss`, `exp`, `aud`, `sub`, `client_id`, `iat`, `jti` and `typ: at+jwt`. Hydra v26.2.0 includes the claims but uses `typ: JWT` and `scp`.
- Hydra rotates refresh tokens on every use, restarts their 720h lifetime each time, and on reuse revokes the whole grant.
- A refreshed ID token keeps `sub`, `aud` and `auth_time`; Hydra also keeps `nonce`, which the spec permits but discourages.

## Common misconceptions

- **"The ID token proves the user to the API."** It proves the login to the client.
- **"The client should decode the access token to get user info."** The access token is for the API and may be opaque. Use the ID token or the userinfo endpoint.
- **"Refresh tokens are just long-lived access tokens."** They are only ever presented to the authorization server, with client authentication, and are rotated.
- **"A refresh token expires 30 days after login."** In Hydra each rotation restarts the lifetime.
- **"Revoking the refresh token logs the user out of all APIs immediately."** Only APIs that introspect notice.

## Self-check questions

1. Who is the intended reader of each of the three tokens, and where in the specifications is this stated?
2. In the demo, how did the ID token's `aud` differ from the access token's, and why does that matter for an API?
3. Introspecting the ID token returned `active: false`. Why is that not enough to protect an API that validates JWTs locally?
4. Which RFC 9068 requirements does Hydra v26.2.0 meet, and which does it not?
5. Describe exactly what happened when the old refresh token was replayed, and why fosite revokes even the newest tokens.
6. Why could a regularly refreshing client stay logged in forever with Hydra's defaults, and how do you bound it?

> [!success]- Answers
> 1. Access token: the resource server (RFC 6749 §1.4, "usually opaque to the client"). ID token: the client (OIDC Core §2, `aud` "MUST contain the OAuth 2.0 client_id of the Relying Party"). Refresh token: the authorization server only (RFC 6749 §1.5, "never sent to resource servers").
> 2. The ID token's `aud` was the client's ID; the access token's was `https://api.example.com`. An API must only accept tokens whose `aud` is itself, so checking `aud` rejects ID tokens and tokens for other APIs.
> 3. A local validator never asks Hydra. The ID token is a valid JWT signed by the same issuer with a key from the same JWKS, and its `typ` is `JWT` like the access token's, so only an `aud` check (or an RFC 9068 `typ: at+jwt` check, if the issuer set it) tells them apart.
> 4. It includes all seven required claims (`iss`, `exp`, `aud`, `sub`, `client_id`, `iat`, `jti`). It does not set `typ: at+jwt`, and by default puts scopes in a `scp` array instead of a `scope` string.
> 5. Hydra rejected it with `invalid_grant` "The refresh token was already used", then revoked the refresh and access tokens of the whole grant: the new refresh token became invalid and the newest access token introspected inactive. Reuse means a token was copied, and the server cannot tell whether the legitimate client or an attacker presented it, so it invalidates everything.
> 6. Each rotation sets the new refresh token's expiry to now plus 720h, so a client that refreshes at least every 30 days never reaches an expiry. Refresh grants do not involve the login app, so bound it elsewhere: the client forces a new login after a maximum session age, Hydra's token hook denies refreshes past a cut-off, consent sessions are revoked, or tokens are revoked on events such as password change.

## Exercises

1. Add `strategies.jwt.scope_claim: string` to `jwt.yml`, rerun, and confirm the access token now carries a `scope` string.
2. Extend `localVerify` to check `aud` and `typ`, then feed it the ID token. Which check rejects it?
3. Compute `at_hash` yourself (SHA-256 of the access token, left half, base64url) and compare it with the ID token's value.
4. Set `oauth2.grant.refresh_token.rotation_grace_period: 30s`, rerun, and describe how the replay result changes.

## What changed in your mental model?

Before: the token response is a bundle of interchangeable credentials, and any JWT from the issuer proves the user. After: each token has one reader and one job. The ID token is a login receipt for the client, the access token is a ticket for one API, the refresh token is a renewal voucher only the authorization server accepts. Correct systems check audiences, rotate refresh tokens and treat reuse as theft, and still have to remember that locally validated JWT access tokens ignore revocation.

## Can you explain this to a teammate?

A teammate's API accepts "any valid JWT from our Hydra". Using the ID token and access token claims from the demo, explain in two minutes why that lets other applications' tokens in, and which two checks fix it.

## Red-team this design

> A single-page app sends the ID token to the backend API as `Authorization: Bearer`, because "it has the user's email". It also stores the refresh token in `localStorage` and refreshes from two browser tabs independently. The API validates any JWT signed by the issuer's JWKS and checks `exp`. Refresh tokens are configured with a 10-minute rotation grace period and unlimited reuse "to stop the tabs logging people out". Hydra issues JWT access tokens with a 1-hour lifetime.

What can go wrong?

> [!success]- Discussion
> - **ID token as bearer token:** any ID token for that user, minted for any client of the same issuer, is accepted. There are no scopes, and the API trusts claims meant for the client. Use access tokens with `aud` set to the API.
> - **API checks only signature and `exp`:** ID tokens, tokens for other APIs and revoked tokens all pass. Check `aud`, `iss` and scopes, and prefer introspection or short lifetimes.
> - **Refresh token in `localStorage`:** cross-site scripting (XSS) steals it, and with a long grace period and unlimited reuse, Mallory can refresh in parallel with the user without ever triggering reuse detection. Keep refresh tokens in a BFF.
> - **Two tabs refreshing independently:** the real fix is one place that refreshes (a BFF or a shared worker), not disabling reuse detection.
> - **One-hour JWT access tokens:** revocation reaches nobody for an hour. Shorten them or switch to opaque tokens.

## Common interview and system-design question

*"What is the difference between an access token, an ID token and a refresh token, and how should each be handled?"* A strong answer names each token's reader and job, explains why ID tokens must never authorise API calls (`aud` is the client), compares opaque and JWT access tokens (introspection and revocation versus local validation), cites RFC 9068's required claims and `at+jwt`, and covers refresh tokens: only at the token endpoint, held by confidential clients or a BFF, rotated with reuse detection. Strong candidates mention `at_hash`, the rules for refreshed ID tokens, and that locally validated JWT access tokens outlive revocation.

## What to build next

Do exercise 2 and keep the stricter validator; then read [[15 - API Keys and Service Credentials]], which covers the credentials that machines use when no user and no OAuth flow is involved.

**Next:** [[15 - API Keys and Service Credentials]]
