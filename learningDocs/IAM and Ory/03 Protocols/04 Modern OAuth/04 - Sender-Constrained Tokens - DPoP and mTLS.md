#iam-ory #protocols #hydra

# Sender-constrained tokens: DPoP and mTLS

> [!abstract] What you will learn
> - Why a bearer token is a cash note, and what "sender-constrained" (proof-of-possession) means: the token works only together with a private key the client holds.
> - DPoP (Demonstrating Proof of Possession, RFC 9449): a signed proof per HTTP request, the `cnf.jkt` binding, replay limits and server nonces.
> - Mutual TLS certificate-bound tokens (RFC 8705): binding a token to the client's TLS certificate with `cnf.x5t#S256`.
> - A Go demo that implements both and shows a stolen token failing as a bearer token, with Mallory's key, with a replayed proof, on another endpoint and from a machine without the certificate.
> - What Ory Hydra v26.2.0 does with a DPoP header (nothing), and where the open-source route lies.
> - When to choose DPoP, when mTLS, and what neither protects against.

## The problem

Every access token in the earlier chapters is a **bearer token**: RFC 6750 defines it as a token that "any party in possession of" can use "in any way that any other party in possession of it can" ([RFC 6750 §1.2](https://www.rfc-editor.org/rfc/rfc6750#section-1.2)). Whoever holds it is the client. Tokens leak through logs, proxies, compromised resource servers, browser storage and backups ([[08 - Open Redirects, Fixation, Hijacking and Replay]]). Short lifetimes and audiences ([[03 - Resource Indicators and Audience]]) limit the damage; they do not stop Mallory from using the token she has.

A **sender-constrained** token is bound to a key that only the legitimate client holds. To use the token, the client must prove possession of the key on every request. A stolen token without the key is worthless. RFC 9700 §2.2.1: "Authorization and resource servers SHOULD use mechanisms for sender-constraining access tokens, such as mutual TLS for OAuth 2.0 [RFC8705] or OAuth 2.0 Demonstrating Proof of Possession (DPoP) [RFC9449]". FAPI 2.0 makes it mandatory ([[06 - FAPI 2.0 Overview]]).

Both mechanisms use the same idea from [RFC 7800](https://www.rfc-editor.org/rfc/rfc7800): the token carries a **confirmation** (`cnf`) claim naming the key, and the resource server checks that the request was made by whoever holds that key.

## DPoP: a signed proof on every request

[RFC 9449](https://www.rfc-editor.org/rfc/rfc9449) (September 2023) works at the application layer, so it needs no special TLS setup and works from browsers, mobile apps and CLIs.

The client generates a key pair (for example ES256, an elliptic-curve key). For every HTTP request to the token endpoint or to an API it creates a **DPoP proof**: a small JWT signed with the private key, sent in a `DPoP` header. Its header carries the public key itself:

```json
{"typ": "dpop+jwt", "alg": "ES256", "jwk": {"kty": "EC", "crv": "P-256", "x": "...", "y": "..."}}
```

Its claims describe the request it accompanies (§4.2):

| Claim | Meaning |
|---|---|
| `jti` | Unique ID for this proof, at least 96 bits of randomness, for replay detection |
| `htm` | HTTP method of this request |
| `htu` | Target URI of this request, without query and fragment |
| `iat` | Creation time |
| `ath` | Base64url SHA-256 hash of the access token (only when calling an API with a token) |
| `nonce` | A value the server provided in a `DPoP-Nonce` header, when it asks for one |

The flow:

```mermaid
sequenceDiagram
    participant C as Client (holds private key)
    participant AS as auth.example.com
    participant RS as api.example.com
    C->>AS: POST /token + DPoP: proof(htm=POST, htu=/token)
    Note over AS: Verify proof with the jwk in its header, compute the key's thumbprint
    AS-->>C: token_type=DPoP, access token with cnf.jkt = thumbprint
    C->>RS: GET /accounts, Authorization: DPoP token, DPoP: proof(htm=GET, htu=/accounts, ath=hash(token))
    Note over RS: Verify proof, check htm, htu, iat, jti unseen, ath matches, thumbprint(jwk) == cnf.jkt
    RS-->>C: 200
```

The authorization server binds the token to the thumbprint of the public key ([RFC 7638](https://www.rfc-editor.org/rfc/rfc7638) JWK Thumbprint: SHA-256 over the key's required members in a canonical JSON form). In a JWT access token that is `"cnf": {"jkt": "<thumbprint>"}` (§6.1); with introspection, the same member appears in the response (§6.2). The token response says `"token_type": "DPoP"` (§5), and the client then sends `Authorization: DPoP <token>` instead of `Bearer` (§7.1).

The resource server's checks, from §4.3 and §7.1, in short: exactly one well-formed `DPoP` header; `typ` is `dpop+jwt`; `alg` is an asymmetric algorithm it accepts (never `none`, never a symmetric MAC); the signature verifies with the embedded `jwk`, which must not contain a private key; `htm` and `htu` match this request; `iat` (or the server nonce) is recent; `ath` equals the hash of the presented token; and the thumbprint of the proof's key equals the token's `cnf.jkt`. "The resource server MUST NOT grant access to the resource unless all checks are successful" (§7.1).

Three more rules matter in practice:

- **No downgrade to Bearer.** A resource server that accepts both schemes "MUST reject a DPoP-bound access token received as a bearer token" (§7.2). Otherwise Mallory just sends the stolen token as `Bearer`.
- **Replay.** A captured proof can be replayed at the same URL until it expires, so servers "MUST only accept DPoP proofs for a limited time after their creation" and can store each `jti` for that window to reject duplicates (§11.1).
- **Server nonces.** Instead of trusting the client's clock, a server can return `DPoP-Nonce` with an `use_dpop_nonce` error and require the nonce in the next proofs (§8 for the authorization server, §9 for resource servers). This also stops proofs pre-generated for future use (§11.2).

The authorization server advertises support with `dpop_signing_alg_values_supported` (§5.1). It can also bind the authorization code itself to the key with the `dpop_jkt` authorization request parameter (§10), which FAPI 2.0 requires servers that use DPoP to support (FAPI 2.0 Security Profile §5.3.2.1).

## mTLS: the TLS certificate is the key

[RFC 8705](https://www.rfc-editor.org/rfc/rfc8705) (February 2020) does the same with mutual TLS, where the client presents an X.509 certificate during the TLS handshake. It defines two things:

- **Client authentication with a certificate** (§2), instead of a client secret. `tls_client_auth` validates the certificate chain against a certificate authority (CA) and matches one subject name; `self_signed_tls_client_auth` matches the certificate against ones the client registered (in `jwks` or at `jwks_uri`), no CA involved.
- **Certificate-bound access tokens** (§3). When the client fetched the token over mutual TLS, the server puts the SHA-256 thumbprint of the certificate into the token: `"cnf": {"x5t#S256": "<base64url SHA-256 of the DER certificate>"}` (§3.1). The client must call the API "over a mutually authenticated TLS connection using the same certificate", and the API "MUST obtain, from its TLS implementation layer, the client certificate used for mutual TLS and MUST verify that the certificate matches the certificate associated with the access token" (§3).

The token type stays `Bearer` on the wire; the binding is enforced by the TLS layer underneath. Proof of possession happens once per connection, in the handshake, rather than once per request.

Server metadata: `tls_client_certificate_bound_access_tokens` (§3.3) and `mtls_endpoint_aliases` (§5), a separate set of endpoint URLs for mutual TLS so that browsers never hit a server that asks for a certificate.

> [!warning] Trap: TLS termination
> mTLS binding needs the application to see the client certificate. If a load balancer or ingress terminates TLS, it must validate the certificate and forward it (or its hash) to the application over a trusted channel. RFC 8705 §6.5 leaves the method "out of scope", which is why this is where mTLS deployments break. Never trust a certificate header that an outside client could set itself.

## What each party trusts

| Party | Bearer token | DPoP | mTLS |
|---|---|---|---|
| Authorization server | Client authentication at the token endpoint | Plus the proof's signature, binding `cnf.jkt` | The TLS handshake, binding `cnf.x5t#S256` |
| Resource server | Signature, `aud`, `exp` | Plus a fresh, unused proof for this method and URL, signed by the bound key | Plus the certificate on this TLS connection matching the bound thumbprint |
| Client | That the token never leaks | That the private key never leaks | That the certificate's private key never leaks |
| Mallory with a stolen token | Full access until `exp` | Nothing without the private key | Nothing without the private key |

## Seeing it: binding, then stealing

The demo in `demos/03-protocols/04-04-dpop-mtls/` implements both mechanisms with the Go standard library: a DPoP authorization server and API on ports 20530 and 20531, and an mTLS authorization server and API on 20532 and 20533 using certificates generated in memory at start-up. Asha's client obtains bound tokens; Mallory steals them. Then Hydra v26.2.0 is asked for a token with a valid DPoP header.

> [!warning] Toy code
> The servers accept one hard-coded client, issue tokens with client credentials only, keep the `jti` cache in memory without expiry, use plain HTTP for the DPoP part, and register Asha's certificate in a Go map. [[Lab 19 - Sender-Constrained Tokens with DPoP]] builds a fuller version.

The resource server's DPoP check, the core of RFC 9449 §4.3 (`dpop.go`):

```go
func (c *dpopChecker) check(r *http.Request, selfURL, accessToken string) (jkt string, err error) {
	vals := r.Header.Values("DPoP")
	if len(vals) != 1 {
		return "", errors.New("exactly one DPoP header required")
	}
	h, p, input, sig, err := parse(vals[0])
	if err != nil {
		return "", err
	}
	if h["typ"] != "dpop+jwt" {
		return "", errors.New("typ is not dpop+jwt")
	}
	if h["alg"] != "ES256" {
		return "", fmt.Errorf("alg %v not accepted", h["alg"])
	}
	j, _ := h["jwk"].(map[string]any)
	pub, err := keyFromJWK(j) // refuses anything but a public P-256 key
	if err != nil {
		return "", err
	}
	if !verifyES256(pub, input, sig) {
		return "", errors.New("signature does not verify with the jwk in the header")
	}
	if p["htm"] != r.Method {
		return "", fmt.Errorf("htm %v does not match %s", p["htm"], r.Method)
	}
	if p["htu"] != selfURL {
		return "", fmt.Errorf("htu %v does not match %s", p["htu"], selfURL)
	}
	iat, _ := p["iat"].(float64)
	if age := time.Since(time.Unix(int64(iat), 0)); age > c.window || age < -5*time.Second {
		return "", fmt.Errorf("iat is %ds away from now, outside the %ds window", int(age.Seconds()), int(c.window.Seconds()))
	}
	if accessToken != "" {
		sum := sha256.Sum256([]byte(accessToken))
		if p["ath"] != b64.EncodeToString(sum[:]) {
			return "", errors.New("ath does not match the access token")
		}
	}
	jti := str(p, "jti")
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, dup := c.seen[jti+" "+selfURL]; dup {
		return "", errors.New("jti already used: replayed proof")
	}
	c.seen[jti+" "+selfURL] = time.Now()
	return thumbprint(j), nil
}
```

The API handler adds the two binding rules: a token with `cnf` sent as `Bearer` is refused, and the proof's thumbprint must equal `cnf.jkt`:

```go
cnf, _ := c["cnf"].(map[string]any)
switch {
case cnf != nil && strings.EqualFold(scheme, "Bearer"):
	deny(w, `DPoP error="invalid_token", algs="ES256"`, "DPoP-bound token presented as a bearer token")
	return
case cnf != nil:
	jkt, err := rsChecker.check(r, rsURL+r.URL.Path, tok)
	if err != nil {
		deny(w, `DPoP error="invalid_dpop_proof", algs="ES256"`, err.Error())
		return
	}
	if jkt != cnf["jkt"] {
		deny(w, `DPoP error="invalid_token", algs="ES256"`, "proof key does not match cnf.jkt")
		return
	}
}
```

The mTLS API needs only the TLS connection state:

```go
cnf, _ := c["cnf"].(map[string]any)
if got := x5t(r.TLS.PeerCertificates[0]); cnf["x5t#S256"] != got {
	deny(w, `Bearer error="invalid_token"`, "client certificate does not match cnf.x5t#S256")
	return
}
```

`x5t` is the SHA-256 of the certificate's DER bytes, base64url-encoded. Both TLS servers use `tls.RequireAnyClientCert`, the right mode for the self-signed method, where the server matches the certificate itself instead of validating a chain.

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
go build -o demo . || exit 1
echo "######## Part A: sender-constrained tokens, Go $(go env GOVERSION) standard library"
./demo toy
echo
echo "######## Part B: Hydra $($HYDRA version | sed -n 's/^Version: *//p') (strategies.access_token: jwt)"
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > hydra.log 2>&1 &
PID=$!
until curl -sf http://127.0.0.1:20535/health/ready > /dev/null; do sleep 0.2; done
./demo hydra
kill $PID; wait $PID 2>/dev/null
rm -f demo
```

Output (Go 1.27.4, Ory Hydra v26.2.0, captured 2026-11-29; two runs identical apart from the key thumbprints, which change with every generated key and certificate):

```text
######## Part A: sender-constrained tokens, Go go1.27.4 standard library
== DPoP (RFC 9449): toy authorization server :20530, resource server :20531
  D1   token request DPoP proof header:  {"alg":"ES256","jwk":{"crv":"P-256","kty":"EC","x":"...","y":"..."},"typ":"dpop+jwt"}
       token request DPoP proof payload: {"htm":"POST","htu":"http://127.0.0.1:20530/token","iat":"...","jti":"..."}
       token response: HTTP 200 token_type=DPoP; access token cnf={"jkt":"V83VCaNyY5kPNWKlObZAPSuQQNonFgqBJZfleDC6gvc"}
       RFC 7638 thumbprint of Asha's public key:  V83VCaNyY5kPNWKlObZAPSuQQNonFgqBJZfleDC6gvc
  D2   Asha: DPoP token + fresh proof                       -> 200 ok: GET /accounts for app
  D3   Mallory: stolen token as a Bearer token              -> 401 DPoP-bound token presented as a bearer token | WWW-Authenticate: DPoP error="invalid_token", algs="ES256"
  D4   Mallory: stolen token, proof signed with her key     -> 401 proof key does not match cnf.jkt | WWW-Authenticate: DPoP error="invalid_token", algs="ES256"
  D5   Mallory: replays Asha's captured request (D2)        -> 401 jti already used: replayed proof | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  D6   Mallory: captured proof on POST /transfer            -> 401 htm GET does not match POST | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  D7   token + proof made 2 minutes ago                     -> 401 iat is 120s away from now, outside the 60s window | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  D8   token without any DPoP header                        -> 401 exactly one DPoP header required | WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="ES256"
  D9   Asha: new proof for POST /transfer                   -> 200 ok: POST /transfer for app

== mTLS certificate-bound tokens (RFC 8705): toy authorization server :20532, resource server :20533
  M1   token over mTLS with Asha's certificate: HTTP 200 token_type=Bearer cnf={"x5t#S256":"laokH2A5XAsDRkbmhEVhiSMGoTzn8F4bkFXm5dr_RIQ"}
       SHA-256 of Asha's certificate (DER), base64url:  laokH2A5XAsDRkbmhEVhiSMGoTzn8F4bkFXm5dr_RIQ
  M2   Mallory asks for a token as client app               -> 401 {"error":"invalid_client","error_description":"certificate does not match the registered one"}
  M3   Asha: token over TLS with her certificate            -> 200 ok: GET /accounts for app
  M4   Mallory: stolen token, her own certificate           -> 401 client certificate does not match cnf.x5t#S256 | WWW-Authenticate: Bearer error="invalid_token"
  M5   Mallory: stolen token, no client certificate         -> connection failed: certificate required

######## Part B: Hydra v26.2.0 (strategies.access_token: jwt)
  discovery dpop_signing_alg_values_supported          null
  discovery tls_client_certificate_bound_access_tokens null
  discovery mtls_endpoint_aliases                      null
  discovery token_endpoint_auth_methods_supported      ["client_secret_post","client_secret_basic","private_key_jwt","none"]
  H1   token request with a valid DPoP header: HTTP 200 token_type=bearer, cnf in token: false
  H2   introspection of that token (no key presented): active=true, cnf=null
```

### Reading the output

- **D1: the binding.** The token request carried a proof for `POST /token`. The server answered `token_type=DPoP` and put the RFC 7638 thumbprint of Asha's public key into `cnf.jkt`; the two lines show the same value.
- **D2 and D9: the legitimate client** creates a new proof for each request and passes.
- **D3: the downgrade attempt.** Mallory sent the stolen token as `Bearer`. The API refused it because the token is bound, as RFC 9449 §7.2 requires. An API that "supports DPoP" but forgets this rule is no better than a bearer-only API.
- **D4: her own key.** Mallory can make perfectly valid proofs, but with her key, whose thumbprint is not in the token.
- **D5, D6, D7: reusing Asha's proof.** An exact replay fails on the `jti` cache; moving the proof to another endpoint fails on `htm` (and would fail on `htu`); an old proof fails the time window. Each check covers a different capture scenario.
- **D8: no proof at all** is refused with `invalid_dpop_proof`.
- **M1: mTLS binding.** The token is a normal `Bearer` token whose `cnf.x5t#S256` equals the hash of Asha's certificate.
- **M2: certificate as client authentication.** Mallory's certificate is not the one registered for `app` (the self-signed method of RFC 8705 §2.2).
- **M4, M5: the stolen token** fails over a connection with another certificate, and without any certificate the TLS handshake itself fails ("certificate required" is the TLS 1.3 alert), before HTTP begins.
- **H1, H2: Hydra ignores DPoP.** Discovery advertises neither DPoP nor mTLS binding, a token request with a valid proof gets an ordinary `bearer` token without `cnf`, and introspection reports it active for anyone. A client that assumes DPoP is in force because it sent the header is wrong; it must check `token_type` in the response.

## How it looks in Ory

Hydra v26.2.0 implements neither DPoP nor RFC 8705. A search of its source, including the bundled fosite library, finds no DPoP header handling, no `cnf` claim, and no `tls_client_auth` or `self_signed_tls_client_auth` methods; discovery's `token_endpoint_auth_methods_supported` lists only `client_secret_post`, `client_secret_basic`, `private_key_jwt` and `none` (`oauth2/handler.go` `discoverOidcConfiguration`). The closest Hydra feature is `private_key_jwt` client authentication ([[02 - Roles, Clients and Client Authentication]]), which proves key possession at the token endpoint but does not bind the issued token.

Options with open-source Ory:

| Goal | Route |
|---|---|
| Stolen browser tokens must be useless | Keep tokens out of the browser with a BFF ([[10 - Tokens vs Sessions]]); the token never leaves your server |
| Service-to-service tokens bound to workloads | Mutual TLS between services at the network layer (service mesh, SPIFFE identities, [[04 - mTLS and SPIFFE]]), with Hydra tokens kept short-lived and audience-restricted |
| API must enforce DPoP | Put the DPoP check in a gateway or middleware you control and bind tokens yourself; Hydra cannot put `cnf` into its tokens, so you would need your own token issuer or a token-exchange step |
| Regulatory requirement (FAPI 2.0) | An authorization server that implements DPoP or RFC 8705; Hydra v26.2.0 does not meet it ([[06 - FAPI 2.0 Overview]]) |

> [!question] Verify against current documentation
> [[08 - Open Redirects, Fixation, Hijacking and Replay]] in Module 02 already found no DPoP or certificate-bound token code in the Kratos and Hydra v26.2.0 sources. Ory's commercial builds move faster than the open-source releases; if DPoP matters to you, check Ory's current documentation and release notes before deciding.

## Choosing between DPoP and mTLS

| Property | DPoP | mTLS |
|---|---|---|
| Layer | HTTP (a header per request) | TLS (once per connection) |
| Works from browsers | Yes, with a WebCrypto key that is non-extractable | Practically no: client certificates in browsers are a poor user experience |
| Works through TLS-terminating proxies | Yes, the proof is in the HTTP request | Only if the proxy forwards the certificate safely |
| Per-request overhead | One signature by the client and one verification plus a `jti` lookup by the server | None after the handshake |
| Replay protection | `jti` cache, short window, optional server nonce | Inherent in TLS |
| Key management | Client generates keys freely; no PKI | Certificates, possibly a PKI, rotation |
| Typical use | Mobile apps, single-page apps, CLIs, public clients | Server-to-server, banks and open banking, service meshes |
| Binds refresh tokens for public clients | Yes (§5) | Yes for public clients (RFC 8705 §4) |

Neither helps if the attacker runs code inside the client. RFC 9449 §11.4: "If an adversary is able to run code in the client's execution context, the security of DPoP is no longer guaranteed." With a non-extractable key Mallory cannot copy the key, but "the adversary can, however, create new DPoP proofs as long as the client is online". Sender-constraining protects tokens in transit and at rest; it does not replace XSS defences ([[07 - XSS, Clickjacking and CSP]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| `invalid_dpop_proof` on every request behind a proxy | `htu` computed from the internal URL instead of the public one |
| Intermittent `invalid_dpop_proof` "iat outside window" | Client clock skew; use server nonces (§8, §9) |
| Legitimate retries rejected as replays | Client reuses a proof on retry; generate a new proof (new `jti`) per attempt |
| Bound tokens work as `Bearer` | API forgot RFC 9449 §7.2 or does not look at `cnf` |
| Client believes it has DPoP tokens but they work for anyone | Server ignored the DPoP header (Hydra) and returned `token_type: bearer`; the client did not check |
| mTLS-bound tokens fail after moving behind a load balancer | Certificate not forwarded, or the application reads a header the load balancer does not set |
| All clients break on a certificate renewal | Tokens bound to the old certificate; RFC 8705 §6.3 discusses expiry; refresh tokens after renewal |

## Debugging

- **Decode the proof and the token side by side.** Compute the RFC 7638 thumbprint of the proof's `jwk` and compare it with `cnf.jkt`; compute the SHA-256 of the token and compare it with `ath`.
- **Log `htm`, `htu` and the server's own view of the request.** Mismatched schemes, hosts, ports or trailing slashes cause most DPoP failures.
- **Check `token_type` in every token response.** `DPoP` means bound; `bearer` means the server did not bind it.
- **For mTLS, inspect the handshake:** `openssl s_client -connect api.example.com:443 -cert client.crt -key client.key` shows whether the server requests a certificate and which CAs it accepts.

## When to use which

| Situation | Choice |
|---|---|
| Confidential web app with a BFF | Tokens stay server-side; DPoP optional, mTLS to the API if your network supports it |
| Single-page app that must hold tokens | DPoP with a non-extractable WebCrypto key, short token lifetimes, strict CSP |
| Mobile app or CLI | DPoP with a key in the platform keystore; bind refresh tokens too |
| Server-to-server in a regulated ecosystem | mTLS (often required by the ecosystem) or DPoP |
| Service mesh already issuing workload certificates | mTLS binding fits naturally |
| Authorization server without support (Hydra v26.2.0) | BFF, short-lived audience-restricted tokens, network mTLS; or a different server for flows that need binding |

## Key takeaways

- Bearer tokens work for whoever holds them; sender-constrained tokens work only with a key the client holds.
- DPoP binds a token to a public key thumbprint (`cnf.jkt`) and requires a fresh signed proof per request covering method, URI, time and the token hash.
- mTLS binds a token to the client certificate's thumbprint (`cnf.x5t#S256`) and enforces it through the TLS handshake.
- A DPoP-aware API must reject bound tokens sent as `Bearer`, or the binding is decoration.
- Hydra v26.2.0 supports neither; it silently ignores a DPoP header and returns a bearer token.
- Neither mechanism stops malicious code running inside the client.

## Common misconceptions

- **"DPoP encrypts the token."** The token travels as before; the proof only proves possession of the key.
- **"Sending a DPoP header means my tokens are bound."** Only if the server returns `token_type: DPoP`. Hydra returns `bearer`.
- **"mTLS client authentication and certificate-bound tokens are the same."** They are separate features of RFC 8705; you can bind tokens with either client authentication method.
- **"A DPoP proof cannot be replayed."** It can, at the same method and URL, until the server's window closes, unless the server tracks `jti` or uses nonces.
- **"Sender-constrained tokens make XSS harmless."** Malicious code in the client can still make proofs while it runs.

## Self-check questions

1. What five claims and three header fields does a DPoP proof carry when calling an API?
2. In D3, why must the API refuse the token, and which RFC 9449 section requires it?
3. D5, D6 and D7 each reuse Asha's proof. Which check stops each one?
4. Where does an mTLS-protected API get the certificate it compares with `cnf.x5t#S256`, and why can't it be an HTTP header from the client?
5. What did Hydra do with the DPoP header in H1, and how should a client detect that?
6. When would you choose mTLS over DPoP?

> [!success]- Answers
> 1. Claims: `jti`, `htm`, `htu`, `iat`, `ath` (plus `nonce` when the server asks). Header: `typ: dpop+jwt`, `alg`, `jwk` (the public key).
> 2. The token is DPoP-bound (`cnf` present). Accepting it as `Bearer` would let anyone with the token use it without the key. RFC 9449 §7.2: such a resource server "MUST reject a DPoP-bound access token received as a bearer token".
> 3. D5: the `jti` replay cache. D6: `htm` (the proof says `GET`, the request is `POST`). D7: the `iat` time window.
> 4. From its own TLS stack: the certificate presented in the handshake of the current connection (RFC 8705 §3). A header can be set by anyone, so it proves nothing unless a trusted TLS-terminating proxy set it after validating the certificate and the application only accepts it from that proxy.
> 5. Nothing: it issued an ordinary bearer token without `cnf`. The client should check `token_type` in the token response; `bearer` instead of `DPoP` means the token is not bound.
> 6. For server-to-server traffic where certificates already exist (an open-banking PKI, a service mesh), where no browser is involved, and where per-request signatures are unwanted; also where the ecosystem mandates it.

## Exercises

1. Add server nonces to the toy API (RFC 9449 §9): answer the first request with `401`, `WWW-Authenticate: DPoP error="use_dpop_nonce"` and a `DPoP-Nonce` header, and require the nonce in the next proof. Show that a proof pre-generated before the nonce was issued fails.
2. Implement `dpop_jkt` (§10) in a toy authorization endpoint and show that a code issued for one key cannot be redeemed with a proof from another.
3. Move the toy mTLS API behind a TLS-terminating proxy (for example a Go reverse proxy) that forwards the certificate in a header. Then show how a client that talks to the API directly could forge that header, and fix it.
4. Make the toy `jti` cache expire entries after the time window, and measure its memory for 10,000 requests per second for one minute.
5. Do [[Lab 19 - Sender-Constrained Tokens with DPoP]].

## What changed in your mental model?

Before: protecting a token means keeping it secret. After: a token can be made worthless without the key that goes with it. DPoP does it per request at the HTTP layer; mTLS does it per connection at the TLS layer. In both cases the resource server must actively check the binding, including refusing the bearer downgrade, and the client must check that the server actually bound the token. Hydra v26.2.0 does not, so in an all-Ory open-source stack, sender-constraining comes from architecture (BFF, mesh mTLS), not from the token.

## Can you explain this to a teammate?

A teammate says "we log full request headers for debugging, but tokens expire in an hour, so it's fine". Using D3 to D5 of the demo, explain in two minutes what an attacker with those logs can do today, what DPoP would change, and what it would not.

## Red-team this design

> A mobile banking app sends a DPoP header with every request. The authorization server returns `token_type: bearer`, which the app ignores. The API accepts `Authorization: DPoP` and `Authorization: Bearer` alike and verifies DPoP proofs when present, without tracking `jti`. Proofs are accepted if `iat` is within 24 hours to tolerate bad phone clocks. The DPoP private key is stored in the app's shared preferences.

What can go wrong?

> [!success]- Discussion
> - **Server returned `bearer`:** tokens are not bound at all; the DPoP headers are theatre. The app must check `token_type` and refuse to proceed (or alert) when binding is required.
> - **API accepts `Bearer` for any token:** even bound tokens can be downgraded (RFC 9449 §7.2).
> - **Proofs optional and `jti` not tracked:** a captured request can be replayed.
> - **24-hour window:** captured proofs stay replayable for a day; use server nonces instead of a huge window (§8, §9, §11.1).
> - **Key in shared preferences:** extractable from backups and rooted devices; use the platform keystore with a non-exportable key.
> - **Fix:** an authorization server that binds tokens (`token_type: DPoP`, `cnf.jkt`), an API that requires DPoP for bound tokens and refuses the bearer downgrade, `jti` tracking within a short window plus nonces, and hardware-backed keys.

## Common interview and system-design question

*"How do you make a stolen access token useless?"* A strong answer starts with bearer semantics, then explains sender-constraining via `cnf`: DPoP (per-request signed proofs covering method, URI, time and token hash, `cnf.jkt`, refusal of the bearer downgrade, `jti` and nonce replay defences) and mTLS (certificate thumbprint `cnf.x5t#S256`, TLS-layer enforcement, proxy pitfalls). It compares the two for browsers, mobile and server-to-server, notes that neither stops code running inside the client, and adds the complementary controls: short lifetimes, audience restriction and keeping tokens out of browsers. Strong candidates check whether their authorization server supports either (Hydra v26.2.0 does not) and say what they would do instead.

## What to build next

Do exercise 1, then read [[05 - Step-Up Authentication Challenge]]: once a token is bound to the right client, an API may still need to know that the *user* proved themselves strongly enough for this particular request.

**Next:** [[05 - Step-Up Authentication Challenge]]
