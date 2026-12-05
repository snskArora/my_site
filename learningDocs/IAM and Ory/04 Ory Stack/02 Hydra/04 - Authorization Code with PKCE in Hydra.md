#iam-ory #ory-stack #hydra

# Authorization code with PKCE in Hydra

> [!abstract] What you will learn
> - How to register Hydra clients for the three shapes that use the authorization code flow: a native app or CLI (public, loopback redirect), a single-page app (public, CORS), and a server-side web app or BFF (backend for frontend, confidential).
> - What Hydra v26.2.0 enforces for PKCE (Proof Key for Code Exchange) out of the box, what it does not, and the two settings that close the gap.
> - Which checks Hydra runs before your login page and which only after login and consent, and why that matters for users and for debugging.
> - Hydra's exact loopback redirect matching: port ignored, IP literals only, path and query exact.
> - A complete native client in Go with `golang.org/x/oauth2` and `go-jose`, verifying the ID token itself, captured against a real Hydra.
> - What a reused code does to tokens already issued.

## The problem

[[03 - Authorization Code Flow with PKCE]] explained the flow and the attacks PKCE stops, using Hydra as the server, and found that the default configuration lets an intercepted public-client code be redeemed without a verifier. [[05 - state, nonce and PKCE - Who Protects Against What]] separated the jobs of `state`, `nonce` and PKCE. This chapter is the operator's view: given a Hydra, how do you register each kind of client, which switches turn the RFC 9700 rules into enforced behaviour, and what does a correct client look like in code?

RFC 9700, the OAuth 2.0 Security Best Current Practice, is direct about PKCE: "Public clients MUST use PKCE [RFC7636]" and "Authorization servers MUST support PKCE [RFC7636]" ([RFC 9700 §2.1.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1.1)). Supporting is not enforcing, and Hydra's defaults only support.

## Three client shapes

```mermaid
flowchart LR
    subgraph N["Native app or CLI"]
      N1["public, auth method none"] --> N2["redirect http://127.0.0.1/callback, any port"]
    end
    subgraph S["Single-page app"]
      S1["public, auth method none"] --> S2["redirect https://app.example.com/callback"] --> S3["allowed_cors_origins for the token call"]
    end
    subgraph W["Web app or BFF"]
      W1["confidential, client secret or private_key_jwt"] --> W2["redirect https://app.example.com/callback"]
    end
    N --> H["Hydra /oauth2/auth then /oauth2/token with code_verifier"]
    S --> H
    W --> H
```

| Field | Native or CLI | Single-page app | Web app or BFF |
|---|---|---|---|
| `token_endpoint_auth_method` | `none` | `none` | `client_secret_basic` (default) or `private_key_jwt` |
| `redirect_uris` | `http://127.0.0.1/callback` (port free) or a claimed `https` link | exact `https` URL | exact `https` URL |
| `grant_types` | `authorization_code`, `refresh_token` | `authorization_code`, `refresh_token` | `authorization_code`, `refresh_token` |
| `response_types` | `code` | `code` | `code` |
| `allowed_cors_origins` | empty | `https://app.example.com` | empty |
| PKCE | required by you (`enforced_for_public_clients`) | same | recommended (`oauth2.pkce.enforced`) |
| Refresh tokens | with `offline_access`; rotate on every use ([[05 - Refresh Tokens and Rotation]]) | prefer short-lived or none; storage risks in [[14 - Threat Model - Token Storage in Browsers and Mobile]] | kept server side |

Hydra treats a client as public exactly when `token_endpoint_auth_method` is `none` (`IsPublic` in `client/client.go`). Nothing else, not the redirect scheme and not a `metadata` field, changes that. The trade-offs between the three shapes, and why the BFF pattern keeps tokens out of the browser entirely, are in [[07 - OAuth for Native Apps and CLIs]] and [[03 - Threat Model - OAuth Clients]].

## PKCE switches

Hydra's configuration schema has exactly two PKCE keys under `oauth2.pkce` (`.schema/config.schema.json`), both unset (false) by default:

| Key | Effect |
|---|---|
| `oauth2.pkce.enforced` | Every client must send `code_challenge` |
| `oauth2.pkce.enforced_for_public_clients` | Clients with `token_endpoint_auth_method: none` must send `code_challenge` |

Behaviour that is not configurable (`fosite/handler/pkce/handler.go`, `fositex/config.go`):

