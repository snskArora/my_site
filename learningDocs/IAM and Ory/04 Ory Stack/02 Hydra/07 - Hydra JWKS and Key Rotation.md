#iam-ory #ory-stack #hydra

# Hydra JWKS and key rotation

> [!abstract] What you will learn
> - Which keys Hydra holds (two signing key sets and the system secret), where each lives, and who can read the private halves.
> - A rotation procedure for Hydra's signing keys that pre-publishes the new key without any configuration change, demonstrated step by step against a live Hydra v26.2.0.
> - Three rotation side effects in Hydra v26.2.0 that a generic rotation guide will not warn you about: its own introspection rejects old JWT access tokens, `id_token_hint` signed by an old key is refused at logout, and refreshed tokens keep the old `kid`.
> - What happens when you change the ID token algorithm, and why discovery then breaks an OpenID Connect rule.
> - How to rotate `secrets.system` without a 500 on every token request, including re-encrypting the stored keys.
> - The other direction: how long Hydra caches a client's own JWKS for `private_key_jwt`, and what that means when a client's key leaks.

## The problem

[[12 - JWT Algorithms, Keys and JWKS]] taught the general rotation protocol: publish the new public key, wait for verifiers to refresh, switch signing, retire the old key after the longest token lifetime. It also showed that Hydra skips the waiting step: creating a key with `POST /admin/keys/{set}` makes it the signing key at once.

That chapter stopped at the general shape. Running Hydra in production raises sharper questions. How do you pre-publish a key in Hydra if creating one switches signing immediately? What else in Hydra depends on the signing key besides the JWKS? What happens to refresh tokens issued before the rotation? What is `secrets.system` encrypting, and what breaks when you change it? And Hydra is itself a verifier: it checks client assertions signed with keys from the client's `jwks_uri`, so it has its own cache to reason about.

This chapter answers each question with a live run against Hydra v26.2.0.

## What keys Hydra holds

| Material | Where it lives | Used for | Who can read it |
|---|---|---|---|
| `hydra.openid.id-token` key set | Hydra's database, table of JSON Web Keys, private keys encrypted | Signing ID tokens; also verifying `id_token_hint` | Public halves: anyone, at `/.well-known/jwks.json`. Private halves: anyone who can call the admin API |
| `hydra.jwt.access-token` key set | Same | Signing JWT access tokens when `strategies.access_token: jwt`; Hydra's own introspection of them | Same |
| Extra sets you create (for example a staging set) | Same | Anything you like; published only if listed in `webfinger.jwks.broadcast_keys` | Same |
| `secrets.system` (a list) | Configuration or the `SECRETS_SYSTEM` environment variable | AES-GCM encryption of stored keys and OAuth 2.0 session data; HMAC signatures of opaque tokens | Whoever can read Hydra's configuration or Kubernetes secret |
| `secrets.cookie` (a list, defaults to `secrets.system`) | Configuration | Hydra's own cookies (login session, CSRF cookies) | Same |

The set names are constants in `x/const.go`. The schema description of `secrets.system` in `spec/config.json` (v26.2.0) states the rule that drives everything later in this chapter: "The first item in the list is used for signing and encryption. The whole list is used for verifying signatures and decryption."

> [!danger] The admin API returns private keys
> `GET /admin/keys/{set}` returns each key with its private parameters (`d`, `p`, `q` and so on). The handler strips only "opaque" keys, which are keys held in a hardware security module (`ExcludeOpaquePrivateKeys` in `jwk/helper.go`). The public endpoint strips private parameters (`ExcludePrivateKeys`), as OpenID Connect Discovery requires: "The JWK Set MUST NOT contain private or symmetric key values" ([OpenID Connect Discovery 1.0 §3](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata), `jwks_uri`). Anyone who reaches Hydra's admin port can copy the signing keys and mint tokens offline that every API accepts. Never expose the admin API outside a trusted network, and put authentication in front of it ([[10 - Hydra Configuration, Database and Deployment]]).

## How Hydra picks the signing key

Two functions decide which key signs, and both are short enough to read:

- `GetKeySet` in `persistence/sql/persister_jwk.go` returns the keys of a set ordered by `created_at DESC`.
- `GetOrGenerateKeys` and `FindPrivateKey` in `jwk/helper.go` take the first key in that order **that has a private part**. Public-only keys are skipped. If the set is empty, Hydra generates an `RS256` key.

And one function decides how keys are updated:

- `UpdateKey` (the `PUT /admin/keys/{set}/{kid}` handler) deletes the key with that `kid` and inserts the new one in a transaction, so the updated key gets a fresh `created_at` and moves to the front.

Put together, these give Hydra a pre-publication mechanism that needs no configuration change: **put the public half of the new key into the signing set first**. It is published at once, because `/.well-known/jwks.json` publishes every key in the ID-token and access-token sets (`discoverJsonWebKeys` in `jwk/handler.go` and `WellKnownKeys` in `driver/config/provider.go`). It does not sign, because it has no private part. Later, `PUT` the full private key under the same `kid`: it becomes the newest private key and Hydra signs with it from the next request.

