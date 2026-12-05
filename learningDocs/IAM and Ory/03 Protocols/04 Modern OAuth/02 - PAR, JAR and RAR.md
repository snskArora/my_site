#iam-ory #protocols #hydra

# PAR, JAR and RAR

> [!abstract] What you will learn
> - Why the classic authorization request, a long URL carried by the browser, has no integrity, no confidentiality and a size limit.
> - Pushed Authorization Requests (PAR, RFC 9126): the client sends the request to the server over a back channel and the browser carries only a short reference.
> - JWT-Secured Authorization Requests (JAR, RFC 9101): the request as a signed JSON Web Token, and how its rules differ from OpenID Connect's older request objects.
> - Rich Authorization Requests (RAR, RFC 9396): asking for "pay ₹500 to Kirana Store" instead of a vague `payments` scope.
> - What Ory Hydra v26.2.0 does with each, probed live: no PAR endpoint, OpenID Connect-style request objects with five deviations from RFC 9101, and `authorization_details` ignored.
> - A minimal Go authorization server that implements PAR and RAR, attacked with tampered, replayed, swapped and expired request URIs.

## The problem

In the authorization code flow ([[03 - Authorization Code Flow with PKCE]]) the client builds a URL like this and sends the user's browser to it (illustrative; the HTTP and JSON messages up to the demo sections are written for this example, not captured):

```http
GET /oauth2/auth?response_type=code&client_id=shop-app
    &redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback
    &scope=payments&state=af0ifjsldkj
    &code_challenge=K2-ltc83acc4h0c9w6ESC_rEMTJ3bww-uCHaoeK1t8U&code_challenge_method=S256 HTTP/1.1
Host: auth.example.com
```

Everything the authorization server will act on travels through the browser, which the client does not control. RFC 9126 §1 names three problems:

- **No integrity.** "An attacker could, for example, modify the scope of access requested or swap the context of a payment transaction by changing scope values." Malware, a browser extension or the user can edit the URL.
- **No confidentiality.** "Query string data can inadvertently leak to web server logs and to other sites via the referrer". In open banking or identity-verification flows that data can be personal.
- **Size.** Fine-grained requests make URLs long enough to break proxies and browsers.

There is a fourth, subtler problem. The authorization server learns who the client is only from `client_id` in the URL, which anyone can type. It cannot authenticate the client until the token request, after the user has already seen a consent screen.

Three standards attack these problems from different sides. **JAR** signs the request so tampering is detectable. **PAR** moves the request off the browser entirely. **RAR** makes the request precise enough that tampering would matter, which is why it is almost always used with one of the other two.

## JAR: the request as a signed JWT

