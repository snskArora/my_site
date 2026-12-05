#iam-ory #protocols #hydra

# Discovery, JWKS and key rotation

> [!abstract] What you will learn
> - What the discovery document at `/.well-known/openid-configuration` contains, which members are required, and how its URL is built from the issuer.
> - Why the issuer comparison of Discovery §4.3 is the anchor of the whole trust chain, and how a look-alike discovery document tries to break it.
> - The JSON Web Key Set (JWKS) and how a relying party should cache it: refetch on an unknown key ID, rate-limit the refetch, and expire the cache.
> - Captured on Hydra v26.2.0: its full discovery document, a capability it advertises but refuses (`plain` PKCE), an ID token key rotation seen through `go-oidc`, and twenty forged tokens causing twenty JWKS downloads.
> - Why a deleted signing key kept working in a long-running verifier, and what that means for emergency key revocation.
> - Hydra's key sets, key admin API and the configuration that shapes its discovery document.

## The problem

A relying party (RP) needs four facts about its OpenID Provider (OP) before the first login: where to send the user (authorization endpoint), where to exchange the code (token endpoint), which keys sign ID tokens (the JWKS), and what the provider supports (algorithms, scopes, logout). Hard-coding them works until the provider moves an endpoint or rotates a key, and then every login breaks at once.

OpenID Connect Discovery puts all of this in one JSON document at a predictable URL. That makes discovery the root of trust: whoever controls what your RP believes the discovery document says controls which keys it trusts, and therefore who can log in as anyone. Two questions follow. How does the RP know it fetched the *right* document? And how does it keep its copy of the keys current without either breaking on rotation or hammering the provider?

## The discovery document

### Where it lives