> [!info] Standard versus implementation
> OpenID Connect Core describes rotation from the verifier's side: "The verifier knows to go back to the jwks_uri location to re-retrieve the keys when it sees an unfamiliar kid value. The JWK Set document at the jwks_uri SHOULD retain recently decommissioned signing keys for a reasonable period of time to facilitate a smooth transition" ([OIDC Core §10.1.1](https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys)). The standard does not say how an issuer stages a key. The "public half first" trick is a consequence of Hydra v26.2.0's code, not a documented feature. Ory's documentation describes rotation as running `hydra create jwks` against the set, which switches signing immediately, and describes `webfinger.jwks.broadcast_keys` for publishing extra sets ([Secrets and key rotation](https://www.ory.com/docs/hydra/self-hosted/secrets-key-rotation) and [JSON Web Keys](https://www.ory.com/docs/hydra/jwks), read 2026-11-29).

> [!question] Verify against current documentation
> The pre-publication technique depends on `FindPrivateKey` skipping public-only keys and `UpdateKey` re-inserting the key. Rerun the demo below against every new Hydra version before you rely on it in a runbook.

## Seeing it: a full rotation against a live Hydra

The demo in `demos/04-ory/02-07-jwks-rotation/` runs Hydra v26.2.0 in development mode (`--dev`, so the issuer can be plain HTTP on `127.0.0.1`) with a SQLite file (so the data survives restarts) and the JWT access-token strategy. None of the key-handling code it exercises depends on development mode. A small Go program (standard library only) plays four roles: Hydra's login and consent app (accepting every request as Asha), an OAuth client, several token verifiers with different caching behaviour, and a client that authenticates with `private_key_jwt` and serves its own JWKS. The verifiers check real signatures with `crypto/rsa` and `crypto/ecdsa` against keys from Hydra's JWKS:

```go
func (v *verifier) verify(jwt string) string {
	kid, _ := part(jwt, 0)["kid"].(string)
	k, ok := v.keys[kid]
	if !ok && v.refetch {
		v.fetch()
		k, ok = v.keys[kid]
	}
	if !ok {
		return "REJECT unknown kid"
	}
	p := strings.Split(jwt, ".")
	sig, _ := base64.RawURLEncoding.DecodeString(p[2])
	sum := sha256.Sum256([]byte(p[0] + "." + p[1]))
	good := false
	switch k["kty"] {
	case "RSA":
		pub := &rsa.PublicKey{N: b64int(k["n"].(string)), E: int(b64int(k["e"].(string)).Int64())}
		good = rsa.VerifyPKCS1v15(pub, crypto.SHA256, sum[:], sig) == nil
	case "EC":
		pub := &ecdsa.PublicKey{Curve: elliptic.P256(), X: b64int(k["x"].(string)), Y: b64int(k["y"].(string))}
		good = len(sig) == 64 && ecdsa.Verify(pub, sum[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
	}
	if !good {
		return "REJECT bad signature"
	}
	return "ACCEPT"
}
```

The rotation itself is three admin calls. Pre-publish copies only the public parameters (condensed from steps 2 to 4 of `main.go`, which also prints each status code):

```go
_, gen := call("POST", admin+"/keys/"+staging, map[string]any{"alg": "RS256", "use": "sig", "kid": "at-2"}, "", "")
priv := gen["keys"].([]any)[0].(map[string]any)
pub := map[string]any{}
for _, f := range []string{"kty", "kid", "alg", "use", "n", "e"} {
	pub[f] = priv[f]
}
call("PUT", admin+"/keys/"+atSet+"/at-2", pub, "", "")   // step 2: publish, do not sign
call("PUT", admin+"/keys/"+atSet+"/at-2", priv, "", "")  // step 3: promote to signing key
call("DELETE", admin+"/keys/"+atSet+"/"+oldKid, nil, "", "") // step 4: retire
```

The secret rotation in step 6 restarts Hydra with a new `secrets.system` list each time. `run.sh` creates the database with `hydra migrate sql up`, runs the program, and deletes the database afterwards:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
export HYDRA=${ORY_BIN:-../../bin}/hydra
printf 'module jwksrotation\n\ngo 1.27\n' > go.mod
go build -o rotation-demo . || exit 1
rm -f hydra.db hydra.log hydra.yml
DSN='sqlite://./hydra.db?_fk=true' $HYDRA migrate sql up -e --yes > migrate.log 2>&1 || { cat migrate.log; exit 1; }
$HYDRA version | head -1
./rotation-demo
rm -f rotation-demo hydra.db hydra.yml migrate.log
```

Output (Hydra v26.2.0 built from the tag with `-tags sqlite`, Go 1.27.4, captured 2026-11-29; a second run differed only in the generated key IDs):

```text
Version:    v26.2.0
== 1. Fresh Hydra (SQLite file, secrets.system = [ONE]); issue tokens
  access-token set:  7d328c8a-eb56-420f-9e1c-cd95326d1c97(RS256, with private key)
  id-token set:      deb6cf07-9044-4e6b-808d-e3bee5811798(RS256, with private key)
  JWKS:              deb6cf07-9044-4e6b-808d-e3bee5811798(RS256) 7d328c8a-eb56-420f-9e1c-cd95326d1c97(RS256)
  discovery id_token_signing_alg_values_supported: [RS256]
  AT1 header: alg=RS256 kid=7d328c8a-eb56-420f-9e1c-cd95326d1c97 | ID1 header: alg=RS256 kid=deb6cf07-9044-4e6b-808d-e3bee5811798