JWT-Secured Authorization Request ([RFC 9101](https://www.rfc-editor.org/rfc/rfc9101), August 2021) puts the authorization parameters into the claims of a JSON Web Token (JWT, [[11 - JWT Anatomy]]) called a *request object*, signed with the client's private key (illustrative claims):

```json
{
  "iss": "shop-app",
  "aud": "https://auth.example.com",
  "client_id": "shop-app",
  "response_type": "code",
  "redirect_uri": "https://app.example.com/callback",
  "scope": "payments",
  "state": "af0ifjsldkj",
  "code_challenge": "K2-ltc83acc4h0c9w6ESC_rEMTJ3bww-uCHaoeK1t8U",
  "code_challenge_method": "S256",
  "exp": 1795922000
}
```

The client sends it by value (`request=eyJ...`) or by reference (`request_uri=https://app.example.com/ro/123`, which the server fetches). The rules that matter:

- **It must be signed.** "The Authorization Request Object MUST be one of the following: (a) JWS signed (b) JWS signed and JWE encrypted" (§5). JWS is JSON Web Signature, JWE is JSON Web Encryption.
- **Only the request object counts.** "The authorization server MUST only use the parameters in the Request Object, even if the same parameter is provided in the query parameter" (§6.3). The client may duplicate parameters in the URL for compatibility, but they are ignored.
- **`client_id` must match.** The URL's `client_id` and the object's `client_id` claim "MUST be identical" (§6.3).
- **`iss` and `aud` SHOULD be present.** "The value of "aud" should be the value of the authorization server (AS) "issuer"" (§4), so a request object made for one server cannot be replayed at another.
- **Explicit typing is recommended** for new deployments: header `typ: oauth-authz-req+jwt` (§10.8) so a request object cannot be confused with another kind of JWT.
- **Downgrade protection.** A server or client can set `require_signed_request_object: true`; otherwise "it is possible for an attacker to use RFC 6749 requests to bypass all the protection provided by this specification" (§10.5).

> [!info] Standard versus implementation: OpenID Connect request objects came first
> OpenID Connect Core 1.0 §6 defined `request` and `request_uri` years before RFC 9101, with looser rules. There, "The Request Object MAY be signed or unsigned (unsecured)" ([§6.1](https://openid.net/specs/openid-connect-core-1_0.html#RequestObject)), and the server assembles parameters "from the Request Object value and the OAuth 2.0 Authorization Request parameters … If the same parameter exists both in the Request Object and the OAuth Authorization Request parameters, the parameter in the Request Object is used" ([§6.3.3](https://openid.net/specs/openid-connect-core-1_0.html#RequestParameterValidation)). URL parameters that the request object does not mention still apply. RFC 9101 closed both gaps. A server that "supports request objects" may implement either set of rules, and the demo shows that Hydra implements the OpenID Connect set.

JAR gives integrity and, with JWE, confidentiality. It does not shorten the URL (a signed JWT is longer than the parameters), and with `request_uri` the server must fetch a URL the client controls, which brings its own risks (RFC 9101 §10.4: denial of service and "request URI rewrite").

## PAR: push the request, send a reference

Pushed Authorization Requests ([RFC 9126](https://www.rfc-editor.org/rfc/rfc9126), September 2021) takes a simpler route. The client POSTs the authorization parameters directly to the server's PAR endpoint, authenticating itself exactly as at the token endpoint, and gets back a short-lived, single-use reference (illustrative exchange, shaped like the examples in RFC 9126 §2.1 and §2.2):

```http
POST /par HTTP/1.1
Host: auth.example.com
Authorization: Basic c2hvcC1hcHA6c2hvcC1zZWNyZXQ=
Content-Type: application/x-www-form-urlencoded

response_type=code&client_id=shop-app&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback
&scope=payments&state=af0ifjsldkj&code_challenge=K2-ltc...&code_challenge_method=S256
&authorization_details=%5B%7B%22type%22%3A%22payment_initiation%22...
```

```http
HTTP/1.1 201 Created
Content-Type: application/json
Cache-Control: no-cache, no-store

{"request_uri":"urn:ietf:params:oauth:request_uri:6esc_11ACC5bwc014ltc14eY22c","expires_in":60}
```

The browser then carries only two parameters:

```http
GET /authorize?client_id=shop-app&request_uri=urn%3Aietf%3Aparams%3Aoauth%3Arequest_uri%3A6esc_11ACC5bwc014ltc14eY22c HTTP/1.1
Host: auth.example.com
```

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant C as app.example.com (client)
    participant AS as auth.example.com
    C->>AS: POST /par, client authentication + all parameters
    AS-->>C: 201 request_uri=urn:ietf:params:oauth:request_uri:..., expires_in=60
    C-->>B: 303 Location: /authorize?client_id=shop-app&request_uri=urn:...
    B->>AS: GET /authorize?client_id=shop-app&request_uri=urn:...
    Note over AS: Look up the pushed request, check client_id, expiry, one-time use
    AS-->>B: Consent screen built from the pushed parameters
    B->>AS: Asha approves
    AS-->>B: 303 Location: https://app.example.com/callback?code=...&state=...
    B->>C: GET /callback?code=...
    C->>AS: POST /token, client authentication + code + code_verifier
```

What the server must do, from RFC 9126:

- **Authenticate the client** "in the same way as at the token endpoint" and validate the request as it would at the authorization endpoint (§2.1). Bad requests fail before any user is involved.
- **Reject `request_uri` inside a pushed request** (§2.1).
- **Make the reference unguessable and bind it to the client**: it "MUST contain some part generated using a cryptographically strong pseudorandom algorithm" and "MUST be bound to the client that posted the authorization request" (§2.2).
- **Keep it short-lived**: "typically … between 5 and 600 seconds" (§2.2); "An expired "request_uri" MUST be rejected as invalid" (§4).
- **Treat it as single-use**: servers "SHOULD treat "request_uri" values as one-time use but MAY allow for duplicate requests due to a user reloading/refreshing their user agent" (§4).
- **Optionally require PAR**: `require_pushed_authorization_requests` in server metadata (§5) or client metadata (§6), after which the server refuses "any request to the authorization endpoint that does not have a "request_uri" parameter with a value obtained from the PAR endpoint" (§4).

PAR gives integrity (the browser never holds the parameters), confidentiality (nothing sensitive in the URL), no size limit, and early client authentication. Because the client is authenticated, the server MAY even let it supply a redirect URI per request (§2.4). For non-repudiation, a client can push a signed JAR request object to the PAR endpoint; RFC 9126 §3 defines that combination.

> [!warning] Trap: PAR is not CSRF protection for the client
> PAR protects the request on its way *to* the authorization server. The response still comes back through the browser. Keep PKCE, and keep a per-flow `state` or `nonce` bound to the user's session; RFC 9126 §7.5 ("Request URI Swapping") recommends exactly that, because an attacker can substitute a request URI from one flow into another.

## RAR: asking for exactly what you need

A scope is a string. `payments` might mean "initiate any payment from any account", which no user should approve for a shopping app that needs one ₹500 payment. Rich Authorization Requests ([RFC 9396](https://www.rfc-editor.org/rfc/rfc9396), May 2023) adds `authorization_details`, a JSON array of objects, each with a `type` that the server understands (illustrative):

```json
[
  {
    "type": "payment_initiation",
    "actions": ["initiate"],
    "instructedAmount": {"currency": "INR", "amount": "500.00"},
    "creditorName": "Kirana Store",
    "creditorAccount": "kirana@okbank"
  }
]
```

RFC 9396 defines the container and some common fields (`locations`, `actions`, `datatypes`, `identifier`, `privileges`, §2.2); each API defines the rest of its type. The rules that make it safe:

- **Strict validation.** "The AS MUST refuse to process any unknown authorization details type or authorization details not conforming to the respective type definition", including objects with unknown fields, wrong field types, invalid values or missing required fields; the error is `invalid_authorization_details` (§5).
- **Consent shows the details.** "When gathering user consent, the AS MUST present the merged set of requirements" (§3.1).
- **The token response repeats what was granted.** "the AS MUST also return the authorization_details as granted by the resource owner" (§7). In a JWT access token the server is "RECOMMENDED to add the authorization details object, filtered to the specific audience, as a top-level claim" (§9.1).
- **The resource server enforces it.** The payments API checks each request against the granted details, not against a scope.
- **Protect it in transit.** "If the integrity of the authorization_details is a concern, clients MUST protect authorization_details against tampering and swapping", by JAR or by PAR (§12).

Servers advertise supported types with `authorization_details_types_supported` (§10). RAR is the reason FAPI 2.0 recommends it "when the scope parameter is not expressive enough" ([[06 - FAPI 2.0 Overview]]).

## What each party trusts

| Party | Classic request | JAR | PAR |
|---|---|---|---|
| Authorization server | Whatever arrives in the URL | The signature with the client's registered key | Its own storage, written by an authenticated client |
| Client | That nobody edits the URL | That its key is secret | That its client credentials are secret |
| Browser | Carries everything, can change everything | Carries a signed blob it cannot change undetected | Carries an opaque reference |
| Attacker (Mallory) | Can edit scope, amounts, redirect URI | Can only replay the whole object (blocked by `exp`, `aud` and PKCE) | Can only replay or swap the reference (blocked by single use, client binding and PKCE) |

## Seeing it, part 1: what Hydra v26.2.0 does

The demo in `demos/03-protocols/04-02-par-jar-rar/` first runs Hydra v26.2.0 and probes it: discovery, a POST to `/oauth2/par`, twelve request-object variants and one `authorization_details` request. The client is registered with an ES256 public key in `jwks`, `request_object_signing_alg: ES256` and a `request_uris` list; a second client has the same key but no `request_object_signing_alg`. A login app records the login request it receives from Hydra, so the probe can see which parameters Hydra used.

The request objects are built and signed with the standard library:

```go
func signES256(k *ecdsa.PrivateKey, kid string, c map[string]any) string {
	h, _ := json.Marshal(map[string]string{"alg": "ES256", "kid": kid, "typ": "oauth-authz-req+jwt"})
	p, _ := json.Marshal(c)
	in := b64.EncodeToString(h) + "." + b64.EncodeToString(p)
	sum := sha256.Sum256([]byte(in))
	r, s, _ := ecdsa.Sign(rand.Reader, k, sum[:])
	return in + "." + b64.EncodeToString(append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...))
}

// ro builds the request object; extra overrides or (with nil) deletes claims.
ro := func(client string, extra map[string]any) map[string]any {
	_, ch := pkce()
	c := map[string]any{"iss": client, "aud": hPublic, "client_id": client, "response_type": "code",
		"redirect_uri": cb, "scope": "openid payments", "state": "state-from-request-object",
		"nonce": randStr(12), "code_challenge": ch, "code_challenge_method": "S256",
		"exp": time.Now().Add(5 * time.Minute).Unix(), "iat": time.Now().Unix()}
	...
}
```

Output of part 1 (Ory Hydra v26.2.0, Go 1.27.4, captured 2026-11-29; two runs identical apart from the random `state` in R1):

```text
######## Part A: Hydra v26.2.0
== Hydra v26.2.0 discovery, PAR/JAR/RAR fields
  pushed_authorization_request_endpoint         null
  require_pushed_authorization_requests         null
  request_parameter_supported                   true
  request_uri_parameter_supported               true
  request_object_signing_alg_values_supported   ["none","RS256","ES256"]
  require_signed_request_object                 null
  authorization_details_types_supported         null

== PAR: POST /oauth2/par with valid client credentials
  HTTP 404, page title "404 - Route not found"

== JAR: request objects at Hydra's authorization endpoint
  J1 signed (ES256), only client_id+response_type+scope in URL -> code issued, state=state-from-request-object
  J2 same, URL also says state=state-from-url                -> code issued, state=state-from-request-object
  J3 URL adds login_hint (not in the request object)         -> code issued, state=state-from-request-object
     login request seen by the login app: oidc_context.login_hint="mallory@evil.example"
  J4 signed with Mallory's key                               -> error=invalid_request_object (Unable to verify the request object's signature.)
  J5 expired (exp one minute ago)                            -> error=error (The error is unrecognizable)
     error page query: error=error&error_description=The+error+is+unrecognizable
  J6 aud is another server (https://evil.example)            -> code issued, state=state-from-request-object
  J7 no iss, no aud                                          -> code issued, state=state-from-request-object
  J8 alg=none, client registered with ES256                  -> error=invalid_request_object (The request object uses signing algorithm 'none', but the requested OAuth 2.0 Client enforces signing algorithm 'ES256'.)
  J9 alg=none, client without request_object_signing_alg     -> code issued, state=state-from-request-object
  J10 URL scope lacks openid: request object ignored?        -> code issued, state=state-from-url
  J11 by reference: request_uri registered for the client    -> code issued, state=state-from-request-uri
     Hydra fetched the request object 3 time(s)
  J12 by reference: request_uri not registered               -> error=invalid_request_uri (Request URI 'http://127.0.0.1:20514/other.jwt' is not whitelisted by the OAuth 2.0 Client.)

== RAR: authorization_details sent to Hydra
  R1 authorization_details in the URL                        -> code issued, state=Ap2GbZ1X2M9cxuAE
     login request: request_url carries authorization_details: true; dedicated field: false
     token response HTTP 200, authorization_details present: false
```

### Reading part 1

- **No PAR.** Discovery has no `pushed_authorization_request_endpoint` and `/oauth2/par` is a 404. The fosite library inside the Hydra repository contains a PAR handler (`fosite/handler/par/flow_pushed_authorize.go`, `fosite/compose/compose_par.go`), but Hydra neither registers a route for it (`oauth2/handler.go` `SetPublicRoutes`) nor includes it in its handler list (`fositex/config.go` `defaultFactories`).
- **Request objects work and win over the URL (J1, J2).** A signed object with only `client_id`, `response_type` and `scope=openid` in the URL produced a code, and the `state` from the object beat the `state` in the URL.
- **But URL parameters the object does not mention still apply (J3).** Mallory's `login_hint` reached the login app. This is OpenID Connect Core §6.3.3 behaviour; RFC 9101 §6.3 says the server "MUST only use the parameters in the Request Object". Any parameter you leave out of the object, Mallory can add.
- **Signatures are checked (J4)** against the client's registered keys.
- **An expired object is rejected, unhelpfully (J5).** The error page says `error=error`, "The error is unrecognizable": the expiry error from the JWT library is not translated into `invalid_request_object`. If a client's clock is wrong, this is all you will see.
- **`aud` and `iss` are not checked (J6, J7).** A request object addressed to another server is accepted, as is one with neither claim. RFC 9101 makes them SHOULD-include for the client; Hydra does not use them. The source agrees: `fosite/authorize_request_handler.go` `authorizeRequestParametersFromOpenIDConnectRequest` validates the signature and the time claims, then copies every claim into the request form.
- **Unsigned objects are accepted unless the client pins an algorithm (J8, J9).** Discovery lists `none` among `request_object_signing_alg_values_supported`. RFC 9101 §5 requires a signature; OpenID Connect allows `none`. Always register `request_object_signing_alg` for clients that use request objects.
- **Without `openid` in the URL scope, the request object is silently ignored (J10).** The code returned `state-from-url`. The same function returns early unless the URL scope contains `openid`, because OpenID Connect requires that. A plain OAuth client using JAR gets no protection and no error.
- **`request_uri` must be pre-registered (J11, J12),** and Hydra fetched it three times during one login, once per visit to `/oauth2/auth` (initial request, after login, after consent). The content could change between fetches; RFC 9101 §10.4.2 discusses this "Request URI Rewrite" risk. Hydra limits the fetched body to 10 MiB, and outgoing calls to private IP ranges are allowed unless `clients.http.disallow_private_ip_ranges` is set (default `false` in `.schema/config.schema.json`).
- **`authorization_details` is ignored (R1).** It is visible to the login and consent app only inside `request_url`, the raw original URL, and the token response does not contain it.

## Seeing it, part 2: PAR and RAR implemented minimally

Since Hydra lacks both, part 2 of the demo is a small authorization server in Go with a PAR endpoint and one RAR type, `payment_initiation`. The client `shop-app` pushes a request for one ₹500 payment; Mallory then tries to tamper, replay, swap and outlive the reference.

> [!warning] Toy code
> The toy server keeps state in memory, accepts one hard-coded redirect URI, approves consent automatically and issues opaque random tokens. It exists to show the PAR and RAR rules, not to be deployed. A real deployment uses an authorization server that implements these RFCs.

The PAR endpoint and the strict RAR validation (`toy.go`):

```go
func validateDetails(raw string) ([]paymentInitiation, string) {
	if raw == "" {
		return nil, ""
	}
	var generic []map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &generic); err != nil {
		return nil, "authorization_details is not a JSON array of objects"
	}
	allowed := map[string]bool{"type": true, "actions": true, "instructedAmount": true, "creditorName": true, "creditorAccount": true}
	var out []paymentInitiation
	for _, obj := range generic {
		var t string
		json.Unmarshal(obj["type"], &t)
		if t != "payment_initiation" {
			return nil, fmt.Sprintf("unknown authorization details type %q", t)
		}
		for k := range obj {
			if !allowed[k] {
				return nil, fmt.Sprintf("unknown field %q for type payment_initiation", k)
			}
		}
		// ... decode strictly, then require instructedAmount, creditorName, creditorAccount
	}
	return out, ""
}

mux.HandleFunc("POST /par", func(w http.ResponseWriter, r *http.Request) {
	id, ok := s.authClient(r)
	if !ok {
		oauthErr(w, 401, "invalid_client", "client authentication failed")
		return
	}
	r.ParseForm()
	f := r.PostForm
	switch {
	case f.Has("request_uri"):
		oauthErr(w, 400, "invalid_request", "request_uri must not be pushed")
		return
	case f.Get("client_id") != id:
		oauthErr(w, 400, "invalid_request", "client_id does not match the authenticated client")
		return
	// ... redirect_uri registered, PKCE S256 present
	}
	details, bad := validateDetails(f.Get("authorization_details"))
	if bad != "" {
		oauthErr(w, 400, "invalid_authorization_details", bad)
		return
	}
	ref := reqURIPfx + randStr(32) // urn:ietf:params:oauth:request_uri: + 256 random bits
	s.mu.Lock()
	s.pushed[ref] = &pushed{clientID: id, params: f, details: details, expires: time.Now().Add(parTTL)}
	s.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]any{"request_uri": ref, "expires_in": int(parTTL.Seconds())})
})
```

The authorization endpoint deletes the reference on first use, checks the client binding and expiry, and uses only the pushed parameters:

```go
mux.HandleFunc("GET /authorize", func(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	s.mu.Lock()
	p := s.pushed[q.Get("request_uri")]
	delete(s.pushed, q.Get("request_uri")) // one-time use
	s.mu.Unlock()
	switch {
	case q.Get("request_uri") == "":
		oauthErr(w, 400, "invalid_request", "this server only accepts pushed authorization requests")
		return
	case p == nil:
		oauthErr(w, 400, "invalid_request", "request_uri unknown or already used")
		return
	case p.clientID != q.Get("client_id"):
		oauthErr(w, 400, "invalid_request", "request_uri was pushed by a different client")
		return
	case time.Now().After(p.expires):
		oauthErr(w, 400, "invalid_request", "request_uri expired")
		return
	}
	// Only the pushed parameters are used. Anything else in the URL is ignored.
	...
})
```

The request URI lives 10 seconds so the expiry test runs quickly; a real server would use something closer to RFC 9126's example of 60 seconds. `run.sh` builds one binary and runs both parts:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
go build -o demo . || exit 1
echo "######## Part A: Hydra $($HYDRA version | sed -n 's/^Version: *//p')"
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > hydra.log 2>&1 &
PID=$!
until curl -sf http://127.0.0.1:20510/health/ready > /dev/null; do sleep 0.2; done
./demo hydra
kill $PID; wait $PID 2>/dev/null
echo
echo "######## Part B: toy authorization server with PAR and RAR (Go standard library)"
./demo toy 2>&1
rm -f demo
```

Output of part 2 (Go 1.27.4, captured 2026-11-29; two runs identical apart from the random request URIs, codes and states):

```text
######## Part B: toy authorization server with PAR and RAR (Go standard library)
== Toy authorization server metadata (PAR and RAR fields)
  pushed_authorization_request_endpoint         "http://127.0.0.1:20513/par"
  require_pushed_authorization_requests         true
  authorization_details_types_supported         ["payment_initiation"]

== Pushing authorization requests (back channel, client authenticated)
  T1 no client authentication                          -> HTTP 401 invalid_client (client authentication failed)
  T2 unknown authorization_details type                -> HTTP 400 invalid_authorization_details (unknown authorization details type "crypto_withdrawal")
  T3 unknown field in payment_initiation               -> HTTP 400 invalid_authorization_details (unknown field "debtorOverride" for type payment_initiation)
  T4 request_uri inside a pushed request               -> HTTP 400 invalid_request (request_uri must not be pushed)
  T5 valid pushed request                              -> HTTP 201 request_uri=urn:ietf:params:oauth:re...cMQ5atRc expires_in=10, Cache-Control: no-cache, no-store

== Front channel: the browser carries only client_id and request_uri
[as] consent screen for client shop-app: pay INR 500.00 to Kirana Store (kirana@okbank); ignored URL parameters: [authorization_details redirect_uri]
  T6 Mallory appends a bigger amount and her redirect_uri -> 303 to https://app.example.com/callback?code=75uwxSlNiD4aJPkoLPzpAqHk...dXyAhflA&state=st-dtXG5Bn6QZE&iss=http://127.0.0.1:20513
  T7 same request_uri a second time                    -> HTTP 400 invalid_request (request_uri unknown or already used)
  T8 new pushed request                                -> HTTP 201 request_uri=urn:ietf:params:oauth:re...-BPwhO80 expires_in=10, Cache-Control: no-cache, no-store
  T9 request_uri presented with another client_id      -> HTTP 400 invalid_request (request_uri was pushed by a different client)
  T10 classic request without PAR                      -> HTTP 400 invalid_request (this server only accepts pushed authorization requests)
  T11 new pushed request, then wait 11 s               -> HTTP 201 request_uri=urn:ietf:params:oauth:re...shrogvYE expires_in=10, Cache-Control: no-cache, no-store
  T12 expired request_uri                              -> HTTP 400 invalid_request (request_uri expired)

== Token response and the payments API
  T13 token response: HTTP 200 token_type=Bearer authorization_details=[{"actions":["initiate"],"creditorAccount":"kirana@okbank","creditorName":"Kirana Store","instructedAmount":{"amount":"500.00","currency":"INR"},"type":"payment_initiation"}]
  T14 POST /payments amount=500.00                     -> HTTP 201 payment of INR 500.00 to Kirana Store accepted
  T15 POST /payments amount=50000.00                   -> HTTP 403 this payment is not covered by the token's authorization_details
```

### Reading part 2

- **T1 to T4: bad requests die before the user sees anything.** No client authentication, an unknown type, an unknown field and a nested `request_uri` are all refused at the back channel. With a classic request, the first two would only be noticed after Asha had been shown a consent screen.
- **T5: the reference** has the RFC's `urn:ietf:params:oauth:request_uri:` prefix, a 256-bit random part, a lifetime and `Cache-Control: no-store` so no cache keeps it.
- **T6: tampering has nothing to tamper with.** Mallory appended `authorization_details` with ₹50,000 and her own `redirect_uri`. The consent screen still said ₹500 to Kirana Store, the server logged both parameters as ignored, and the code went to the registered callback. The response carries `iss`, the RFC 9207 mix-up defence.
- **T7, T9, T12: replay, swap and expiry all fail.** The reference is single-use, bound to `shop-app`, and dead after its lifetime.
- **T10: PAR is mandatory here.** With `require_pushed_authorization_requests: true`, a classic URL request is refused, which closes the downgrade path (the PAR equivalent of RFC 9101 §10.5).
- **T13 to T15: RAR end to end.** The token response repeats the granted details, and the payments API accepts the ₹500 payment and refuses ₹50,000 with `403` and `insufficient_scope`, even though the token is valid. The resource server enforces the details, not a scope string.

## How it looks in Ory

| Feature | Hydra v26.2.0 (open source) | Practical route |
|---|---|---|
| PAR (RFC 9126) | Not available: no endpoint, no metadata | A BFF that keeps the request server-side reduces exposure, but there is no standard substitute. For a PAR requirement (FAPI 2.0), you need an authorization server that implements it |
| JAR (RFC 9101) | OpenID Connect request objects only: requires `openid` in the URL scope; URL parameters merged; `alg: none` accepted unless the client sets `request_object_signing_alg`; `aud` and `iss` not checked; `request_uri` must be in the client's `request_uris` and is fetched on every pass through `/oauth2/auth` | Register `request_object_signing_alg` (`ES256` or `RS256`), put every parameter you care about in the object, include `openid`, keep `request_uri` hosts under your control |
| RAR (RFC 9396) | Not available: parameter ignored, visible only in `request_url` | Model fine-grained permissions as scopes plus checks in your API, or carry details through your own consent app into `session.access_token` claims, knowing they are not integrity-protected on the way in |

> [!question] Verify against current documentation
> Ory's commercial editions (Ory Network and the Ory Enterprise License) ship later builds than open-source v26.2.0. If PAR or RAR is a hard requirement, check Ory's current documentation and release notes rather than assuming the open-source behaviour above.

> [!danger] Production-critical
> If you use request objects with Hydra, always set `request_object_signing_alg` on the client. Without it, demo step J9 shows that an unsigned (`alg: none`) object is accepted, and anyone can then put any parameters into it.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `404` on `/oauth2/par` against Hydra | Open-source Hydra has no PAR endpoint |
| Request object accepted but its `state` or `redirect_uri` ignored | URL scope lacks `openid`, so Hydra ignored the object (J10) |
| `error=error` "The error is unrecognizable" on a request object | Expired or not-yet-valid object; check clock skew and `exp` |
| `invalid_request_object` "uses signing algorithm 'none'" | Client registered with `request_object_signing_alg` but sent an unsigned object (this is the safe outcome) |
| `invalid_request_uri` "not whitelisted" | `request_uri` missing from the client's `request_uris` list |
| A PAR flow fails when the user reloads the consent page | Server enforces one-time use at page load instead of at authorization (FAPI 2.0 §5.3.2.2 note 3 recommends enforcing at authorization) |
| `invalid_request` "request_uri expired" for slow users | `expires_in` too short for users who switch browsers or devices |
| Payments API accepts amounts the user never approved | API checks the scope, not the `authorization_details` in the token |

## Debugging

- **Decode the request object.** Split on `.` and base64url-decode the header and payload ([[11 - JWT Anatomy]]). Check `alg`, `kid`, `typ`, `exp`, `aud` and that every security-relevant parameter is inside.
- **Compare what the login app sees.** In Hydra, `GET /admin/oauth2/auth/requests/login?login_challenge=…` returns `request_url` and `oidc_context`; they show which parameters actually took effect.
- **For PAR, log the reference life cycle**: pushed (client, time), first use, rejection reason. Most PAR bugs are lifetime or one-time-use bugs.
- **For RAR, log the granted details next to every API decision.** When an API refuses a request, the log should show which detail it compared against.

## When to use which

| Situation | Choice |
|---|---|
| Ordinary login or API access with coarse scopes | Classic request with PKCE; PAR is a bonus if your server has it |
| Request parameters contain personal data, or URLs get too long | PAR |
| Users approve specific transactions (payments, data-sharing consents) | RAR, transported by PAR (or JAR) |
| You need proof later that the client asked for exactly this | JAR signed request object, pushed via PAR |
| Regulated or high-value API | PAR is mandatory under FAPI 2.0 ([[06 - FAPI 2.0 Overview]]) |
| Your server is open-source Hydra | No PAR or RAR; use request objects carefully (signed, complete, with `openid`), or put a server that implements PAR in front of the high-value flows |

## Key takeaways

- The classic authorization request has no integrity, no confidentiality, a size limit, and no client authentication until it is too late.
- JAR signs the request; PAR moves it to an authenticated back channel and leaves the browser a single-use, short-lived, client-bound reference; RAR makes the request precise.
- RFC 9101 is stricter than OpenID Connect's request objects: signed only, request-object parameters only, matching `client_id`.
- Hydra v26.2.0 has no PAR and no RAR, and its request objects follow OpenID Connect rules: merged URL parameters, `none` accepted unless pinned, no `aud`/`iss` checks, ignored without `openid`.
- A resource server must enforce `authorization_details`; the toy payments API refused ₹50,000 on a valid token because the details said ₹500.

## Common misconceptions

- **"PAR encrypts the authorization request."** It keeps the request off the front channel; the back channel is protected by TLS and client authentication. Encryption of a request object is JWE, a different thing.
- **"A signed request object protects every parameter."** Only the parameters inside it, and with OpenID Connect-style servers such as Hydra, URL parameters it omits still apply.
- **"RAR replaces scopes."** It can be combined with them; RFC 9396 recommends one form per API.
- **"With PAR I no longer need PKCE or `state`."** The response still travels through the browser; RFC 9126 §7.5 recommends PKCE, `state` or `nonce` against request URI swapping.
- **"`request_uri` in JAR and in PAR are the same thing."** In JAR it is a URL the server fetches from the client; in PAR it is a reference the server issued itself.

## Self-check questions

1. Name the three problems with front-channel authorization requests that RFC 9126 lists, and the fourth problem about client authentication.
2. In the Hydra probe, which step shows URL-parameter merging, and which RFC 9101 sentence does it contradict?
3. Why did J10 produce `state-from-url`?
4. What four properties must a PAR `request_uri` have according to RFC 9126?
5. In the toy, Mallory's tampered URL in T6 still produced a code. Why is that not a vulnerability?
6. Where must `authorization_details` be enforced, and what did the toy API return for an amount the user had not approved?

> [!success]- Answers
> 1. No integrity (parameters can be modified), no confidentiality (they leak to logs and referrers), and size limits. Fourth: the server cannot authenticate the client until the token request, after the user has seen the consent screen.
> 2. J3: `login_hint` from the URL, absent from the object, reached the login app. RFC 9101 §6.3: "The authorization server MUST only use the parameters in the Request Object, even if the same parameter is provided in the query parameter."
> 3. The URL scope did not contain `openid`, so Hydra's request-object code returned early and processed the plain URL parameters, ignoring the object.
> 4. Unguessable (cryptographically random part), bound to the client that pushed it, short-lived (expired values rejected), and single-use (SHOULD).
> 5. The server used only the pushed parameters: consent showed ₹500 to Kirana Store and the code went to the registered callback. Mallory's extra parameters were ignored, and the code is useless to her without the client's credentials and PKCE verifier.
> 6. At the resource server (the payments API), for every request, against the details bound to the token. The toy returned `403` with `insufficient_scope` and "this payment is not covered by the token's authorization_details".

## Exercises

1. Extend the toy so that `shop-app` can push a signed JAR request object (RFC 9126 §3). Verify the signature with a registered public key and refuse `alg: none`.
2. Change the toy to allow one reload: accept a second use of a `request_uri` within 5 seconds if it comes from the same browser session. What exactly do you bind it to?
3. In the Hydra part, add a probe where the request object's `client_id` differs from the URL's `client_id`. Predict the result from `fosite/authorize_request_handler.go` first.
4. Add a second RAR type, `account_information` with `actions: ["read_balances"]`, and make the toy API refuse payments for a token that only has that type.
5. Write the consent-screen text your toy should show for a multi-entry `authorization_details` array, following RFC 9396 §3.1.

## What changed in your mental model?

Before: the authorization request is a URL, and its parameters are what the client asked for. After: the URL is an untrusted channel. Either the parameters are signed (JAR), or they never travel through the browser (PAR), and when the request is about a specific transaction (RAR) one of those protections is mandatory. "Supports request objects" can mean the strict RFC 9101 rules or the looser OpenID Connect rules, and a five-minute probe tells you which.

## Can you explain this to a teammate?

Your teammate wants to add a "max amount" parameter to the payment app's authorization URL so the consent screen can show it. Explain in two minutes why that is unsafe on its own, and what PAR plus RAR changes, using steps T6 and T15 of the demo.

## Red-team this design

> A payments app sends `scope=payments&max_amount=500&payee=kirana@okbank` in the authorization URL. The authorization server shows these on the consent screen and issues a token with scope `payments`. The payments API checks for the `payments` scope. To "secure" the request, the team adds a signed request object containing `client_id`, `redirect_uri` and `scope`, and sends `max_amount` and `payee` as URL parameters because "they are just display values". The server is Hydra, and the client has no `request_object_signing_alg`.

What can go wrong?

> [!success]- Discussion
> - **Amount and payee in the URL:** Mallory edits them; with Hydra's OpenID Connect-style merging, URL parameters absent from the object still apply.
> - **Signed object without the sensitive values:** the signature protects the wrong parameters.
> - **No `request_object_signing_alg`:** Hydra accepts an unsigned object (J9), so the signature is optional for the attacker.
> - **Scope check only at the API:** a `payments` token can pay anyone any amount; the API never sees what Asha approved.
> - **Better design:** RAR `payment_initiation` details, pushed via PAR to a server that supports both, consent built from the pushed details, token response and JWT carrying the granted details, and an API that compares each payment with them. If the server must remain open-source Hydra, put everything in a signed request object with a pinned algorithm and enforce the amount in your own consent and API layers, and treat this as a known gap.

## Common interview and system-design question

*"How would you secure an OAuth flow where the user approves a specific payment?"* A strong answer identifies the front channel as untrusted; proposes RAR to describe the payment, PAR to deliver it over an authenticated back channel with a single-use, short-lived, client-bound reference (or JAR when non-repudiation matters); keeps PKCE and `state`; returns the granted details in the token response and the access token; and makes the payments API enforce them. Strong candidates mention `require_pushed_authorization_requests` against downgrade, the difference between RFC 9101 and OpenID Connect request objects, and that FAPI 2.0 makes PAR mandatory.

## What to build next

Do exercise 1, then read [[03 - Resource Indicators and Audience]]: once a request says *what* the client may do, the next question is *where* the resulting token may be used.

**Next:** [[03 - Resource Indicators and Audience]]