[OpenID Connect Discovery 1.0](https://openid.net/specs/openid-connect-discovery-1_0.html) (incorporating errata set 2, 15 December 2023) §4: "OpenID Providers supporting Discovery MUST make a JSON document available at the path formed by concatenating the string /.well-known/openid-configuration to the Issuer". For an issuer with a path, "any terminating / MUST be removed before appending /.well-known/openid-configuration" (§4.1):

| Issuer | Discovery URL |
|---|---|
| `https://auth.example.com` | `https://auth.example.com/.well-known/openid-configuration` |
| `https://auth.example.com/tenant-a` | `https://auth.example.com/tenant-a/.well-known/openid-configuration` |

The OAuth equivalent, [RFC 8414](https://www.rfc-editor.org/rfc/rfc8414) (OAuth 2.0 Authorization Server Metadata), uses a different construction: the well-known string is inserted "between the host component and the path component", so the second issuer above would publish at `https://auth.example.com/.well-known/oauth-authorization-server/tenant-a` (§3). For issuers without a path, both URLs sit at the root.

Discovery §2 also defines *issuer discovery*: starting from a user identifier such as `asha@example.com`, a WebFinger query finds the issuer. Almost no deployment uses it; RPs are configured with the issuer URL directly.

### What it must contain

Discovery §3 marks these members as REQUIRED: `issuer`, `authorization_endpoint`, `token_endpoint` ("unless only the Implicit Flow is used"), `jwks_uri`, `response_types_supported`, `subject_types_supported` and `id_token_signing_alg_values_supported` (which must include `RS256`). `userinfo_endpoint`, `registration_endpoint`, `scopes_supported` and `claims_supported` are RECOMMENDED. The logout specifications add `end_session_endpoint`, `frontchannel_logout_supported` and `backchannel_logout_supported` ([[07 - Session Management and Logout in OIDC]]); RFC 8414 adds OAuth members such as `code_challenge_methods_supported` and `revocation_endpoint`.

### The issuer comparison

Discovery §4.3: "The issuer value returned MUST be identical to the Issuer URL that was used as the prefix to /.well-known/openid-configuration to retrieve the configuration information. This MUST also be identical to the iss Claim value in ID Tokens issued from this Issuer." §5 adds that the comparison is code point by code point with no Unicode normalisation.

That gives a chain of three equalities, all anchored in the RP's own configuration:

```mermaid
flowchart LR
    C["Issuer configured in the RP"] -->|"= prefix of the discovery URL"| D["Discovery document fetched over verified TLS"]
    D -->|"issuer member must equal it"| I["issuer in the document"]
    D -->|"jwks_uri"| K["Signing keys"]
    I -->|"must equal"| T["iss in every ID token"]
    K -->|"verify signature of"| T
```

§7.2 explains what breaks without it: "An attacker may also attempt to impersonate an OpenID Provider by publishing a Discovery document that contains an issuer Claim using the Issuer URL of the OP being impersonated, but with its own endpoints and signing keys." The defence is the exact comparison plus TLS certificate checking: "Checking that the server certificate is valid for the Issuer URL prevents man-in-middle and DNS-based attacks."

> [!danger] Production-critical
> The issuer URL must come from your configuration, never from the token, a query parameter, or the user. An RP that reads `iss` from an incoming token and then fetches that issuer's discovery document and keys will verify any token from any provider, including Mallory's.

## JSON Web Key Sets

The `jwks_uri` returns a JWK Set ([RFC 7517](https://www.rfc-editor.org/rfc/rfc7517) §5): `{"keys": [ … ]}`, each key with `kty` (key type, such as `RSA`), `kid` (key ID), usually `use: "sig"` and `alg`, and the public parameters (`n` and `e` for RSA). Discovery §3 says the set "MUST NOT contain private or symmetric key values". [[12 - JWT Algorithms, Keys and JWKS]] covers the formats; here the question is how an RP keeps its copy correct.

### How rotation is supposed to work

OpenID Connect Core §10.1.1 describes the procedure: the signer "includes the kid of the signing key in the JOSE Header of each message"; keys "can be rolled over by periodically adding new keys to the JWK Set"; "The verifier knows to go back to the jwks_uri location to re-retrieve the keys when it sees an unfamiliar kid value"; and the JWK Set "SHOULD retain recently decommissioned signing keys for a reasonable period of time to facilitate a smooth transition."

A careful provider does it in three phases, so no verifier ever sees an unknown `kid` it cannot resolve:

| Phase | JWKS publishes | Tokens signed with | Verifier needs |
|---|---|---|---|
| 1. Pre-publish | Old and new | Old | Nothing yet; caches pick up the new key at their next refresh |
| 2. Switch | Old and new | New | Already has it, or refetches on the unknown `kid` |
| 3. Retire | New | New | Old key dropped after the longest token lifetime plus the longest cache lifetime |

### How an RP should cache

| Rule | Why |
|---|---|
| Cache the JWKS in memory | Fetching per token adds latency and makes the OP a dependency of every request |
| On an unknown `kid`, refetch once and retry | Picks up rotations without waiting for a timer |
| Rate-limit that refetch (for example once per 30–60 seconds) | Otherwise every forged token with a random `kid` costs the OP one request |
| Expire the cache (minutes to hours) even if every `kid` is known | Otherwise a key the OP has *removed*, for example after a compromise, stays trusted until the RP restarts |
| Take keys only from the configured issuer's `jwks_uri` | Never from `jku`, `x5u` or `jwk` header parameters in the token; Core §2 says ID tokens "SHOULD NOT use" them |

## Seeing it: Hydra's discovery and an ID token key rotation

The program talks to one Hydra v26.2.0 at `http://127.0.0.1:20420` and uses `github.com/coreos/go-oidc/v3` v3.21.0 as the RP library, the same library as in [[02 - ID Tokens and Their Validation]]. It:

1. Fetches and prints the discovery document, checks the REQUIRED members and compares it with the RFC 8414 document.
2. Asks `go-oidc` to set up a provider for four issuer strings: the right one, the right one with a trailing slash, `localhost` instead of `127.0.0.1`, and a look-alike on port 20423 that serves a copy of Hydra's document with its own `jwks_uri` (Mallory's server).
3. Tries the two PKCE methods the discovery document advertises.
4. Rotates the ID token signing key through Hydra's admin API while a `go-oidc` verifier is running, counting JWKS downloads with a custom HTTP transport.
5. Sends twenty forged tokens with random `kid` values to the same verifier.

Mallory's look-alike, from `main.go` (full source in `demos/03-protocols/03-03-discovery-jwks/`):

```go
	// Mallory's look-alike: copies Hydra's discovery document but serves it from her own URL.
	emux := http.NewServeMux()
	emux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		_, _, d := call("GET", issuer+"/.well-known/openid-configuration", nil, "", "")
		d["jwks_uri"] = evil + "/jwks.json"
		json.NewEncoder(w).Encode(d)
	})
```

The rotation part of `main()`:

```go
	ct := &countingTransport{}
	cctx := oidc.ClientContext(ctx, &http.Client{Transport: ct})
	provider, _ := oidc.NewProvider(cctx, issuer)
	verifier := provider.Verifier(&oidc.Config{ClientID: id})
	verify := func(label, jwt string) {
		res := "accept"
		if _, err := verifier.Verify(cctx, jwt); err != nil {
			res = "REJECT: " + err.Error()
		}
		fmt.Printf("  go-oidc verifies %-3s (kid %s): %-60s JWKS downloads so far: %d\n", label, kidOf(jwt)[:8], res, ct.n.Load())
	}
	fmt.Printf("  JWKS kids: %s\n", jwksKids())
	t1, _ := login(id, secret, "S256")
	verify("T1", t1["id_token"].(string))
	verify("T1", t1["id_token"].(string))

	_, _, oldSet := call("GET", admin+"/keys/"+idSet, nil, "", "")
	oldKid := oldSet["keys"].([]any)[0].(map[string]any)["kid"].(string)
	st, _, _ = call("POST", admin+"/keys/"+idSet, map[string]string{"alg": "RS256", "use": "sig", "kid": "id-key-2"}, "", "")
	fmt.Printf("  POST %s/keys/%s (new key id-key-2) -> HTTP %d; JWKS kids now: %s\n", admin, idSet, st, jwksKids())
	t2, _ := login(id, secret, "S256")
	verify("T2", t2["id_token"].(string))
	verify("T1", t1["id_token"].(string))

	st, _, _ = call("DELETE", admin+"/keys/"+idSet+"/"+oldKid, nil, "", "")
	fmt.Printf("  DELETE the old key %s -> HTTP %d; JWKS kids now: %s\n", oldKid[:8], st, jwksKids())
	verify("T1", t1["id_token"].(string))
	fresh := oidc.NewVerifier(issuer, oidc.NewRemoteKeySet(cctx, issuer+"/.well-known/jwks.json"), &oidc.Config{ClientID: id})
	if _, err := fresh.Verify(cctx, t1["id_token"].(string)); err != nil {
		fmt.Printf("  a freshly started verifier, T1: REJECT: %v\n", err)
	}

	fmt.Println("\n################ 5. Forged tokens with random kids against the same verifier")
	before := ct.n.Load()
	parts := strings.Split(t2["id_token"].(string), ".")
	start := time.Now()
	for range 20 {
		kb := make([]byte, 8)
		rand.Read(kb)
		hdr := b64.EncodeToString([]byte(fmt.Sprintf(`{"alg":"RS256","kid":"forged-%x","typ":"JWT"}`, kb)))
		verifier.Verify(cctx, hdr+"."+parts[1]+"."+parts[2])
	}
	fmt.Printf("  20 forged tokens -> %d extra JWKS downloads in %s\n", ct.n.Load()-before, time.Since(start).Round(10*time.Millisecond))
```

`hydra.yml` is the configuration from [[01 - What OIDC Adds to OAuth]] on ports 20420 to 20422.

Output (Ory Hydra v26.2.0, go-oidc v3.21.0, Go 1.27.4, captured 2026-11-29; two runs were identical apart from client IDs, the random `kid`s of Hydra's generated keys and the timing in part 5):

```text
Version:    v26.2.0
################ 1. The discovery document
GET http://127.0.0.1:20420/.well-known/openid-configuration -> HTTP 200, Content-Type: application/json; charset=utf-8, Cache-Control: "private, no-cache, no-store, must-revalidate"
  authorization_endpoint                         "http://127.0.0.1:20420/oauth2/auth"
  backchannel_logout_session_supported           true
  backchannel_logout_supported                   true
  claims_parameter_supported                     false
  claims_supported                               ["sub"]
  code_challenge_methods_supported               ["plain","S256"]
  credentials_endpoint_draft_00                  "http://127.0.0.1:20420/credentials"
  credentials_supported_draft_00                 [{"cryptographic_binding_methods_supported":["jwk"],"cryptographic_suites_supported":["PS256","RS256","ES25...
  device_authorization_endpoint                  "http://127.0.0.1:20420/oauth2/device/auth"
  end_session_endpoint                           "http://127.0.0.1:20420/oauth2/sessions/logout"
  frontchannel_logout_session_supported          true
  frontchannel_logout_supported                  true
  grant_types_supported                          ["authorization_code","implicit","client_credentials","refresh_token","urn:ietf:params:oauth:grant-type:dev...
  id_token_signed_response_alg                   ["RS256"]
  id_token_signing_alg_values_supported          ["RS256"]
  issuer                                         "http://127.0.0.1:20420"
  jwks_uri                                       "http://127.0.0.1:20420/.well-known/jwks.json"
  request_object_signing_alg_values_supported    ["none","RS256","ES256"]
  request_parameter_supported                    true
  request_uri_parameter_supported                true
  require_request_uri_registration               true
  response_modes_supported                       ["query","fragment","form_post"]
  response_types_supported                       ["code","code id_token","id_token","token id_token","token","token id_token code"]
  revocation_endpoint                            "http://127.0.0.1:20420/oauth2/revoke"
  scopes_supported                               ["offline_access","offline","openid"]
  subject_types_supported                        ["public"]
  token_endpoint                                 "http://127.0.0.1:20420/oauth2/token"
  token_endpoint_auth_methods_supported          ["client_secret_post","client_secret_basic","private_key_jwt","none"]
  userinfo_endpoint                              "http://127.0.0.1:20420/userinfo"
  userinfo_signed_response_alg                   ["RS256"]
  userinfo_signing_alg_values_supported          ["none","RS256"]
REQUIRED members missing: []; issuer equals the URL we used: true
RFC 8414 /.well-known/oauth-authorization-server is byte-identical: true

################ 2. Issuer validation in go-oidc (OpenID Connect Discovery 1.0 section 4.3)
  NewProvider("http://127.0.0.1:20420"): accepted
  NewProvider("http://127.0.0.1:20420/"): REJECTED: oidc: issuer URL provided to client ("http://127.0.0.1:20420/") did not match the issuer URL returned by provider ("http://127.0.0.1:20420")
  NewProvider("http://localhost:20420"): REJECTED: oidc: issuer URL provided to client ("http://localhost:20420") did not match the issuer URL returned by provider ("http://127.0.0.1:20420")
  NewProvider("http://127.0.0.1:20423"): REJECTED: oidc: issuer URL provided to client ("http://127.0.0.1:20423") did not match the issuer URL returned by provider ("http://127.0.0.1:20420")

################ 3. Discovery says code_challenge_methods_supported = [plain S256]
  code_challenge_method=S256  -> code issued, token response has id_token: true
  code_challenge_method=plain -> error=invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must use code_challenge_method=S256, plain is not allowed.

################ 4. Rotating the ID token signing key
  JWKS kids: 1d6eedb4 4f8eff73
  go-oidc verifies T1  (kid 4f8eff73): accept                                                       JWKS downloads so far: 1
  go-oidc verifies T1  (kid 4f8eff73): accept                                                       JWKS downloads so far: 1
  POST http://127.0.0.1:20421/admin/keys/hydra.openid.id-token (new key id-key-2) -> HTTP 201; JWKS kids now: 1d6eedb4 4f8eff73 id-key-2
  go-oidc verifies T2  (kid id-key-2): accept                                                       JWKS downloads so far: 2
  go-oidc verifies T1  (kid 4f8eff73): accept                                                       JWKS downloads so far: 2
  DELETE the old key 4f8eff73 -> HTTP 204; JWKS kids now: 1d6eedb4 id-key-2
  go-oidc verifies T1  (kid 4f8eff73): accept                                                       JWKS downloads so far: 2
  a freshly started verifier, T1: REJECT: failed to verify signature: failed to verify id token signature

################ 5. Forged tokens with random kids against the same verifier
  20 forged tokens -> 20 extra JWKS downloads in 30ms
```

### Reading the output

- **Part 1: everything required is there**, plus logout, revocation, device flow and a draft verifiable-credentials endpoint. `scopes_supported` lists only `offline_access`, `offline` and `openid`, and `claims_supported` only `sub`, because nothing was configured ([[04 - UserInfo, Claims and Scopes]] fills them in). Hydra serves the same document at the RFC 8414 location. Both responses carry `Cache-Control: private, no-cache, no-store, must-revalidate`, so HTTP caches will not keep them; your library's own cache decides how often it refetches.
- **Part 1: `http` URLs.** Discovery requires the `https` scheme for the issuer and every endpoint. Hydra accepts an `http` issuer only in `--dev` mode, which this demo uses; never in production.
- **Part 2: exact string comparison.** The right issuer with a trailing slash is a different string, `localhost` is a different host from `127.0.0.1` even though both reach the same server, and Mallory's look-alike, which claims Hydra's issuer while serving its own `jwks_uri`, is rejected because the URL `go-oidc` fetched from (`:20423`) does not match the `issuer` inside. In production, Mallory would also need a certificate valid for your OP's hostname.
- **Part 3: discovery is a claim, not a contract.** Hydra advertises `plain` but rejects it: the PKCE method switch in Hydra's OAuth library depends on `GetEnablePKCEPlainChallengeMethod`, which Hydra's configuration adapter hard-codes to `false` (`fositex/config.go`, v26.2.0). Rejecting `plain` is the secure behaviour RFC 9700 asks for (§2.1.1: clients "SHOULD use PKCE code challenge methods that do not expose the PKCE verifier", and "Currently, S256 is the only such method"). The lesson is general: an RP that picks options from the discovery document should still handle the provider refusing them.
- **Part 4: rotation through `go-oidc`.** The JWKS starts with two keys: the ID token key (`4f8eff73`) and Hydra's access token key (`1d6eedb4`), because Hydra publishes both key sets. After the new key `id-key-2` was added, Hydra signed the very next ID token (T2) with it, and `go-oidc` resolved the unknown `kid` with one extra download. The old token T1 still verified because its key was still published.
- **Part 4: the deleted key kept working.** After the old key was deleted at Hydra, the long-running verifier still accepted T1 without downloading anything: `go-oidc`'s remote key set caches keys indefinitely and refetches only when it meets a `kid` it has never seen (its documentation: it "caches keys in memory, re-fetching from the remote URL when it encounters a key ID it hasn't seen"). A freshly started verifier rejected T1. If you delete a key because it leaked, tokens forged with that key keep working against running verifiers until they restart.
- **Part 5: every unknown `kid` costs the OP one request.** Twenty forged tokens with random `kid`s produced twenty JWKS downloads. `go-oidc` coalesces concurrent fetches but does not rate-limit sequential ones. An attacker who can send unauthenticated tokens to your RP can turn it into a JWKS request amplifier against your OP. Rate-limit refetches in front of the library, or reject tokens with a `kid` you refetched for recently.

> [!warning] Trap: Hydra switches to a new key immediately
> Hydra v26.2.0 signs with the newest key in a set as soon as it exists (the access token key behaviour in [[12 - JWT Algorithms, Keys and JWKS]], and the ID token key here). There is no built-in "publish now, sign later" phase. Every RP therefore relies on refetch-on-unknown-`kid`. Verifiers that pin keys at startup, or cache without refetching on a miss, fail every login from the moment you rotate.

## What each party trusts

| Party | Trusts | Failure if that trust is misplaced |
|---|---|---|
| RP | Its configured issuer string, TLS certificate validation, the keys at the discovered `jwks_uri` | A wrong issuer or disabled TLS checks lets a look-alike supply keys |
| OP | That RPs refetch keys after a rotation | Logins fail everywhere after rotation |
| Operator | That a deleted key stops being accepted | Long-running verifiers keep trusting it |
| Network path | Nothing; TLS is required for discovery, JWKS and token endpoints | Without TLS, anyone on the path supplies their own keys |

## How it looks in Ory

**Discovery document.** Built by `discoverOidcConfiguration` in `oauth2/handler.go`. Most values are hard-coded; a few come from configuration:

| Member | Source in Hydra v26.2.0 |
|---|---|
| `issuer` | `urls.self.issuer` |
| `authorization_endpoint`, `token_endpoint`, `userinfo_endpoint`, `device_authorization_endpoint` | Built from `urls.self.public` (which defaults to the root of the issuer URL); each can be overridden under `webfinger.oidc_discovery` (`auth_url`, `token_url`, `userinfo_url`, `device_authorization_url`) |
| `jwks_uri` | Issuer plus `/.well-known/jwks.json`, or `webfinger.oidc_discovery.jwks_url` |
| `scopes_supported` | `offline_access`, `offline`, `openid` plus `webfinger.oidc_discovery.supported_scope` |
| `claims_supported` | `sub` plus `webfinger.oidc_discovery.supported_claims` |
| `subject_types_supported` | `oidc.subject_identifiers.supported_types` (default `public`) |
| `id_token_signing_alg_values_supported` | The algorithm of the current ID token signing key |
| `end_session_endpoint` | Issuer plus `/oauth2/sessions/logout` |
| Everything else in the captured output | Hard-coded |

**Key sets and the JWKS.** Hydra stores keys in named sets in its database, encrypted with `secrets.system`. `hydra.openid.id-token` signs ID tokens, logout tokens and signed UserInfo responses; `hydra.jwt.access-token` signs JWT access tokens. If a set does not exist when it is first needed, Hydra generates an RS256 key pair. `/.well-known/jwks.json` publishes the public halves of those sets plus any set listed in `webfinger.jwks.broadcast_keys`.

**Admin API for keys** (admin port, `jwk/handler.go`):

| Call | Effect |
|---|---|
| `GET /admin/keys/{set}` | List a set's keys |
| `POST /admin/keys/{set}` with `{"alg":"RS256","use":"sig","kid":"…"}` | Generate a new key in the set; Hydra signs with it immediately |
| `PUT /admin/keys/{set}/{kid}` | Import or replace one key (bring your own key) |
| `DELETE /admin/keys/{set}/{kid}` | Remove one key from the set and from the JWKS |

The [[07 - Hydra JWKS and Key Rotation]] chapter turns this into a rotation runbook, including how long to keep the old key: at least `ttl.id_token` (default `1h`) plus the longest cache lifetime among your RPs.

> [!question] Verify against current documentation
> The discovery members, the `plain` PKCE refusal and the immediate key switch are observations of Hydra v26.2.0, and `go-oidc`'s cache behaviour is that of v3.21.0. Re-run `demos/03-protocols/03-03-discovery-jwks/run.sh` after upgrading either.

## In the homelab

Grafana's generic OAuth documentation configures the endpoints explicitly (`auth_url`, `token_url`, `api_url`, plus `jwk_set_url` when ID token validation is enabled) rather than from a discovery URL. Its JWKS cache "respects the Cache-Control header from the JWKS endpoint response", falling back to five minutes when no expiry is specified ([Grafana generic OAuth](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/generic-oauth/), read 2026-11-29). Hydra's JWKS response says `no-store`; how Grafana treats that is not stated, so test a key rotation against Grafana in the capstone before relying on it. Because the endpoints are copied by hand, the capstone keeps Hydra's public URL fixed (`https://auth.sanskararora.in` or whichever hostname you choose there) so these settings never need to change.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `issuer URL provided to client ... did not match the issuer URL returned by provider` at startup (go-oidc) | Configured issuer differs from `urls.self.issuer` in scheme, host, port, path or trailing slash; or a proxy rewrote the host |
| All logins fail right after a key rotation | RPs pin keys or never refetch on an unknown `kid` |
| A removed key still accepted | RP caches keys without expiry (`go-oidc` remote key set, captured above) |
| OP sees bursts of JWKS requests | Unauthenticated tokens with random `kid`s and no refetch rate limit |
| Discovery lists a feature, requests using it fail | The document over-advertises (Hydra's `plain` PKCE), or a proxy changed behaviour |
| Discovery shows `http://` URLs behind a TLS-terminating proxy | `urls.self.issuer` / `urls.self.public` not set to the external `https` URL |
| RP fetches keys from an attacker | Keys taken from the token's `jku`/`x5u`, or the issuer taken from the token |

## Debugging

- **Fetch the document the way the RP does:** `curl -s https://auth.example.com/.well-known/openid-configuration | jq '{issuer, jwks_uri, id_token_signing_alg_values_supported}'`, then compare `issuer` with your RP's configuration byte for byte.
- **List the keys and match the token:** `curl -s https://auth.example.com/.well-known/jwks.json | jq -r '.keys[] | .kid + " " + .alg + " " + .use'`, and compare with the token header's `kid`.
- **Check TLS from the RP's network position:** `openssl s_client -connect auth.example.com:443 -servername auth.example.com </dev/null | openssl x509 -noout -subject -ext subjectAltName`.
- **Count JWKS fetches** in the OP's access log; a steady trickle per login means the RP is not caching, bursts mean forged `kid`s.
- **After a rotation, test from a long-running RP instance**, not only from a fresh one.

## When to use what

| Situation | Choice |
|---|---|
| A library supports discovery | Configure the issuer URL only and let the library discover the rest |
| A product needs endpoints copied by hand (Grafana) | Copy them from the discovery document once, keep the OP's URL stable, and recheck after OP upgrades |
| Writing your own key cache | Refetch on unknown `kid`, rate-limit to about once a minute, expire the whole cache within hours |
| Rotating keys | Add the new key, keep the old one published for at least the longest token lifetime plus cache lifetime, then delete it |
| Emergency key compromise | Delete the key at the OP *and* restart or flush every long-running verifier |
| Multi-tenant OP on one host | One issuer per tenant with a path component, and an RP configuration per tenant |

## Key takeaways

- Discovery is one JSON document at the issuer plus `/.well-known/openid-configuration`; it lists endpoints, keys and capabilities.
- The issuer string in your configuration anchors everything: it must equal the discovery document's `issuer` and every token's `iss`, exactly.
- Keys come only from the configured issuer's `jwks_uri`, over verified TLS.
- RPs must refetch the JWKS on an unknown `kid`, rate-limit that refetch, and expire their cache; `go-oidc` does only the first.
- Hydra signs with a new key immediately and publishes ID token and access token keys in one JWKS.
- A discovery document can over-advertise; handle refusals.

## Common misconceptions

- **"Discovery is just a convenience."** It decides which keys you trust; getting it from the wrong place is game over.
- **"`https://auth.example.com/` and `https://auth.example.com` are the same issuer."** They are different strings, and the comparison is exact.
- **"Deleting a key at the OP revokes it."** Only for verifiers that refetch; long-running caches keep trusting it.
- **"Caching the JWKS forever is fine because keys rarely change."** It turns every rotation into an outage and every compromise into a lasting one.
- **"If discovery lists it, the server supports it."** Hydra lists `plain` PKCE and refuses it.

## Self-check questions

1. Write the discovery URLs for the issuers `https://auth.example.com/acme/` under OIDC Discovery and under RFC 8414.
2. Mallory publishes a discovery document claiming your OP's issuer, with her own `jwks_uri`. Which two checks stop your RP from using her keys?
3. Why did the long-running `go-oidc` verifier accept T1 after its key was deleted, and what would you change?
4. What does an attacker gain by sending tokens with random `kid` values, and how do you prevent it?
5. Why can Hydra's immediate switch to a new key cause an outage, and for which RPs?
6. How long must an old ID token signing key stay in the JWKS after rotation?

> [!success]- Answers
> 1. OIDC: remove the trailing slash and append, giving `https://auth.example.com/acme/.well-known/openid-configuration`. RFC 8414: insert between host and path, giving `https://auth.example.com/.well-known/oauth-authorization-server/acme`.
> 2. TLS certificate validation (her server cannot present a valid certificate for your OP's hostname) and the exact issuer comparison (the URL your RP fetched from must equal the `issuer` in the document). If she serves the document from her own URL, the comparison fails, as in part 2.
> 3. Its key set caches keys with no expiry and refetches only on a `kid` it has not seen; T1's `kid` was cached. Add a cache lifetime (refetch periodically), or restart verifiers after an emergency key deletion.
> 4. Each unknown `kid` makes the RP download the JWKS from the OP, so the attacker amplifies traffic against the OP through your RP. Rate-limit refetches (for example once per minute) and treat a `kid` that is still unknown after a recent refetch as invalid without refetching again.
> 5. Tokens signed with the new key reach RPs that have never seen it. RPs that pin keys at startup, or cache without refetch-on-miss, reject every new token until they reload.
> 6. At least the longest lifetime of tokens signed with it (`ttl.id_token`, default one hour, or any longer per-client lifespan) plus the longest JWKS cache lifetime among your RPs, so every token signed with the old key can still be verified until it expires.

## Exercises

1. Wrap `go-oidc`'s key set in your own `oidc.KeySet` that rate-limits refetches to one per 30 seconds and expires the cache after 10 minutes. Rerun parts 4 and 5 and compare the download counts and the T1 verdict.
2. Configure `webfinger.oidc_discovery.supported_scope` and `supported_claims` in `hydra.yml`, rerun part 1, and confirm the new values. Does advertising a claim make Hydra issue it?
3. Put Hydra behind a reverse proxy on a different port and leave `urls.self.issuer` unchanged. What does discovery return, and what breaks first in an RP?
4. Design a three-phase rotation for Hydra despite its immediate switch: which admin calls, in which order, and how would you pre-distribute the new key to RPs?

## What changed in your mental model?

Before: discovery is boilerplate and the JWKS is a file you download once. After: the configured issuer string is the trust anchor, discovery extends that trust to endpoints and keys through exact comparison and TLS, and the RP's key cache is a security component with three rules (refetch on miss, rate-limit, expire). A provider can claim more than it does, and a library can keep trusting a key long after the provider dropped it.

## Can you explain this to a teammate?

A teammate wants to "support any OIDC provider" by reading the `iss` claim of incoming tokens and fetching that issuer's discovery document. Explain in two minutes, using part 2 of the demo, why this lets anyone log in as anyone.

## Red-team this design

> An internal platform's API gateway validates ID tokens from a corporate OP. At startup it downloads the JWKS once and keeps it in memory; it restarts weekly. To support a second OP later, it reads the token's `iss`, appends `/.well-known/openid-configuration`, and fetches keys from there for unknown issuers. Discovery is fetched over HTTPS with certificate verification disabled "because of the corporate proxy".

What can go wrong?

> [!success]- Discussion
> - **Keys loaded once:** the first rotation at the OP breaks every login until the weekly restart; an emergency key deletion takes up to a week to reach the gateway.
> - **Issuer from the token:** Mallory runs her own OP, puts its URL in `iss`, and the gateway fetches her keys and accepts her tokens. Issuers must come from configuration, as an explicit allow-list with a pinned key source per issuer.
> - **Certificate verification disabled:** anyone on the network path between the gateway and the OP can serve their own discovery document and keys (Discovery §7.2).
> - **Gateway validating ID tokens at all:** ID tokens are for the RP; a gateway protecting APIs should validate access tokens ([[10 - Calling APIs with Access Tokens]]).
> - **Better design:** a fixed list of issuers in configuration, TLS verification with the corporate proxy's CA added explicitly, a key cache that refetches on miss with a rate limit and expires within hours, and access tokens rather than ID tokens at the gateway.

## Common interview and system-design question

*"How do clients find an identity provider's keys, and how do you rotate them without downtime?"* A strong answer: the client is configured with the issuer URL, fetches `/.well-known/openid-configuration` over verified TLS, checks that `issuer` equals the configured string exactly, and takes keys from `jwks_uri`. Tokens carry a `kid`; verifiers cache the JWKS, refetch once on an unknown `kid`, rate-limit that, and expire the cache. Rotation: publish the new key, switch signing, keep the old key until all tokens signed with it have expired plus cache lifetime, then remove it. Strong candidates note that removal does not reach verifiers with eternal caches, that unknown-`kid` refetch can be abused for amplification, and that some providers (Hydra) switch signing immediately, which makes refetch-on-miss mandatory.

## What to build next

Do exercise 1: a key cache with refetch, rate limit and expiry is about thirty lines of Go and fixes both problems the demo exposed. Then read [[04 - UserInfo, Claims and Scopes]], which covers the claims the discovery document only lists.

**Next:** [[04 - UserInfo, Claims and Scopes]]