== 2. Pre-publish: generate at-2 in a staging set, copy only its PUBLIC half into the access-token set
  PUT public at-2 -> 200
  access-token set:  at-2(RS256, public only), 7d328c8a-eb56-420f-9e1c-cd95326d1c97(RS256, with private key)
  JWKS:              deb6cf07-9044-4e6b-808d-e3bee5811798(RS256) at-2(RS256) 7d328c8a-eb56-420f-9e1c-cd95326d1c97(RS256)
  AT2 header: alg=RS256 kid=7d328c8a-eb56-420f-9e1c-cd95326d1c97 (still the old key)

== 3. Promote: PUT the PRIVATE at-2 into the access-token set
  PUT private at-2 -> 200
  access-token set:  at-2(RS256, with private key), 7d328c8a-eb56-420f-9e1c-cd95326d1c97(RS256, with private key)
  AT3 header: alg=RS256 kid=at-2
  V-early (cache, no refetch) AT3        -> REJECT unknown kid
  V-waited (cache, no refetch) AT3        -> ACCEPT
  Hydra introspection: AT1 active=false | AT3 active=true

== 4. Retire: delete the old access-token key (and the staging set)
  DELETE -> 204 204
  JWKS:              deb6cf07-9044-4e6b-808d-e3bee5811798(RS256) at-2(RS256)
  V-fresh (refetch on miss)  AT1        -> REJECT unknown kid
  V-waited (cache, no refetch) AT1        -> ACCEPT
  Hydra introspection: AT1 active=false

== 4b. Refresh a grant that was issued before the rotation
  refresh RT1 -> HTTP 200 | new AT header: alg=RS256 kid=7d328c8a-eb56-420f-9e1c-cd95326d1c97 | new ID token header: alg=RS256 kid=deb6cf07-9044-4e6b-808d-e3bee5811798
  V-fresh (refetch on miss)  AT(refresh) -> REJECT unknown kid
  verify AT(refresh) with key at-2 regardless of kid -> ACCEPT
  Hydra introspection: AT(refresh) active=true

== 5. Switch the ID-token key to ES256 with no pre-publication
  id-token set:      id-2-es256(ES256, with private key), deb6cf07-9044-4e6b-808d-e3bee5811798(RS256, with private key)
  discovery id_token_signing_alg_values_supported: [ES256]
  ID2 header: alg=ES256 kid=id-2-es256
  V-fresh (refetch on miss)  ID2        -> ACCEPT
  V-early (cache, no refetch) ID2        -> REJECT unknown kid
  V-fresh (refetch on miss)  ID1        -> ACCEPT
  logout with id_token_hint=ID1 (old key) -> 302 go-jose/go-jose: error in cryptographic primitive
  logout with id_token_hint=ID2 (new key) -> 302 http://127.0.0.1:21302/bye

== 6. Rotate secrets.system
  [TWO, ONE]: JWKS: id-2-es256(ES256) deb6cf07-9044-4e6b-808d-e3bee5811798(RS256) at-2(RS256)
  [TWO, ONE]: refresh RT1 -> HTTP 200
      new AT alg=RS256 kid=7d328c8a-eb56-420f-9e1c-cd95326d1c97 -> REJECT unknown kid
      new ID alg=ES256 kid=deb6cf07-9044-4e6b-808d-e3bee5811798 -> REJECT bad signature
  [TWO] only: GET /.well-known/jwks.json -> 500 error (log: cipher: message authentication failed)
  [TWO] only: client_credentials -> ERROR HTTP 500 server_er (log: Could not ensure that signing keys for "hydra.jwt.access-token" exists. If you are running against a persistent SQL data...)
  [TWO, ONE]: re-encrypt hydra.jwt.access-token/at-2 -> 200
  [TWO, ONE]: re-encrypt hydra.openid.id-token/deb6cf07-9044-4e6b-808d-e3bee5811798 -> 200
  [TWO, ONE]: re-encrypt hydra.openid.id-token/id-2-es256 -> 200
  [TWO, ONE]: access-token set: at-2(RS256, with private key)
  [TWO, ONE]: id-token set:     id-2-es256(ES256, with private key), deb6cf07-9044-4e6b-808d-e3bee5811798(RS256, with private key)
  [TWO] only: JWKS: id-2-es256(ES256) deb6cf07-9044-4e6b-808d-e3bee5811798(RS256) at-2(RS256)
  [TWO] only: client_credentials -> AT4 alg=RS256 kid=at-2
  [TWO] only: refresh RT3 (issued under ONE, never used) -> HTTP 500 server_error (log: cipher: message authentication failed)