- **Only `S256`.** `GetEnablePKCEPlainChallengeMethod` returns `false` unconditionally, so `plain`, and a challenge with no `code_challenge_method` (RFC 7636 §4.3 says the method then defaults to `plain`), are rejected with "Clients must use code_challenge_method=S256, plain is not allowed." Discovery nevertheless advertises `"code_challenge_methods_supported": ["plain","S256"]` (`oauth2/handler.go`), so a client that picks the first entry fails.
- **Verifier length** 43 to 128 characters, per RFC 7636 §4.1.
- **Downgrade protection:** a verifier sent for a code issued without a challenge fails with "Unable to find initial PKCE data tied to this request". RFC 9700 §4.8.2 requires exactly this, so an attacker cannot strip the challenge from the front channel and still have the token request succeed.
- **State:** `state` is mandatory and must be at least 8 characters (`GetMinParameterEntropy`, `fosite/authorize_request_handler.go`). A `nonce`, when sent, must also be at least 8 characters.

> [!danger] Production-critical
> Set `oauth2.pkce.enforced_for_public_clients: true` at minimum, or `oauth2.pkce.enforced: true` if all your confidential clients send PKCE too, which RFC 9700 §2.1.1 recommends. In the default configuration a public client that omits PKCE gets tokens (section 2, first line, below), and [[03 - Authorization Code Flow with PKCE]] showed how a failed verifier attempt deletes the PKCE record before the check, after which the same code redeems with no verifier at all.

## When each check runs

Hydra validates the authorization request in two passes. The first runs when the browser first hits `/oauth2/auth`: client, `redirect_uri`, `response_type`, `scope` against the client's registered scope, `state` length. The response handlers (code, PKCE, OpenID) run in the last pass, after login and consent, when Hydra is about to issue the code.

```mermaid
sequenceDiagram
    participant B as Browser
    participant H as Hydra
    participant L as Login and consent
    B->>H: GET /oauth2/auth
    Note over H: client, redirect_uri, response_type, scope, state length
    H-->>B: errors here: before login
    H->>L: login_challenge
    L-->>H: accept
    H->>L: consent_challenge
    L-->>H: accept
    Note over H: response handlers: PKCE (plain rejected, challenge required if enforced), redirect_uri scheme security
    H-->>B: errors here: after the user already logged in and consented
```

So a misconfigured client (wrong PKCE method, missing challenge under enforcement, an `http` redirect to a non-loopback host) makes the user log in and consent and only then sends an error to the callback. When debugging, a user who "logged in fine but the app shows an error" points to this second pass.

## Loopback redirects

RFC 8252 §7.3 says the authorization server "MUST allow any port to be specified at the time of the request for loopback IP redirect URIs". Hydra implements this in `isMatchingAsLoopback` (`fosite/authorize_helper.go`). A requested redirect matches a registered one when:

- the requested scheme is `http`,
- the requested host parses as a loopback IP (`127.0.0.0/8` or `::1`; `net.ParseIP(host).IsLoopback()`),
- the hostname is identical to the registered one,
- path and raw query are identical.

The port is ignored on both sides. `localhost` is not an IP literal, so `http://localhost/callback` only matches exactly, port included; RFC 8252 §8.3 calls `localhost` "NOT RECOMMENDED" anyway. Register `http://127.0.0.1/callback` and let the CLI choose a free port.