== 7. The other direction: Hydra caching a client's jwks_uri (private_key_jwt)
  client publishes [k1], signs with k1         -> HTTP 200 (client JWKS served 1 times so far)
  again, signs with k1                         -> HTTP 200 (client JWKS served 1 times so far)
  client publishes [k1,k2], signs with k2      -> HTTP 200 (client JWKS served 2 times so far)
  client removes k1 (leaked), Mallory signs k1 -> HTTP 200 (client JWKS served 2 times so far)
```

### Reading the output

**Step 1, the starting point.** A fresh Hydra generated one `RS256` key per set on first use, with a random UUID as `kid`. Both public keys are in the JWKS. Discovery advertises `RS256` for ID tokens. The verifier `V-early` downloads the JWKS now and never refetches, like a service that loads keys at start-up.

**Step 2, pre-publication worked.** The access-token set now holds `at-2` as "public only" next to the old key "with private key". The JWKS publishes `at-2` immediately, and the next access token (`AT2`) is still signed with the old `kid`. No configuration was changed and Hydra was not restarted. `V-waited` downloads the JWKS at this point: it stands for every verifier that refreshed during your waiting period.

**Step 3, promotion.** After the `PUT` of the private key, `AT3` carries `kid=at-2`. `V-waited` accepted it from its cache without a network call. `V-early`, which cached before the pre-publication and never refetches, rejected it. That is the whole value of pre-publishing: verifiers that refresh on a schedule (but not on a miss) keep working, as long as the waiting period is longer than their refresh interval.

The last line of step 3 is the first surprise: **Hydra's own introspection reports `AT1` as `active=false`** although it has not expired, has not been revoked, and its key is still in the JWKS. Hydra validates a JWT access token during introspection by checking its signature against the current signing key only: `ValidateAccessToken` in `fosite/handler/oauth2/strategy_jwt.go` calls `Decode` in `fosite/token/jwt/jwt.go`, which uses `GetPrivateKey` (the newest private key) and ignores the token's `kid`. Hydra's log for that request records `token_signature_mismatch`. Any resource server that introspects JWT access tokens at Hydra loses every outstanding token at the moment of promotion.

**Step 4, retirement.** After the old key was deleted, a verifier that refetches on a miss (`V-fresh`) rejected `AT1` with "unknown kid", as it should. `V-waited` still accepted `AT1` from its cache: deleting a key from Hydra does not reach verifiers that already hold it, which [[12 - JWT Algorithms, Keys and JWKS]] showed too.

**Step 4b, the refresh trap.** Refreshing a grant that was issued before the rotation returned a new access token whose header says `kid=7d328c8a…`, the key deleted in step 4. The token is signed with `at-2` (the forced verification with `at-2` accepted it), so the header lies about which key signed it. Every verifier that selects keys by `kid` rejects it, and will keep rejecting every access token from that refresh chain until the user logs in again. Hydra's own introspection said `active=true`, because it ignores `kid`. The cause is that Hydra stores the signing `kid` in the OAuth 2.0 session when the grant is created (`session.KID` in `oauth2/handler.go`; the JWT header is built from it in `oauth2/session.go`), and a refresh reuses the stored session. This is a known issue: [ory/hydra#3573](https://github.com/ory/hydra/issues/3573) "Wrong KID in headers of ID Token for a Refresh Token", opened in 2023. A commenter confirmed on 2026-06-12 that "It appears to still be an issue as of 26.2.0", and on 2026-10-29 an Ory maintainer closed it with "Thanks, fixed in 26.3.17", which is an Ory Enterprise License (OEL) build version; no open-source release contains the fix as of 2026-11-29.

**Step 5, changing the ID-token algorithm.** Creating an `ES256` key in the ID-token set switched ID tokens to `ES256` at once (`ID2`), with no pre-publication, so `V-early` rejected it. Discovery now advertises **only** `ES256` for `id_token_signing_alg_values_supported`, because Hydra fills that field from the current signing key alone (`IDTokenSigningAlgValuesSupported: []string{key.Algorithm}` in `oauth2/handler.go`). OpenID Connect Discovery says of that field: "The algorithm RS256 MUST be included" ([§3](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata)), and Core requires OpenID Providers to support `RS256` for ID tokens ([§15.1](https://openid.net/specs/openid-connect-core-1_0.html#ServerMTI)). Clients that only accept `RS256`, or that pin the algorithm from discovery, break.

The two logout lines show the second surprise. RP-initiated logout with an `id_token_hint` signed by the **old** ID-token key failed with `go-jose/go-jose: error in cryptographic primitive`, although that key is still published and the token verified fine at `V-fresh`. Hydra decodes `id_token_hint` with the current signing key only (`getIDTokenHintClaims` in `consent/strategy_default.go` calls the same `Decode`). Every user holding an ID token from before the rotation gets an error page instead of a clean logout ([[08 - Logout in Hydra]]). The same function serves `id_token_hint` on the authorization endpoint.

**Step 6, rotating `secrets.system`.** With `[TWO, ONE]` (new secret first, old one kept) everything kept working: the JWKS loaded and the old refresh token `RT1` was accepted. Its new tokens show the refresh trap again, now for both tokens: the new ID token says `alg=ES256` but carries the `kid` of the old `RS256` key, so a verifier finds an RSA key for an ECDSA signature and rejects it as a bad signature.

With `[TWO]` alone, Hydra could not decrypt its own keys: `/.well-known/jwks.json` returned 500 (`cipher: message authentication failed`) and every token request failed with a 500 whose log hint names the cause ("Could not ensure that signing keys … exists. If you are running against a persistent SQL database this is most likely because your "secrets.system" … is not set or changed"). Every verifier that refetches the JWKS at that moment also fails.

The fix is to re-encrypt the keys while both secrets are configured. A `PUT` of each key (taken from `GET /admin/keys/{set}`) rewrites it encrypted under the first secret, because `UpdateKey` deletes and re-inserts and `AddKey` encrypts with the first secret (`aead.NewAESGCM(...).Encrypt` in `persistence/sql/persister_jwk.go`). The demo re-puts each set's keys oldest first, so that the newest key stays newest and signing does not change. After that, `[TWO]` alone served the JWKS and issued `AT4`.

One thing still failed: `RT3`, a refresh token issued under `ONE` and never used, returned 500 (`cipher: message authentication failed`). Hydra encrypts OAuth 2.0 session data at rest with the system secret (`oauth2.session.encrypt_at_rest`, default `true`), and no API re-encrypts it. Ory's documentation says the same in general terms: "existing data won't be automatically re-encrypted using the new key" ([Secrets and key rotation](https://www.ory.com/docs/hydra/self-hosted/secrets-key-rotation), read 2026-11-29). The old secret must stay in the list until every token and session issued under it has expired: the refresh-token lifetime (720 hours by default, [[14 - Access, ID and Refresh Tokens]]) is the usual bound.

**Step 7, Hydra as a verifier.** A client authenticating with `private_key_jwt` signs an assertion with its own key, and Hydra fetches the client's `jwks_uri` to verify it. The client's JWKS server counted downloads. Hydra fetched once and cached. When the client started signing with `k2`, Hydra had a cache miss and refetched (count 2): the refetch-on-miss rule that OIDC Core §10.1.1 asks of verifiers. Then the client removed `k1` because it leaked, and Mallory signed an assertion with `k1`: **Hydra accepted it**, from its cache. In v26.2.0 the cache lives for one hour (`ttl: time.Hour` in `NewDefaultJWKSFetcherStrategy`, `fosite/client_authentication_jwks_strategy.go`), and Hydra's configuration has no setting for it (`GetJWKSFetcherStrategy` in `fositex/config.go`). After a client key leaks, assume it stays usable at Hydra for up to an hour after you remove it from the client's JWKS. To cut that window, also change the client's registration at Hydra: point `jwks_uri` at a new URL, or switch to inline `jwks` (an inline set is checked first and needs no fetch, `findClientPublicJWK` in `fosite/client_authentication.go`). The cache is keyed by URL, so a new URL forces a fresh fetch.

## A rotation runbook for Hydra v26.2.0

The demo turns into a procedure. The waiting times depend on your verifiers and token lifetimes, so measure them first.

**Before the first rotation**

1. List every party that verifies Hydra's tokens: APIs, gateways such as Oathkeeper ([[01 - What Oathkeeper Is]]), and OpenID Connect clients that validate ID tokens. Record how each caches the JWKS and whether it refetches on an unknown `kid`.
2. Find anything that introspects JWT access tokens at Hydra. Those callers will see `active=false` for all older tokens after promotion (step 3), so either move them to local JWT validation or accept that every access token must be renewed at promotion.
3. Decide how to handle the refresh trap (step 4b). With v26.2.0, every refresh chain that predates the rotation produces tokens with the wrong `kid` until the user logs in again. Keeping the old key published does not help, because those tokens are signed with the new key under the old `kid`. The realistic options are to rotate rarely and plan a forced re-login with it (revoke consent and login sessions through the admin API so clients must start a new authorization), or to upgrade to a release that contains the fix once one exists in open source. Treat this as the biggest operational cost of rotation on v26.2.0.

**Signing-key rotation**

1. Generate the new key in a staging set: `hydra create jwk rotation.next at-2026-12 --alg RS256 --endpoint http://hydra-admin:4445` (keep the algorithm unless you have checked every verifier).
2. `PUT` its public half into the signing set under the same `kid`. Confirm it appears at `/.well-known/jwks.json` and that new tokens still carry the old `kid`.
3. Wait longer than the longest JWKS refresh interval among your verifiers.
4. `PUT` the private key into the signing set. Confirm new tokens carry the new `kid`. Delete the staging set.
5. Keep the old public key published for at least the access-token and ID-token lifetimes plus clock skew, then delete it.

**System-secret rotation**

1. Configure `secrets.system: [new, old]` and roll out every Hydra instance.
2. Re-encrypt the stored keys: for each set, `GET` the keys and `PUT` them back oldest first.
3. Keep `old` in the list for the longest token lifetime (refresh tokens), then remove it.
4. Treat `secrets.cookie` the same way if you set it separately: cookies encrypted under a removed secret (Hydra's login session and CSRF cookies) can no longer be read.

## How it looks in Ory

- **Key sets and creation.** `hydra create jwk <set> [<kid>] --alg RS256|RS512|ES256|ES512|EdDSA` (help text of `hydra create jwk`, v26.2.0) calls `POST /admin/keys/{set}`. `hydra import jwk <set> <file>` adds an existing key (JWK, PEM or DER). The admin routes are in `SetAdminRoutes`, `jwk/handler.go`.
- **Publication.** `/.well-known/jwks.json` always includes the two built-in sets and any set listed in `webfinger.jwks.broadcast_keys` (whose schema default is `["hydra.openid.id-token"]`; the code adds both built-in sets regardless). If a listed set does not exist, Hydra generates an `RS256` key for it when the JWKS is first requested.
- **Signing key selection.** Newest key with a private part, per set (`GetOrGenerateKeys`, `jwk/helper.go`). The JWT `alg` comes from the key's `alg` field.
- **Discovery.** `id_token_signing_alg_values_supported` lists only the current ID-token key's algorithm, and `userinfo_signing_alg_values_supported` lists `none` plus that algorithm (`oauth2/handler.go`).
- **Encryption at rest.** Keys and, by default, OAuth 2.0 sessions are encrypted with AES-GCM under the first system secret; all listed secrets are tried for decryption (`Decrypt` in `aead/aesgcm.go`, `allKeys` in `aead/helpers.go`).
- **Hardware security modules.** The `hsm` package supports PKCS#11 devices (`hsm.enabled`, `hsm.library`, `hsm.slot`, `hsm.token_label`, `hsm.key_set_prefix` in `spec/config.json`). It is compiled only with the Go build tag `hsm` (the HSM files in `hsm/` start with `//go:build hsm`, and `manager_nohsm.go` is the `!hsm` stub; Ory's HSM test image `.docker/Dockerfile-test-hsm` builds with `-tags sqlite,hsm`). With an HSM, private keys never leave the device and the admin API returns only public halves.
- **OEL only.** Ory's documentation describes an in-memory JWK cache (`db.jwk_cache.*`) as a Hydra Enterprise License feature ([JSON Web Keys](https://www.ory.com/docs/hydra/jwks), read 2026-11-29). The open-source v26.2.0 reads keys from the database on each use.

> [!question] Verify against current documentation
> Whether the official `oryd/hydra:v26.2.0` image is built with the `hsm` tag was not verified here. If you need an HSM, build Hydra yourself with `-tags hsm` or check the image before planning on it.

## In the homelab

The capstone runs Hydra with CloudNativePG Postgres, so keys and sessions live in the database, encrypted with `secrets.system` from a Kubernetes secret ([[06 - Deploying Kratos and Hydra with Flux]]). Three consequences: back up the system secret together with the database, because a restored database is useless without it; never regenerate the secret on redeploy (a Helm chart that generates a random secret on every install would produce exactly the step 6 failure); and put the rotation runbook above into the operations chapter ([[13 - Operating Identity in the Homelab]]). Grafana is the first OpenID Connect client in the homelab that validates Hydra's ID tokens; check how it caches the JWKS before the first rotation.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every API rejects new tokens right after `hydra create jwks` | No pre-publication; verifiers cache the JWKS without refetching on an unknown `kid` |
| Introspection at Hydra returns `active=false` for unexpired JWT access tokens right after rotation | Hydra validates JWT access tokens against the current signing key only |
| Tokens from refresh fail everywhere after a rotation, but new logins work | Refreshed tokens keep the `kid` from the original grant (hydra#3573, unfixed in OSS v26.2.0) |
| RP-initiated logout fails with `error in cryptographic primitive` | `id_token_hint` was signed by a key that is no longer the current ID-token key |
| ID token validation fails in some clients after "just adding a key" | The new key uses a different `alg`; discovery now advertises only that algorithm |
| JWKS endpoint and token endpoint return 500 after a deploy | `secrets.system` changed or lost; the stored keys cannot be decrypted |
| Old refresh tokens fail with 500 after removing an old system secret | Session data encrypted under the removed secret |
| A leaked client key still authenticates at Hydra | Hydra's one-hour cache of the client's `jwks_uri` |

## Debugging

- Decode the failing token's header (`alg`, `kid`) locally ([[02 - Inspecting and Validating Tokens Safely]]) and compare with `curl -s https://auth.example.com/.well-known/jwks.json`. A `kid` that exists with a different `kty` or `alg` is the refresh trap.
- List what Hydra will sign with: `GET /admin/keys/hydra.jwt.access-token` on the admin port. The first key with private parameters is the signing key.
- For 500s after a deploy, read Hydra's log for `cipher: message authentication failed` or the "Could not ensure that signing keys" hint, then compare the deployed `secrets.system` with the previous release.
- For logout errors, look at the `error_description` on the redirect to the error URL; Hydra puts the decoding error there.
- For `private_key_jwt` surprises, log requests to the client's `jwks_uri`: Hydra fetches at most once per hour per URL, plus once per unknown `kid`.

## When to use which approach

| Situation | Approach |
|---|---|
| Routine signing-key rotation | Public half first, wait, private key, retire after token lifetimes |
| Suspected key leak | Promote a new key immediately, delete the leaked key, shorten token lifetimes, tell verifiers to refetch; accept that cached verifiers lag |
| Changing algorithm (for example to `ES256`) | Avoid for ID tokens unless every client supports it; discovery will drop `RS256`. For access tokens, check every resource server first |
| Rotating `secrets.system` | Prepend, re-encrypt keys with `PUT`, keep the old secret for the refresh-token lifetime |
| Resource servers that introspect at Hydra | Prefer opaque access tokens (introspection works across key rotation) or local JWT validation, not JWTs introspected at Hydra |
| Client key leak with `private_key_jwt` | Change the client's `jwks_uri` URL or switch to inline `jwks` at Hydra, not only the content at the old URL |

## Key takeaways

- Hydra keeps two signing key sets in its database, encrypted under `secrets.system`. The admin API returns private keys, so the admin port is a key-theft surface.
- Hydra signs with the newest key that has a private part. A public-only key in the signing set is published but never used, which gives you pre-publication without configuration changes.
- After promotion, Hydra's own introspection rejects older JWT access tokens and its logout rejects older `id_token_hint` values, because both verify with the current key only.
- In v26.2.0, refreshed tokens keep the `kid` of the key that was current when the grant was created. Every pre-rotation refresh chain produces unverifiable tokens.
- Changing the ID-token algorithm changes discovery to that algorithm alone, which breaks the OpenID Connect rule that `RS256` must be listed.
- Rotating `secrets.system` means prepending, re-encrypting keys with `PUT`, and keeping the old secret until old sessions expire. Removing it early causes 500s.
- Hydra caches a client's `jwks_uri` for an hour and refetches only on unknown `kid`, so a removed client key keeps working there for up to an hour.

## Common misconceptions

- **"`hydra create jwks` is a safe rotation."** It switches signing immediately. Verifiers without refetch-on-miss break, and introspection of older JWT access tokens fails.
- **"If the old key is still in the JWKS, everything signed by it keeps working."** At external verifiers, yes. Inside Hydra, introspection and `id_token_hint` use only the current key.
- **"Refresh gives the client fresh, valid tokens after a rotation."** On v26.2.0 the refreshed tokens carry the old `kid`.
- **"The system secret is just for cookies."** It encrypts the signing keys and session data, and signs opaque tokens. Losing it is losing the database.
- **"Ory re-encrypts data when I add a new secret."** It encrypts only new writes. You must re-put the keys yourself, and sessions cannot be re-encrypted.
- **"Removing a key from my JWKS stops it working everywhere."** Every verifier with a cache, including Hydra for client keys, keeps it until the cache expires.

## Self-check questions

1. Why does putting only the public half of a key into `hydra.jwt.access-token` publish it without making Hydra sign with it?
2. In step 3, why did Hydra's introspection report the unexpired, unrevoked `AT1` as inactive?
3. Explain the refresh trap in step 4b: what is in the header, what signed the token, and why does Hydra's introspection disagree with every other verifier?
4. After switching the ID-token key to `ES256`, which two OpenID Connect requirements does Hydra's discovery document no longer satisfy, and who breaks?
5. Why did `[TWO]` alone break the JWKS endpoint, and why did the `PUT` loop fix it for keys but not for `RT3`?
6. A partner's `private_key_jwt` key leaked and they removed it from their JWKS at 10:00. Until when might Hydra accept assertions signed with it, and how do you close that window sooner?

> [!success]- Answers
> 1. Hydra chooses the signing key with `FindPrivateKey`, which skips keys without private parameters, while the JWKS endpoint publishes the public half of every key in the set.
> 2. Hydra validates a JWT access token during introspection by checking its signature with the current signing key only, ignoring `kid`. After promotion, `AT1`'s signature does not match `at-2`, so introspection reports `token_signature_mismatch` and `active=false`.
> 3. The header carries the `kid` stored in the grant's session when the grant was created (the old, now deleted key). The token was signed with the current key `at-2`. External verifiers look up the key by `kid`, find nothing (or the wrong key), and reject. Hydra's introspection ignores `kid` and verifies with the current key, so it says `active=true`.
> 4. Discovery §3 says `id_token_signing_alg_values_supported` must include `RS256`, and Core §15.1 says OpenID Providers must support signing ID tokens with `RS256`. Discovery listed only `ES256`, so clients that only accept `RS256` or pin the algorithm from discovery fail.
> 5. The keys were encrypted under `ONE`; with only `TWO` configured, AES-GCM authentication fails on decryption, so Hydra cannot load any key, and the JWKS endpoint and token endpoint return 500. The `PUT` deletes and re-inserts each key, which re-encrypts it under the first secret (`TWO`). `RT3`'s session data was also encrypted under `ONE`, and no API rewrites session data, so it stays unreadable without `ONE`.
> 6. Up to an hour after Hydra last fetched their JWKS while `k1` was still published, so roughly until 11:00 at worst. Close it by changing the client's registration at Hydra: a new `jwks_uri` URL (the cache is keyed by URL) or an inline `jwks` without the leaked key.

## Exercises

1. Extend the demo with a resource server that introspects at Hydra and one that validates locally. Run the rotation and count failed requests for each during the 60 seconds after promotion.
2. Repeat step 5 using the `broadcast_keys` route instead: create an `ES256` key in `rotation.next`, list that set in `webfinger.jwks.broadcast_keys`, and confirm whether discovery changes before or after promotion.
3. Measure the refresh trap's reach: issue ten grants, rotate, then refresh each grant twice. Does the second refresh still carry the old `kid`?
4. Write the system-secret rotation as a Kubernetes procedure for a Helm-installed Hydra: which secret keys change, in what order, and what you check between steps.
5. Change the demo's client in step 7 to an inline `jwks` and show that removing `k1` from the registration takes effect immediately.

## What changed in your mental model?

Before: key rotation is "publish, wait, switch, retire", and Hydra implements it with one command. After: Hydra's single command skips the wait, but the code allows a public-first stage. Rotation touches more than the JWKS: Hydra's own introspection and logout use only the current key, refresh chains carry stale `kid` values in v26.2.0, and the system secret underneath protects every key and session. Rotation is a cross-team change with measured waiting periods, not a cron job.

## Can you explain this to a teammate?

A teammate proposes a monthly cron job that runs `hydra create jwks hydra.openid.id-token --alg ES256` "because ES256 is faster". Using steps 3, 4b and 5 of the demo, explain in two minutes what users and clients will see the first time it runs, and propose a safer plan.

## Red-team this design

> The platform team rotates Hydra's signing keys every 30 days with a CronJob that calls `hydra create jwks` for both sets and deletes all keys older than 31 days. APIs introspect JWT access tokens at Hydra's admin API "to be safe". The Helm values generate `secrets.system` with `randAlphaNum` on every upgrade. Partners authenticate with `private_key_jwt` and are told to "just remove a leaked key from your JWKS". The admin API is exposed on the cluster ingress with an IP allow-list.

What can go wrong?

> [!success]- Discussion
> - **Immediate switch:** each run makes the new key the signing key at once; verifiers without refetch-on-miss fail until restart.
> - **Introspection of JWTs:** at every rotation, all outstanding access tokens become `active=false` at introspection. Users see random 401s monthly.
> - **Refresh trap:** every refresh chain older than the rotation yields tokens with the old `kid`; after 31 days that key is deleted and those tokens are unverifiable everywhere until users log in again.
> - **ID tokens and logout:** RP-initiated logout with older `id_token_hint` values fails after each rotation.
> - **Random `secrets.system` per upgrade:** the first upgrade makes every stored key and session undecryptable: JWKS and token endpoints return 500.
> - **Partner key leaks:** removing the key from the partner's JWKS leaves it usable at Hydra for up to an hour. The partner must also change the registration (new `jwks_uri` or inline `jwks`), which needs Hydra admin access.
> - **Admin API on the ingress:** an allow-listed IP or SSRF from inside that range can read private signing keys with `GET /admin/keys/...`. Keep the admin API internal and authenticated.

## Common interview and system-design question

*"How would you rotate signing keys for an OAuth 2.0 authorization server without downtime?"* A strong answer describes publish, wait, switch and retire, with verifiers that cache and refetch on unknown `kid` under a rate limit. It then goes past the generic answer: everything inside the authorization server that verifies its own tokens (introspection, `id_token_hint`, refresh) must accept all published keys, not just the current one; algorithm changes need client compatibility checks and discovery must keep `RS256` for OpenID Connect; the key-encryption secret beneath the signing keys needs its own rotation with re-encryption; and the server itself caches clients' keys, so client key revocation has a delay too. Strong candidates mention testing the procedure against the exact version they run.

## What to build next

Turn the runbook into a script against a staging Hydra and run it end to end, including the system-secret step. Then read [[08 - Logout in Hydra]], which builds on the `id_token_hint` behaviour seen in step 5, and [[03 - Discovery, JWKS and Key Rotation]] for the client side of discovery.

**Next:** [[08 - Logout in Hydra]]