All other redirect URIs must match the registration character for character ([RFC 9700 §4.1.3](https://www.rfc-editor.org/rfc/rfc9700#section-4.1.3) requires exact matching). What Hydra accepts at registration, including `http` and custom schemes, is in [[02 - Clients, Redirect URIs, Scopes and Lifetimes]].

## Seeing it: a native client and Hydra's PKCE rules

The client is a CLI in Go. It reads discovery, refuses to continue if `S256` is not advertised, listens on `127.0.0.1:21235`, prints the authorization URL, receives the callback, checks `state`, exchanges the code with the verifier, and verifies the ID token's signature against Hydra's JWKS (JSON Web Key Set) plus `iss`, `aud`, `exp` and `nonce`. The demo's script plays the browser and the login and consent app; in real life `OPEN` would launch the system browser.

`cli/main.go` (`golang.org/x/oauth2` v0.36.0, `github.com/go-jose/go-jose/v4` v4.1.3):

```go
// A native-app style public client: loopback redirect, PKCE (S256), state and nonce, ID token verification.
package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"slices"
	"time"

	"github.com/go-jose/go-jose/v4"
	"golang.org/x/oauth2"
)

func random() string {
	b := make([]byte, 24)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func httpClient(caFile, hostport string) *http.Client {
	pem, err := os.ReadFile(caFile)
	if err != nil {
		log.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(pem)
	d := &net.Dialer{}
	return &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: pool},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return d.DialContext(ctx, network, hostport) // auth.example.com -> 127.0.0.1 for the demo
		},
	}}
}

func getJSON(c *http.Client, url string, v any) {
	resp, err := c.Get(url)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	json.NewDecoder(resp.Body).Decode(v)
}

func main() {
	issuer, clientID, port := os.Args[1], os.Args[2], os.Args[3]
	hc := httpClient("tls.crt", "127.0.0.1:21231")
	ctx := context.WithValue(context.Background(), oauth2.HTTPClient, hc)

	var disco struct {
		Auth    string `json:"authorization_endpoint"`
		Token   string `json:"token_endpoint"`
		JWKS    string `json:"jwks_uri"`
		Methods []string `json:"code_challenge_methods_supported"`
	}
	getJSON(hc, issuer+".well-known/openid-configuration", &disco)
	if !slices.Contains(disco.Methods, "S256") {
		log.Fatal("authorization server does not advertise S256")
	}

	ln, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		log.Fatal(err)
	}
	conf := &oauth2.Config{
		ClientID:    clientID,
		Endpoint:    oauth2.Endpoint{AuthURL: disco.Auth, TokenURL: disco.Token, AuthStyle: oauth2.AuthStyleInParams},
		RedirectURL: fmt.Sprintf("http://127.0.0.1:%s/callback", port),
		Scopes:      []string{"openid", "offline_access"},
	}
	verifier, state, nonce := oauth2.GenerateVerifier(), random(), random()
	fmt.Println("OPEN " + conf.AuthCodeURL(state, oauth2.S256ChallengeOption(verifier), oauth2.SetAuthURLParam("nonce", nonce)))
	log.Printf("cli: listening on %s, verifier kept in memory (%d chars)", ln.Addr(), len(verifier))

	done := make(chan struct{})
	http.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		q := r.URL.Query()
		if q.Get("state") != state {
			log.Printf("cli: state mismatch, refusing the code")
			http.Error(w, "state mismatch", 400)
			return
		}
		if e := q.Get("error"); e != "" {
			log.Printf("cli: authorization failed: %s: %s", e, q.Get("error_description"))
			http.Error(w, e, 400)
			return
		}
		log.Printf("cli: callback with code (%d chars), state matches", len(q.Get("code")))
		tok, err := conf.Exchange(ctx, q.Get("code"), oauth2.VerifierOption(verifier))
		if err != nil {
			log.Printf("cli: token exchange failed: %v", err)
			http.Error(w, "exchange failed", 500)
			return
		}
		idt, _ := tok.Extra("id_token").(string)
		claims, err := verifyIDToken(hc, disco.JWKS, idt, issuer, clientID, nonce)
		if err != nil {
			log.Printf("cli: ID token rejected: %v", err)
			http.Error(w, "bad id token", 500)
			return
		}
		log.Printf("cli: token response: token_type=%s access_token=%s... refresh_token=%v expires_in~%.0fs",
			tok.TokenType, tok.AccessToken[:10], tok.RefreshToken != "", time.Until(tok.Expiry).Seconds())
		log.Printf("cli: ID token verified (RS256 via JWKS, iss, aud, exp, nonce): sub=%v", claims["sub"])
		fmt.Fprintln(w, "You can close this window.")
	})
	go http.Serve(ln, nil)
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		log.Fatal("cli: timed out waiting for the callback")
	}
}

func verifyIDToken(hc *http.Client, jwksURL, raw, issuer, aud, nonce string) (map[string]any, error) {
	var set jose.JSONWebKeySet
	getJSON(hc, jwksURL, &set)
	sig, err := jose.ParseSigned(raw, []jose.SignatureAlgorithm{jose.RS256})
	if err != nil {
		return nil, err
	}
	keys := set.Key(sig.Signatures[0].Header.KeyID)
	if len(keys) == 0 {
		return nil, fmt.Errorf("unknown kid")
	}
	payload, err := sig.Verify(keys[0])
	if err != nil {
		return nil, err
	}
	var c map[string]any
	json.Unmarshal(payload, &c)
	auds, _ := c["aud"].([]any)
	switch {
	case c["iss"] != issuer:
		return nil, fmt.Errorf("iss %v", c["iss"])
	case !slices.Contains(auds, any(aud)):
		return nil, fmt.Errorf("aud %v", c["aud"])
	case int64(c["exp"].(float64)) < time.Now().Unix():
		return nil, fmt.Errorf("expired")
	case c["nonce"] != nonce:
		return nil, fmt.Errorf("nonce mismatch")
	}
	return c, nil
}
```

> [!warning] Toy code
> The `DialContext` override points `auth.example.com` at `127.0.0.1` and the CA is the demo's self-signed certificate. A real CLI uses the system trust store, opens the system browser, handles `ctrl-c`, stores the refresh token in the OS keychain, and uses a maintained OIDC library (for example `github.com/coreos/go-oidc/v3`) rather than hand-written claim checks. The hand-written verifier here is deliberately short so every check is visible; it skips `iat`, `azp` and clock skew ([[02 - ID Tokens and Their Validation]]).

`hydra.yml` is the production-mode configuration from [[01 - What Hydra Is]] on ports `21231`/`21232` with a SQLite database; `pkce-public.yml`, layered on top for section 3, is:

```yaml
oauth2:
  pkce:
    enforced_for_public_clients: true
```

`run.sh` registers a public client with only `http://127.0.0.1/callback`, runs the CLI, then probes Hydra directly with a fixed verifier pair (the one from RFC 7636 Appendix B). `approve` drives one authorization request through login and consent and reports whether Hydra's answer came before login or after consent; `where.py` reduces a redirect or JSON error to one line.

```bash
$HYDRA migrate sql up -e --yes -c hydra.yml > hydra.log 2>&1
start -c hydra.yml
CID=$(curl -s -X POST $ADM/admin/clients -d '{"client_name":"reports-cli","token_endpoint_auth_method":"none","redirect_uris":["http://127.0.0.1/callback"],
  "grant_types":["authorization_code","refresh_token"],"response_types":["code"],"scope":"openid offline_access"}' | j 'd["client_id"]')

echo "== 1. A public native client (Go, golang.org/x/oauth2) signs Asha in with PKCE S256 and a loopback redirect"
echo "  registered redirect_uri: http://127.0.0.1/callback   token_endpoint_auth_method: none"
./bin/cli "$PUB/" "$CID" 21235 > cli.out 2> cli.log &
CPID=$!
until grep -q '^OPEN ' cli.out 2>/dev/null; do sleep 0.1; done
AUTH=$(sed -n 's/^OPEN //p' cli.out)
python3 -I showauth.py "$AUTH"
CB=$(url "$(approve "$AUTH")")
echo "  browser is sent to: ${CB%%\?*}?code=...&scope=$(qp "$CB" scope)&state=..."
curl -s -o /dev/null "$CB"
wait $CPID
sed 's/^/  /' cli.log

echo
echo "== 2. What Hydra enforces at the authorization and token endpoints (default configuration)"
CB0="http%3A%2F%2F127.0.0.1%3A21235%2Fcallback"
BASE="$PUB/oauth2/auth?client_id=$CID&response_type=code&scope=openid+offline_access&redirect_uri=$CB0"
V=dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk; CH=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
R=$(approve "$BASE&state=st-0000001")
T=$(token --data-urlencode "code=$(qp "$(url "$R")" code)" -d redirect_uri=http://127.0.0.1:21235/callback)
show "public client, no code_challenge at all" "$(echo "$T" | j '"tokens issued, scope=" + d["scope"] if "access_token" in d else d["error"]')"
R=$(approve "$BASE&state=st-0000002&code_challenge=$V&code_challenge_method=plain")
show "code_challenge_method=plain" "$(verdict "$R")"
R=$(approve "$BASE&state=st-0000003&code_challenge=$CH&code_challenge_method=S256")
show "S256, wrong code_verifier" "$(token --data-urlencode "code=$(qp "$(url "$R")" code)" -d redirect_uri=http://127.0.0.1:21235/callback -d code_verifier=${V%X}Y | python3 -I where.py json)"
R=$(approve "$BASE&state=st-0000004&code_challenge=$CH&code_challenge_method=S256")
show "S256, code_verifier missing" "$(token --data-urlencode "code=$(qp "$(url "$R")" code)" -d redirect_uri=http://127.0.0.1:21235/callback | python3 -I where.py json)"
R=$(approve "$BASE&state=st-0000005")
show "no challenge, but a verifier at the token endpoint" "$(token --data-urlencode "code=$(qp "$(url "$R")" code)" -d redirect_uri=http://127.0.0.1:21235/callback -d code_verifier=$V | python3 -I where.py json)"
R=$(approve "$BASE&state=st-0000006&code_challenge=$CH&code_challenge_method=S256")
show "S256, redirect_uri differs at the token endpoint" "$(token --data-urlencode "code=$(qp "$(url "$R")" code)" -d redirect_uri=http://127.0.0.1:21236/callback -d code_verifier=$V | python3 -I where.py json)"
R=$(approve "$BASE&state=short&code_challenge=$CH&code_challenge_method=S256")
show "state=short (5 characters)" "$(verdict "$R")"
R=$(approve "$BASE&state=st-0000007&code_challenge=$CH&code_challenge_method=S256")
T=$(token --data-urlencode "code=$(qp "$(url "$R")" code)" -d redirect_uri=http://127.0.0.1:21235/callback -d code_verifier=$V)
AT=$(echo "$T" | j 'd["access_token"]'); RT=$(echo "$T" | j 'd["refresh_token"]')
show "S256, correct verifier" "tokens issued, refresh_token=$( [ -n "$RT" ] && echo yes)"
show "the same code a second time" "$(token --data-urlencode "code=$(qp "$(url "$R")" code)" -d redirect_uri=http://127.0.0.1:21235/callback -d code_verifier=$V | python3 -I where.py json)"
show "  first access token, introspected afterwards" "active=$(curl -s -d token=$AT $ADM/admin/oauth2/introspect | j 'd["active"]')"
show "  first refresh token, used afterwards" "$(browser -d grant_type=refresh_token -d client_id=$CID -d refresh_token=$RT $PUB/oauth2/token | python3 -I where.py json)"

echo
echo "== 3. Restart with oauth2.pkce.enforced_for_public_clients: true"
kill $HPID; wait $HPID 2>/dev/null
start -c hydra.yml -c pkce-public.yml
R=$(approve "$BASE&state=st-0000008")
show "public client, no code_challenge" "$(verdict "$R")"
CONF=$(curl -s -X POST $ADM/admin/clients -d '{"client_name":"reports-web","redirect_uris":["https://app.example.com/callback"],"grant_types":["authorization_code"],"response_types":["code"],"scope":"openid"}')
CCID=$(echo "$CONF" | j 'd["client_id"]')
R=$(approve "$PUB/oauth2/auth?client_id=$CCID&response_type=code&scope=openid&state=st-0000009&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback")
show "confidential client, no code_challenge" "$( [ -n "$(qp "$(url "$R")" code)" ] && echo "code issued" || verdict "$R")"

kill $HPID; wait $HPID 2>/dev/null
rm -f cli.out
```

Output (Hydra v26.2.0 built from source, Go 1.27.4, curl 8.14.1, captured 2026-11-29; two consecutive runs produced identical lines apart from the random `code_challenge`, `state`, `nonce`, the access token prefix and the timestamps):

```text
== 1. A public native client (Go, golang.org/x/oauth2) signs Asha in with PKCE S256 and a loopback redirect
  registered redirect_uri: http://127.0.0.1/callback   token_endpoint_auth_method: none
  authorization request response_type: code
  authorization request redirect_uri: http://127.0.0.1:21235/callback
  authorization request scope: openid offline_access
  authorization request code_challenge_method: S256
  authorization request code_challenge: hFieZT7Lh83j... (43 chars)
  authorization request state: kLoDPuvCig8RdAOjyaDEjU4XSpV-UD88
  authorization request nonce: iSn3hSsnA_fuA_ycnwTVheVvylksGCBK
  browser is sent to: http://127.0.0.1:21235/callback?code=...&scope=openid offline_access&state=...
  2026/11/29 09:07:31 cli: listening on 127.0.0.1:21235, verifier kept in memory (43 chars)
  2026/11/29 09:07:31 cli: callback with code (94 chars), state matches
  2026/11/29 09:07:31 cli: token response: token_type=bearer access_token=ory_at_uxr... refresh_token=true expires_in~3599s
  2026/11/29 09:07:31 cli: ID token verified (RS256 via JWKS, iss, aud, exp, nonce): sub=user-7f3c2a

== 2. What Hydra enforces at the authorization and token endpoints (default configuration)
  public client, no code_challenge at all                    tokens issued, scope=openid offline_access
  code_challenge_method=plain                                303 -> client http://127.0.0.1:21235/callback: invalid_request: Clients must use code_challenge_method=S256, plain is not allowed. (after login and consent)
  S256, wrong code_verifier                                  invalid_grant: The PKCE code challenge did not match the code verifier.
  S256, code_verifier missing                                invalid_grant: The PKCE code verifier must be at least 43 characters.
  no challenge, but a verifier at the token endpoint         invalid_grant: Unable to find initial PKCE data tied to this request
  S256, redirect_uri differs at the token endpoint           invalid_grant: The 'redirect_uri' from this request does not match the one from the authorize request.
  state=short (5 characters)                                 303 -> client http://127.0.0.1:21235/callback: invalid_state: The state is missing or does not have enough characters and is therefore considered too weak. Request parameter 'state' must be at least be 8 characters long to ensure sufficient entropy. (before login)
  S256, correct verifier                                     tokens issued, refresh_token=yes
  the same code a second time                                invalid_grant: The authorization code has already been used.
    first access token, introspected afterwards              active=False
    first refresh token, used afterwards                     invalid_grant: The refresh token is malformed or not valid.

== 3. Restart with oauth2.pkce.enforced_for_public_clients: true
  public client, no code_challenge                           303 -> client http://127.0.0.1:21235/callback: invalid_request: This client must include a code_challenge when performing the authorize code flow, but it is missing. (after login and consent)
  confidential client, no code_challenge                     code issued
```

### Reading the output

- **Section 1.** The client registered `http://127.0.0.1/callback` and asked for `http://127.0.0.1:21235/callback`; Hydra accepted the port, as RFC 8252 requires. The authorization URL carried an `S256` challenge of 43 characters (base64url of a SHA-256 hash), a 32-character `state` and `nonce`. Hydra returned the granted scope in the callback query (`scope=openid offline_access`), which RFC 6749 does not require. The CLI got an access token, a refresh token (because of `offline_access`) and an ID token whose signature, issuer, audience, expiry and nonce it verified itself.
- **No challenge, default configuration:** tokens issued to a public client. This is the gap the danger callout describes.
- **`plain`:** rejected, but only after login and consent, with an error sent to the callback.
- **Wrong and missing verifier:** both `invalid_grant`; the missing one fails the length rule because an empty string is shorter than 43.
- **Verifier without challenge:** `invalid_grant`, "Unable to find initial PKCE data tied to this request". The downgrade protection works.
- **Different `redirect_uri` at the token endpoint:** `invalid_grant`; RFC 6749 §4.1.3 requires the token request's `redirect_uri` to match the one in the authorization request. Note that changing only the port made it fail: the loopback port exception applies to matching the registration, not to matching the original request.
- **`state=short`:** `invalid_state` before login. The 8-character minimum is checked in the first pass.
- **Code reuse:** the second redemption failed, and Hydra then revoked what the first redemption issued: the first access token introspected as inactive and the refresh token was dead. RFC 6749 §4.1.2 says the server "SHOULD revoke (when possible) all tokens previously issued based on that authorization code"; Hydra does (`flow_authorize_code_token.go`). A client that retries a token request on a network error can log its user out this way.
- **Section 3.** With `enforced_for_public_clients`, the public client without a challenge was refused, after login and consent. A confidential client without a challenge still got a code: the setting is scoped to public clients.

> [!info] Standard versus implementation
> RFC 7636 makes PKCE optional for the server and RFC 9700 makes it mandatory for public clients; OAuth 2.1 drafts make it mandatory for everyone ([[01 - OAuth 2.1 and the Consolidated Rules]]). The `S256`-only rule, the mandatory 8-character `state`, the late validation of PKCE, and the cascading revocation on code reuse are Hydra (fosite) choices.

## How it looks in Ory

- **Client registration** through `POST /admin/clients` or `hydra create oauth2-client` ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]). Public clients get no secret.
- **CORS for single-page apps.** The SPA's token request is a cross-origin `fetch` ([[05 - CORS]]). Hydra adds CORS headers on its public port only when `serve.public.cors.enabled` is true; the client's `allowed_cors_origins` is consulted only then, after the global `serve.public.cors.allowed_origins` list (`x/oauth2cors/cors.go`). Without `enabled: true` the browser blocks the response even though Hydra issued tokens. Careful: with CORS enabled and `allowed_origins` left empty, the middleware allows every origin (`alwaysAllow`); list your origins explicitly. This was read in the source, not run.
- **Kratos as the login provider** changes nothing about this flow; the login and consent hops are the ones from [[03 - The Login and Consent Challenge Flow]].
- **The hands-on lab** [[Lab 08 - Hydra Authorization Code with PKCE]] repeats this with a web client, and [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] compares the CLI client with the device flow.

## In the homelab

The capstone plan registers Grafana as a confidential client with `client_secret_basic` and PKCE (Grafana's generic OAuth has a `use_pkce` option, default false in Grafana's documentation, read 2026-11-29), and a CLI client as public with a loopback redirect. Today Grafana at `grafana.lab.sanskararora.in` uses its local admin login and has no OAuth configured; this chapter changed nothing there. Whether to set `oauth2.pkce.enforced: true` for the capstone is a decision for the user.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `invalid_request`: "plain is not allowed" after consent | Client sends `plain` or omits `code_challenge_method` (RFC 7636 §4.3 then means `plain`); pin `S256` in the client library |
| `invalid_grant`: "Unable to find initial PKCE data tied to this request" | Verifier sent but the authorization request carried no challenge (lost in a redirect, or a different request's code) |
| `invalid_grant`: "redirect_uri ... does not match" | CLI restarted its listener on another port between authorization and token requests |
| `invalid_state` before login | `state` missing or under 8 characters |
| Public client works without PKCE | `oauth2.pkce.enforced_for_public_clients` not set |
| User logs in, then the app shows an error | A second-pass check failed: PKCE method, enforced challenge, insecure redirect scheme |
| Random logouts after network blips | Client retried the code exchange; reuse revokes the first tokens |
| SPA: tokens issued but `fetch` fails | CORS not configured for the token endpoint |

## Debugging

- **Decode the authorization URL** like `showauth.py`: confirm `code_challenge_method=S256`, a 43-character challenge, `state` and `redirect_uri`.
- **Read the error's stage:** at the callback after consent means the response handlers; on Hydra's error page or before login means the first pass.
- **Hydra's log** at `log.level: debug` includes the `WithDebug` text of fosite errors, such as "The server is configured in a way that enforces PKCE for this client."
- **Check discovery,** but do not trust `code_challenge_methods_supported` for `plain`.
- Redirect tracing techniques are in [[03 - Tracing OAuth and OIDC Redirect Chains]].

## When to use which client setup

| Situation | Setup |
|---|---|
| CLI or desktop app | Public, loopback `http://127.0.0.1/callback`, S256, refresh token in the OS keychain; or the device flow for headless machines ([[05 - Client Credentials, Refresh Tokens and Other Grants]]) |
| Mobile app | Public, claimed `https` redirect (App Links, Universal Links), S256 |
| Single-page app | Prefer a BFF; if not, public client, exact `https` redirect, CORS, short access tokens |
| Server-rendered web app or BFF | Confidential, `private_key_jwt` or a secret, S256 too, tokens never in the browser |
| Hydra-wide default | `oauth2.pkce.enforced: true` once every client sends S256; until then `enforced_for_public_clients: true` |

## Key takeaways

- Hydra supports only `S256`, requires `state` of 8+ characters, and has downgrade protection, but does not require PKCE unless you set `oauth2.pkce.enforced` or `enforced_for_public_clients`.
- A client is public exactly when its `token_endpoint_auth_method` is `none`.
- PKCE and redirect-scheme checks run after login and consent; parameter and registration checks run before.
- Loopback redirects match any port for IP literals only; the token request must repeat the exact `redirect_uri` used in the authorization request.
- Reusing a code revokes the tokens the first redemption produced.
- Discovery advertises `plain`, which Hydra rejects.

## Common misconceptions

- **"Hydra enforces PKCE for public clients because RFC 9700 says so."** Not by default.
- **"`http://localhost` behaves like `127.0.0.1`."** Port flexibility applies only to IP literals.
- **"If discovery lists a method, the server accepts it."** Hydra lists `plain` and rejects it.
- **"Confidential clients do not need PKCE."** RFC 9700 still recommends it against code injection; Hydra's public-only switch leaves them unprotected unless you use `enforced`.
- **"Retrying a failed token request is harmless."** If the first one actually succeeded, the retry revokes its tokens.

## Self-check questions

1. Which two configuration keys control PKCE enforcement, and what are their defaults?
2. A CLI registers `http://localhost/callback` and requests `http://localhost:53122/callback`. What happens and why?
3. Why does a `plain` challenge only fail after the user logged in and consented?
4. What does "Unable to find initial PKCE data tied to this request" protect against?
5. After a code is redeemed twice, what is the state of the tokens from the first redemption?
6. What makes Hydra treat a client as public?

> [!success]- Answers
> 1. `oauth2.pkce.enforced` (all clients) and `oauth2.pkce.enforced_for_public_clients`; both off by default.
> 2. The request is rejected as a redirect mismatch: `localhost` is not an IP literal, so the port-agnostic loopback rule does not apply and the URI must match exactly.
> 3. The PKCE handler is a response-type handler that runs when Hydra is about to issue the code, which happens after login and consent.
> 4. A PKCE downgrade: an attacker removes the challenge from the authorization request; the legitimate client's verifier then has no challenge to match, and Hydra refuses instead of silently ignoring it (RFC 9700 §4.8.2).
> 5. Revoked: the access token introspects as inactive and the refresh token is rejected.
> 6. `token_endpoint_auth_method: none`, and nothing else.

## Exercises

1. Register `http://localhost/callback` and request it with a port. Then register `http://[::1]/callback` and repeat. Compare with the source in `isMatchingAsLoopback`.
2. Set `oauth2.pkce.enforced: true` and rerun section 3. What happens to the confidential client?
3. Change the CLI to use `oauth2.SetAuthURLParam("code_challenge_method","plain")` with the raw verifier and note the stage of the error.
4. Make the CLI retry the code exchange once after a simulated timeout and observe which tokens survive.

## What changed in your mental model?

Before: "PKCE is on" is a property of the protocol. After: it is three separate properties of a deployment: whether the server supports it (Hydra: S256 only), whether it requires it (Hydra: only if configured), and when it checks it (Hydra: after the user has already done the work). A client is only as safe as the strictest of those settings.

## Can you explain this to a teammate?

Explain to someone setting up their first Hydra why a public client "worked without PKCE" in testing, why that is a problem, which single line fixes it, and why their users would only see the resulting errors after logging in.

## Red-team this design

> A CLI tool is registered in Hydra as a public client with redirect `http://localhost:8400/callback`. It sends PKCE with whatever method its library defaults to. Hydra runs with default settings. If the token request times out, the CLI retries it up to three times. The access token and refresh token are written to `~/.toolrc` with mode 644.

What can go wrong?

> [!success]- Discussion
> - **Fixed port on `localhost`:** if port 8400 is busy, or another local process binds it first, that process receives the code. Use `127.0.0.1` with a random port; the port-agnostic match then works.
> - **Library default method:** may be `plain`, which Hydra rejects after the user logs in; pin `S256`.
> - **Default settings:** PKCE is not required for the public client, so a malicious local app that intercepts the code and a client that silently stops sending PKCE both succeed. Set `enforced_for_public_clients`.
> - **Retries:** a retry after a successful but slow exchange reuses the code and revokes the first tokens; the user sees random logouts.
> - **Token file 644:** any local user can read the refresh token. Use the OS keychain, or at least mode 600, and rotate refresh tokens.

## Common interview and system-design question

*"How would you secure OAuth login for a command-line tool?"* A strong answer picks between loopback redirect with PKCE (developer laptops) and the device flow (SSH sessions, no browser). It covers registration as a public client, IP-literal loopback with a random port, `S256` only, mandatory `state`, server-side enforcement of PKCE for public clients, verifying the ID token, keychain storage for the refresh token with rotation, and what happens on code reuse. Strong candidates mention that the server must not trust that a client "will" send PKCE; it must require it.

## What to build next

Turn on `enforced_for_public_clients` in every Hydra you run from now on, then do [[Lab 08 - Hydra Authorization Code with PKCE]]. Next, look at the grants that do not involve a browser redirect.

**Next:** [[05 - Client Credentials, Refresh Tokens and Other Grants]]
