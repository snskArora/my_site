#iam-ory #protocols #hydra

# ID tokens and their validation

> [!abstract] What you will learn
> - Every claim an ID token can carry, what it means, and which ones identify a user (`iss` plus `sub`, never `email`).
> - The thirteen validation steps of OpenID Connect Core §3.1.3.7, plus the `at_hash` check of §3.1.3.8, and the concrete attack each step stops.
> - A complete ID token validator in Go's standard library, run against real Hydra v26.2.0 tokens and nine forged, replayed, swapped or expired variants.
> - What a popular library (`github.com/coreos/go-oidc/v3` v3.21.0) checks for you and what it leaves to you: `nonce` and `at_hash` are your job.
> - How clock-skew leeway quietly extends token lifetime, shown with a token that expired and was still accepted.
> - What Hydra puts into its ID tokens and how Grafana, a likely homelab client, validates them by default.

## The problem

An ID token is a signed statement: "issuer X says that user Y authenticated to client Z at time T". The relying party (RP, the application that wants to log the user in) accepts that statement and creates a session. Every check the RP skips opens one specific door:

- Skip the signature and anyone can write "I am Ravi".
- Skip `iss` and a token from a different provider is accepted.
- Skip `aud` and a token issued to some other application logs the user in to yours ([[01 - What OIDC Adds to OAuth]] showed this with Mallory's quiz app).
- Skip `nonce` and an old token captured from somewhere can be replayed into a new login.
- Skip `exp` and a token is valid forever.

The specification lists the checks precisely. The work is doing all of them, in a sensible order, and knowing which ones your library does not do.

## Every claim, and what it is for

ID tokens are JSON Web Tokens (JWTs: a base64url-encoded JSON header, a JSON payload of claims, and a signature, [[11 - JWT Anatomy]]). OpenID Connect Core 1.0 (incorporating errata set 2, December 2023) defines these claims:

| Claim | Required | Meaning (Core section) |
|---|---|---|
| `iss` | Yes | Issuer Identifier: "a case-sensitive URL using the https scheme that contains scheme, host, and optionally, port number and path components and no query or fragment components" (§2) |
| `sub` | Yes | Subject Identifier: "A locally unique and never reassigned identifier within the Issuer for the End-User", at most 255 ASCII characters (§2) |
| `aud` | Yes | Audiences. It "MUST contain the OAuth 2.0 client_id of the Relying Party"; a string or an array (§2) |
| `exp` | Yes | Expiry; the current time "MUST be before" it, with "some small leeway, usually no more than a few minutes, to account for clock skew" (§2) |
| `iat` | Yes | Issued-at time (§2) |
| `auth_time` | When `max_age` was sent or it was requested as essential | When the user actually authenticated, which can be long before `iat` under SSO (§2) |
| `nonce` | If the request had one | Copied unchanged from the authentication request (§2) |
| `acr` | No | Authentication Context Class Reference: an agreed name for the assurance level achieved (§2) |
| `amr` | No | Authentication Methods References, such as `pwd`, `otp`, `hwk`, ideally from the IANA registry created by RFC 8176 (§2) |
| `azp` | No | Authorized party. Core says it "only occurs when extensions beyond the scope of this specification are used" and encourages implementations "to not use azp and to ignore it when it does occur" (§2) |
| `at_hash` | No (code flow) | Left half of the hash of the access token, base64url-encoded; binds the ID token to the access token issued with it (§3.1.3.6) |
| `c_hash` | In the hybrid flow | The same for the authorization code (§3.3.2.11) |
| `sid` | No | Session ID at the OP, from the logout specifications ([[07 - Session Management and Logout in OIDC]]) |
| Profile claims | No | `email`, `name`, … ([[04 - UserInfo, Claims and Scopes]]) |

The header matters too: `alg` names the signature algorithm, `kid` names the key in the provider's JSON Web Key Set (JWKS), and `typ` is usually `JWT`.

### Which claims identify the user

Core §5.7 is blunt: "The sub (subject) and iss (issuer) Claims from the ID Token, used together, are the only Claims that an RP can rely upon as a stable identifier for the End-User". It continues: "other Claims such as email, phone_number, preferred_username, and name MUST NOT be used as unique identifiers for the End-User". An issuer may reassign an email address to a different person, and two issuers can both vouch for `asha@example.com`. Store `(iss, sub)` as the key of the external identity in your user table, and treat email as a mutable attribute ([[04 - JIT Provisioning, Account Linking and Domain Claiming]] deals with linking).

## The validation steps

Core §3.1.3.7 says "Clients MUST validate the ID Token in the Token Response in the following manner", followed by a numbered list. In the errata set 2 text, that list has thirteen items:

| Step | Requirement (Core §3.1.3.7) | Attack it stops |
|---|---|---|
| 1 | Decrypt if encryption was negotiated; reject unencrypted tokens if it was | Downgrade from encrypted to plain tokens |
| 2 | "The Issuer Identifier for the OpenID Provider … MUST exactly match the value of the iss (issuer) Claim" | Tokens from another provider, or the same software at a different URL ([[03 - Discovery, JWKS and Key Rotation]]) |
| 3 | `aud` "contains its client_id"; reject "if it contains additional audiences not trusted by the Client" | Tokens issued to another application (token substitution, Core §16.11) |
| 4, 5 | If an extension puts `azp` in the token, validate it; the RP "SHOULD verify that its client_id is the Claim Value" | Confusion when one token serves several parties |
| 6 | Validate the signature with the issuer's keys. For a token received directly from the token endpoint, "the TLS server validation MAY be used to validate the issuer in place of checking the token signature" | Forged or edited tokens |
| 7 | `alg` "SHOULD be the default of RS256 or the algorithm sent by the Client in the id_token_signed_response_alg parameter during Registration" | Algorithm confusion: `none`, or `HS256` keyed with the public key ([[13 - JWT Validation and Attacks]]) |
| 8 | For HMAC algorithms, the key is the client secret | Using the wrong key material |
| 9 | "The current time MUST be before the time represented by the exp Claim" | Use of stale tokens |
| 10 | `iat` "can be used to reject tokens that were issued too far away from the current time" | Old tokens; limits how long nonces must be remembered |
| 11 | If a nonce was sent, "a nonce Claim MUST be present and its value checked to verify that it is the same value as the one that was sent" | Replay of an ID token from another login ([[05 - state, nonce and PKCE - Who Protects Against What]]) |
| 12 | If `acr` was requested, check the value is appropriate | Weaker authentication than asked for ([[05 - Step-Up Authentication Challenge]]) |
| 13 | If `auth_time` was requested (for example with `max_age`), check it and re-authenticate if "too much time has elapsed" | A stale SSO session passed off as a fresh login |

§3.1.3.8 then adds the access token check: if the ID token contains `at_hash`, the client "MAY use it to validate the Access Token". The procedure (§3.2.2.9) hashes the access token with the hash function of the ID token's `alg` (SHA-256 for RS256), takes the left-most half, base64url-encodes it and compares.

> [!info] Standard versus implementation: the "TLS instead of signature" allowance
> Step 6 allows a code-flow client to skip the signature check, because the token came straight from the provider over a TLS connection the client verified. Some products rely on this; Grafana's generic OAuth integration, for example, does not verify ID token signatures unless you enable it (see [[#In the homelab]]). The allowance holds only when the token really came from the token endpoint over properly verified TLS. Tokens that arrive through the browser (implicit and hybrid flows, `id_token_hint`, anything posted to you) must always be signature-checked. Checking the signature everywhere costs microseconds and removes a class of mistakes.

### A sensible order

The specification lists checks; it does not mandate an order. In code, verify the signature *before* believing any claim in the payload, because until then the payload is attacker-controlled text:

```mermaid
flowchart TD
    A["Split into header, payload, signature"] --> B{"alg in the allow-list from discovery?"}
    B -->|no| X["Reject"]
    B -->|yes| C{"kid found in the issuer's JWKS (refetch once if unknown)?"}
    C -->|no| X
    C -->|yes| D{"Signature valid?"}
    D -->|no| X
    D -->|yes| E{"iss equals the configured issuer?"}
    E -->|no| X
    E -->|yes| F{"aud contains our client_id and nothing untrusted?"}
    F -->|no| X
    F -->|yes| G{"exp in the future, iat recent (small leeway)?"}
    G -->|no| X
    G -->|yes| H{"nonce equals the one stored in this browser session?"}
    H -->|no| X
    H -->|yes| I{"auth_time and acr acceptable, at_hash matches?"}
    I -->|no| X
    I -->|yes| J["Accept: key the user on iss plus sub, start a local session"]
```

## Seeing it: one validator, ten tokens

The demo runs two Hydra v26.2.0 instances. Hydra A (`http://127.0.0.1:20410`) is the real provider for `app-web`. Hydra B (`http://127.0.0.1:20413`) is a look-alike that Mallory controls, with a client registered under the *same* `client_id` and secret as `app-web`. The program collects genuine tokens from real logins, builds forgeries from them, and runs each through two validators:

- `Validate` in `validate.go`: the steps above, written with Go's standard library.
- `go-oidc`: `github.com/coreos/go-oidc/v3` v3.21.0 (released 2026-09-01), configured the usual way with `oidc.NewProvider` and `provider.Verifier(&oidc.Config{ClientID: app})`, followed by the two checks its documentation leaves to the caller.

`validate.go` (Go 1.27.4, standard library only):

```go
package main

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"
)

// Expect is what the relying party knows before it sees the token.
type Expect struct {
	Issuer      string   // from configuration, confirmed by discovery
	ClientID    string   // our own client_id
	Algs        []string // from id_token_signing_alg_values_supported
	Nonce       string   // stored in our session before redirecting
	MaxAge      int64    // -1 if not sent
	AccessToken string   // returned next to the ID token, for at_hash
	Skew        time.Duration
	Keys        func(kid string) *rsa.PublicKey
}

type step struct{ name, result string }

func b64json(s string) (map[string]any, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, err
	}
	m := map[string]any{}
	return m, json.Unmarshal(raw, &m)
}

func num(v any) int64 { f, _ := v.(float64); return int64(f) }

// Validate follows OpenID Connect Core 1.0 section 3.1.3.7, then 3.1.3.8 (at_hash).
// It stops at the first failure and returns the steps it ran.
func Validate(idt string, e Expect) ([]step, bool) {
	var out []step
	pass := func(n, r string) { out = append(out, step{n, "ok   " + r}) }
	fail := func(n, r string) ([]step, bool) { out = append(out, step{n, "FAIL " + r}); return out, false }

	p := strings.Split(idt, ".")
	if len(p) != 3 {
		return fail("parse", "not three parts (encrypted ID tokens are not used here)")
	}
	h, err1 := b64json(p[0])
	c, err2 := b64json(p[1])
	if err1 != nil || err2 != nil {
		return fail("parse", "header or payload is not base64url JSON")
	}
	alg, _ := h["alg"].(string)
	if !slices.Contains(e.Algs, alg) {
		return fail("alg allow-list", fmt.Sprintf("alg %q is not in %v", alg, e.Algs))
	}
	pass("alg allow-list", alg)
	kid, _ := h["kid"].(string)
	key := e.Keys(kid)
	if key == nil {
		return fail("signature", fmt.Sprintf("no key with kid %q at the issuer's jwks_uri", kid))
	}
	sig, _ := base64.RawURLEncoding.DecodeString(p[2])
	sum := sha256.Sum256([]byte(p[0] + "." + p[1]))
	if rsa.VerifyPKCS1v15(key, crypto.SHA256, sum[:], sig) != nil {
		return fail("signature", "RS256 signature does not verify with kid "+kid)
	}
	pass("signature", "verified with kid "+kid[:8]+"...")
	if c["iss"] != e.Issuer {
		return fail("iss", fmt.Sprintf("%v != expected %s", c["iss"], e.Issuer))
	}
	pass("iss", e.Issuer)
	var aud []string
	switch a := c["aud"].(type) {
	case string:
		aud = []string{a}
	case []any:
		for _, x := range a {
			s, _ := x.(string)
			aud = append(aud, s)
		}
	}
	if !slices.Contains(aud, e.ClientID) {
		return fail("aud", fmt.Sprintf("%v does not contain our client_id", aud))
	}
	if len(aud) > 1 {
		return fail("aud", fmt.Sprintf("extra audiences %v are not trusted", aud))
	}
	pass("aud", "contains our client_id and nothing else")
	if azp, ok := c["azp"].(string); ok && azp != e.ClientID {
		return fail("azp", azp+" is not our client_id")
	}
	now := time.Now()
	exp := time.Unix(num(c["exp"]), 0)
	if !now.Before(exp.Add(e.Skew)) {
		return fail("exp", fmt.Sprintf("expired %s ago", now.Sub(exp).Round(time.Second)))
	}
	if now.Before(exp) {
		pass("exp", "in the future")
	} else {
		pass("exp", fmt.Sprintf("expired %s ago, inside the %s leeway", now.Sub(exp).Round(time.Second), e.Skew))
	}
	if iat := time.Unix(num(c["iat"]), 0); iat.After(now.Add(e.Skew)) || now.Sub(iat) > 5*time.Minute {
		return fail("iat", fmt.Sprintf("issued at %s, outside our 5 minute window", iat.UTC().Format(time.TimeOnly)))
	}
	pass("iat", "within 5 minutes")
	if n, _ := c["nonce"].(string); n != e.Nonce {
		return fail("nonce", fmt.Sprintf("%q != the nonce stored in this session", n))
	}
	pass("nonce", "matches this session")
	if e.MaxAge >= 0 {
		at, ok := c["auth_time"]
		if !ok || now.Unix()-num(at) > e.MaxAge+int64(e.Skew.Seconds()) {
			return fail("auth_time", "missing or older than max_age")
		}
		pass("auth_time", fmt.Sprintf("%ds ago, max_age %d", now.Unix()-num(at), e.MaxAge))
	}
	if ah, ok := c["at_hash"].(string); ok && e.AccessToken != "" {
		s := sha256.Sum256([]byte(e.AccessToken))
		if want := base64.RawURLEncoding.EncodeToString(s[:16]); ah != want {
			return fail("at_hash", fmt.Sprintf("%s != hash of the access token we received (%s)", ah, want))
		}
		pass("at_hash", "matches the access token")
	}
	return out, true
}

func toRSA(k map[string]any) *rsa.PublicKey {
	n, _ := base64.RawURLEncoding.DecodeString(k["n"].(string))
	e, _ := base64.RawURLEncoding.DecodeString(k["e"].(string))
	return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
}
```

> [!warning] Toy code
> This validator handles RS256 only, a single audience, and no encrypted tokens. It is here to make each step visible. In production, use a maintained library and add the checks the library leaves to you, as the go-oidc rows of the output show.

The part of `main.go` that builds the test cases (the login app, client registration and the `login` helper are the same pattern as in [[01 - What OIDC Adds to OAuth]]; full source in `demos/03-protocols/03-02-id-token-validation/`):

```go
	app, secret := newClient(opA, map[string]any{"client_name": "app-web"})
	other, otherSecret := newClient(opA, map[string]any{"client_name": "other-app"})
	newClient(opB, map[string]any{"client_name": "lookalike", "client_id": app, "client_secret": secret})

	good := login(opA, app, secret, "&max_age=300")
	second := login(opA, app, secret, "")
	foreign := login(opA, other, otherSecret, "")
	impostor := login(opB, app, secret, "")
	call("PUT", opA.admin+"/clients/"+app+"/lifespans",
		map[string]any{"authorization_code_grant_id_token_lifespan": "2s"}, "", "")
	short := login(opA, app, secret, "")
	time.Sleep(3 * time.Second)

	parts := strings.Split(good.idt, ".")
	c, _ := b64json(parts[1])
	c["sub"] = "ravi"
	forged, _ := json.Marshal(c)
	tampered := parts[0] + "." + b64.EncodeToString(forged) + "." + parts[2]
	none := b64.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`)) + "." + parts[1] + "."
	der, _ := x509.MarshalPKIXPublicKey(keys(func() string { h, _ := b64json(parts[0]); return h["kid"].(string) }()))
	hsHeader := b64.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	mac := hmac.New(sha256.New, der)
	mac.Write([]byte(hsHeader + "." + parts[1]))
	hs := hsHeader + "." + parts[1] + "." + b64.EncodeToString(mac.Sum(nil))

	type tc struct {
		name, idt, at, nonce string
		maxAge               int64
	}
	cases := []tc{
		{"1 genuine ID token, as received", good.idt, good.at, good.nonce, 300},
		{"2 payload edited: sub=ravi", tampered, good.at, good.nonce, 300},
		{"3 alg none, signature removed", none, good.at, good.nonce, 300},
		{"4 HS256 keyed with the public key", hs, good.at, good.nonce, 300},
		{"5 genuine, but issued to other-app", foreign.idt, foreign.at, good.nonce, -1},
		{"6 other issuer, same client_id", impostor.idt, impostor.at, good.nonce, -1},
		{"7 genuine, from an older login (replay)", second.idt, second.at, good.nonce, -1},
		{"8 genuine, 2s lifetime, checked 3s later", short.idt, short.at, short.nonce, -1},
		{"9 genuine ID token, swapped access token", good.idt, second.at, good.nonce, 300},
	}
```

For each case the program calls `Validate` with a 30-second leeway, then `verifier.Verify`, and, if go-oidc accepts, the caller-side checks: compare `t.Nonce` with the session's nonce and call `t.VerifyAccessToken(accessToken)`. Thirty seconds after the loop it checks the short-lived token again as case 10. `run.sh` starts both Hydras with `hydra-a.yml` and `hydra-b.yml` (the same file as in [[01 - What OIDC Adds to OAuth]] with public/admin ports 20410/20411 and 20413/20414, login apps on 20412 and 20415, and different system secrets).

Output (Ory Hydra v26.2.0, go-oidc v3.21.0, go-jose v4.1.4, Go 1.27.4, captured 2026-11-29; two consecutive runs gave the same verdicts; client IDs, `kid`s, nonces, hashes and the exact seconds in cases 1 and 8 vary):

```text
Version:    v26.2.0
discovery: issuer=http://127.0.0.1:20410 id_token_signing_alg_values_supported=[RS256]
app-web client_id=141a0457-9fbb-41af-85ab-69b661a9f209, other-app client_id=be52570a-bc7b-4c27-bf88-cd30d9d9c346

== case 1 genuine ID token, as received
   alg allow-list  ok   RS256
   signature       ok   verified with kid ab1e8023...
   iss             ok   http://127.0.0.1:20410
   aud             ok   contains our client_id and nothing else
   exp             ok   in the future
   iat             ok   within 5 minutes
   nonce           ok   matches this session
   auth_time       ok   4s ago, max_age 300
   at_hash         ok   matches the access token
   our validator:          ACCEPT
   go-oidc Verify:         ACCEPT sub=asha
   go-oidc + caller checks: ACCEPT
== case 2 payload edited: sub=ravi
   signature       FAIL RS256 signature does not verify with kid ab1e8023-f777-4cac-ae56-99b46811bed1
   our validator:          REJECT
   go-oidc Verify:         REJECT (failed to verify signature: failed to verify id token signature)
== case 3 alg none, signature removed
   alg allow-list  FAIL alg "none" is not in [RS256]
   our validator:          REJECT
   go-oidc Verify:         REJECT (oidc: malformed jwt: unexpected signature algorithm "none"; expected ["RS256"])
== case 4 HS256 keyed with the public key
   alg allow-list  FAIL alg "HS256" is not in [RS256]
   our validator:          REJECT
   go-oidc Verify:         REJECT (oidc: malformed jwt: unexpected signature algorithm "HS256"; expected ["RS256"])
== case 5 genuine, but issued to other-app
   aud             FAIL [be52570a-bc7b-4c27-bf88-cd30d9d9c346] does not contain our client_id
   our validator:          REJECT
   go-oidc Verify:         REJECT (oidc: expected audience "141a0457-9fbb-41af-85ab-69b661a9f209" got ["be52570a-bc7b-4c27-bf88-cd30d9d9c346"])
== case 6 other issuer, same client_id
   signature       FAIL no key with kid "67c2dc2f-d38a-4ff0-8a2f-1b6715994da3" at the issuer's jwks_uri
   our validator:          REJECT
   go-oidc Verify:         REJECT (failed to verify signature: failed to verify id token signature)
== case 7 genuine, from an older login (replay)
   nonce           FAIL "K6j_XurssaLcbsSbFz0yaA" != the nonce stored in this session
   our validator:          REJECT
   go-oidc Verify:         ACCEPT sub=asha
   go-oidc + caller checks: REJECT (caller's nonce check)
== case 8 genuine, 2s lifetime, checked 3s later
   exp             ok   expired 2s ago, inside the 30s leeway
   our validator:          ACCEPT
   go-oidc Verify:         REJECT (oidc: token is expired (Token Expiry: 2026-11-29 03:29:48 +0000 UTC))
== case 9 genuine ID token, swapped access token
   at_hash         FAIL W0SdePmAb_5S9McB6crJZA != hash of the access token we received (BQuf3PZ09_93odSIiL0MNA)
   our validator:          REJECT
   go-oidc Verify:         ACCEPT sub=asha
   go-oidc + caller checks: REJECT (VerifyAccessToken: access token hash does not match value in ID token)
== case 10 the case 8 token, 30s later still
   exp             FAIL expired 32s ago
   our validator:          REJECT
   go-oidc Verify:         REJECT (oidc: token is expired (Token Expiry: 2026-11-29 03:29:48 +0000 UTC))
```

### Reading the output

- **Case 1** walks every step for a genuine token. `auth_time` passed because the request sent `max_age=300` and Asha had logged in four seconds earlier.
- **Case 2: the signature covers the payload.** Changing one claim breaks it. Base64url-decoding is not verification.
- **Cases 3 and 4: the algorithm allow-list.** Both validators take the allowed algorithms from configuration or discovery (`id_token_signing_alg_values_supported=[RS256]`), never from the token header, so `none` and the classic "HS256 keyed with the RSA public key" confusion die before any cryptography runs.
- **Case 5: `aud`.** A genuine, correctly signed Hydra ID token for the same user, issued to `other-app`, is rejected. This is the check that makes OIDC login safe where OAuth-only login was not.
- **Case 6: the issuer and its keys belong together.** Mallory's Hydra B issued a token whose `aud` matches `app-web` (she registered the same client ID there). It fails at the signature because the RP takes keys only from the configured issuer's `jwks_uri`. Had it got that far, `iss` (`http://127.0.0.1:20413`) would have failed too. An RP that fetched keys from wherever the token pointed, or accepted any issuer in a list without binding keys to issuers, would accept it ([[03 - Discovery, JWKS and Key Rotation]]).
- **Case 7: `nonce`, and the first library gap.** The token is genuine, for this user and this client, and unexpired: it is just from a different login. Only the nonce check catches it, and go-oidc's `Verify` **accepted it**. Its source says so in the doc comment: "Verify does NOT do nonce validation, which is the caller's responsibility" (`oidc/verify.go`, v3.21.0). With the caller's comparison added, the replay is rejected.
- **Case 8: leeway extends lifetime.** The token expired two seconds earlier, and our validator, with a 30-second clock-skew allowance, accepted it. go-oidc has no leeway on `exp` (it does allow five minutes on `nbf`) and rejected it. Leeway exists for servers whose clocks differ; each second of it is a second longer that a stolen token works. Keep it small, and fix clocks with NTP rather than raising it.
- **Case 9: `at_hash`, the second library gap.** A genuine ID token paired with an access token from a different login. The ID token itself is fine, so `Verify` accepts; only `at_hash` reveals the swap. go-oidc offers `VerifyAccessToken`, which you must call yourself.
- **Case 10:** after the leeway, our validator also rejects the expired token.

## Libraries: what they do and what you still owe

| Check | go-oidc v3.21.0 `Verify` | You must add |
|---|---|---|
| Algorithm allow-list | Yes; from `SupportedSigningAlgs`, else discovery, else RS256 | Nothing |
| Signature, key from issuer's JWKS | Yes; refetches the JWKS on an unknown `kid` | Nothing (but see JWKS behaviour in [[03 - Discovery, JWKS and Key Rotation]]) |
| `iss` | Yes, exact match with the provider URL | Nothing |
| `aud` contains `client_id` | Yes; extra audiences are not rejected | Reject untrusted extra audiences if your provider can emit them |
| `exp` | Yes, no leeway | Nothing |
| `iat` window | No | Optional |
| `nonce` | **No** | Compare `token.Nonce` with the value stored in the browser session |
| `auth_time` versus `max_age`, `acr` | No | Check when you asked for them |
| `at_hash` | **No**, unless you call `token.VerifyAccessToken(at)` | Call it |

This pattern is common: libraries do the cryptography and the static checks, and leave everything that depends on *your session* (nonce, max_age) to you. Read your library's documentation for exactly those items.

> [!danger] Production-critical
> Store the nonce server-side or in an `HttpOnly`, `Secure` cookie bound to the login attempt, compare it after validation, and delete it after one use. A library that "validated the ID token" has not checked the nonce unless you made it.

## What each party trusts

| Party | Trusts | Is protected by |
|---|---|---|
| RP | The issuer URL it was configured with, the keys published there, its own clock | Steps 2, 6 and 7 (issuer, keys, algorithm), 9 and 10 (time) |
| RP session | The nonce and PKCE verifier it stored before redirecting | Step 11 (nonce), PKCE at the token endpoint |
| OP | Nothing about the RP's checks | Nothing; if the RP skips steps, the OP cannot help |
| User | That the RP checks `aud` and `nonce` | Those checks; otherwise any app the user ever logged in to can impersonate them |

## How it looks in Ory

Hydra v26.2.0 builds every ID token in `updateSessionWithRequest` (`oauth2/handler.go`) and signs it with the newest key of the `hydra.openid.id-token` key set (RS256 by default):

| Claim | Hydra behaviour |
|---|---|
| `aud` | Always `[client_id]`, an array with one element; there is no setting to add audiences |
| `azp` | Not emitted |
| `nonce` | Copied from the request. Hydra requires one for the implicit flow and for hybrid flows that return an ID token, with a minimum length of 8 characters (`fosite/handler/openid/flow_implicit.go`, `flow_hybrid.go`); the code flow does not require one |
| `auth_time` | Always present; reflects the original login when the login screen was skipped |
| `acr`, `amr` | Whatever your login app passed when accepting the login. Hydra does not verify them, so the RP's trust in `acr` is trust in your login app |
| `at_hash` | Present in the code flow |
| `jti`, `rat`, `sid` | Present; `rat` (requested at) is a non-registered claim from Hydra's OAuth library |
| `typ` header | `JWT` |

- **Lifetime:** `ttl.id_token` (default `1h`), overridable per client and grant type with `PUT /admin/clients/{id}/lifespans` (`authorization_code_grant_id_token_lifespan`, `implicit_grant_id_token_lifespan`, `refresh_token_grant_id_token_lifespan`, `device_authorization_grant_id_token_lifespan`), as case 8 used.
- **Refreshed ID tokens** keep `sub`, `aud` and `auth_time` and get a new `iat`; Hydra also keeps the original `nonce` ([[14 - Access, ID and Refresh Tokens]] has the captured evidence). Do not run the nonce comparison against refreshed ID tokens as if they were new logins.
- **Encryption:** Hydra's discovery document advertises no ID token encryption algorithms, so step 1 does not arise with Hydra.

> [!warning] Trap: `acr` and `amr` are only as honest as your login app
> Hydra signs whatever `acr` and `amr` your login app hands it. If an RP grants admin rights on `acr=aal2`, your login app must set that value only after a second factor really succeeded. With Kratos as the login provider, derive it from the Kratos session's authentication assurance level (`aal`) ([[08 - MFA, Passkeys and Step-Up in Kratos]]).

## In the homelab

Grafana, the first homelab tool likely to become a Hydra client, does not verify ID token signatures by default. Its documentation says: "By default, Grafana extracts user information from ID tokens without validating their cryptographic signatures", with `validate_id_token` defaulting to `false` and `jwk_set_url` required when you turn it on ([Grafana generic OAuth: Configure JWT ID token validation](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/generic-oauth/), read 2026-11-29). That is within Core's step 6 allowance as long as Grafana talks to Hydra's token endpoint over verified TLS. In the capstone, set `validate_id_token = true` with `jwk_set_url` pointing at Hydra's `/.well-known/jwks.json` anyway: it costs nothing and protects against a misconfigured `tls_skip_verify_insecure` or an internal plain-HTTP hop.

> [!question] Verify against current documentation
> The Grafana page describes the current release; the homelab pins its Grafana image by digest through Helm chart 14.6.1. Check the documentation for the version you run before relying on these defaults.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Any token from your OP logs in to your app, even ones issued to other apps | `aud` not checked, or checked against a list of "our apps" |
| Replayed login responses work | `nonce` not stored or not compared; common with libraries that leave it to the caller |
| `unexpected signature algorithm` | Allow-list too narrow, or the OP changed algorithm; read `id_token_signing_alg_values_supported` |
| `failed to verify signature` right after a key rotation | JWKS cached without refetch on unknown `kid` ([[03 - Discovery, JWKS and Key Rotation]]) |
| `issuer URL provided to client ... did not match` or `id token issued by a different provider` (go-oidc wording) | Configured issuer differs from the token's `iss` in scheme, host, port, path or trailing slash |
| Tokens rejected as expired on one server only | Clock drift; fix NTP instead of widening leeway |
| Two people share one account | Users keyed on `email` instead of `iss` plus `sub` |
| Admin pages reachable after a password-only login | `acr` or `auth_time` not checked for sensitive actions |

## Debugging

- **Decode before you debug:** split on `.`, base64url-decode header and payload, and read `iss`, `aud`, `exp`, `nonce`, `kid` and `alg` ([[11 - JWT Anatomy]]).
- **Compare the issuer byte for byte** with what you configured, including scheme, port and trailing slash.
- **Fetch the JWKS** and confirm the token's `kid` is in it: `curl -s https://auth.example.com/.well-known/jwks.json | jq -r '.keys[].kid'`.
- **Check clocks:** `date -u` on the RP and compare with the token's `iat`. Several seconds of difference is a problem to fix, not to absorb.
- **Log the failing step, not the token.** Logging full ID tokens leaks personal data and, during their lifetime, a credential.
- **Reproduce with the demo:** add your failing token as an extra case in `main.go` and see which step rejects it.

## When to use what

| Situation | Approach |
|---|---|
| Server-side web app, code flow | A maintained library, plus your own nonce and `at_hash` checks; signature checking on even though step 6 allows skipping it |
| Single-page app | Do not validate in the browser; use a backend for frontend that validates and keeps tokens server-side ([[10 - Tokens vs Sessions]]) |
| Mobile app | Validate in the app with a library such as AppAuth's, or in your backend after the app passes the code; tokens in platform storage ([[07 - OAuth for Native Apps and CLIs]]) |
| Sensitive action after an old SSO login | Request `max_age` or `prompt=login` and check `auth_time` (and `acr` if you need a second factor) |
| Token arrives through the browser or from another party | Full validation including signature, always |

## Key takeaways

- An ID token is a signed statement about one login, addressed to one client. Validation means checking every part of that sentence.
- Core §3.1.3.7 lists thirteen steps; the essential ones are algorithm allow-list, signature with the issuer's keys, `iss`, `aud`, `exp`, and `nonce`, plus `auth_time` and `acr` when you asked for them.
- Identify users by `iss` plus `sub`. Email is an attribute.
- Libraries check the static parts. `nonce`, `max_age` and often `at_hash` depend on your session and are left to you.
- Leeway for clock skew is extra lifetime for stolen tokens; keep it small.
- Hydra signs whatever `acr`, `amr` and extra claims your login and consent apps give it.

## Common misconceptions

- **"A valid signature means a valid token."** A token signed by your OP may be for another client, from an old login, or expired.
- **"The library validated it, so the nonce is checked."** go-oidc, captured above, accepts a replayed token until you compare the nonce yourself.
- **"`aud` can be a list of all our apps."** Each RP checks for its own `client_id`. Accepting siblings' tokens re-creates the substitution problem.
- **"`exp` controls how long the user stays logged in."** It controls how long the token is acceptable for *starting* a session. The RP's own session lifetime is separate.
- **"`email_verified: true` makes email a safe key."** It says the address was verified at some point. The issuer may still reassign it, and another issuer may vouch for the same address.

## Self-check questions

1. Why should the algorithm allow-list come from configuration or discovery and never from the token's header?
2. In case 6, Mallory's Hydra issued a token with the right `aud`. Which two checks protect the RP, and what design mistake would defeat both?
3. Why did go-oidc accept the replayed token in case 7, and what exactly must the caller compare?
4. What does `at_hash` protect against that the ID token's signature cannot?
5. Your validator uses a five-minute leeway. What does that mean for a stolen ID token with a five-minute lifetime?
6. Which user identifier should go into your database, and why not `email`?

> [!success]- Answers
> 1. The header is attacker-controlled until the signature is verified. If the token can choose `none` or `HS256`, the attacker chooses the algorithm the verifier uses, which enables unsigned tokens or HMAC signatures computed with the public key.
> 2. The key lookup (keys only from the configured issuer's `jwks_uri`) and the exact `iss` comparison. A validator that trusts any issuer from a list and fetches keys from that issuer's discovery, without binding the expected issuer to the RP's configuration for this login, would accept Mallory's token.
> 3. Its `Verify` does not check `nonce` by design. The caller must compare the token's `nonce` claim with the nonce generated for this login and stored in this browser's session, and reject on mismatch or absence.
> 4. Substitution of the access token. The ID token is genuine and signed, but an attacker could pair it with a different access token (one from another login); the signature covers only the ID token. `at_hash` ties the two together.
> 5. The token is accepted for up to ten minutes after issue instead of five: leeway doubles the window in which a stolen token works.
> 6. The pair `(iss, sub)`. Core §5.7 says only that pair is stable and unique; email can change, be reassigned, or be asserted by several issuers.

## Exercises

1. Add a case 11 to the demo: take a genuine token and change only the header's `kid` to a random value. Which step rejects it in each validator, and how many JWKS downloads does each trigger?
2. Change `Skew` to zero and rerun. Then think about a fleet of RP servers with 2 seconds of clock difference: what failure would users see?
3. Implement `c_hash` validation for the hybrid flow (`response_type=code id_token`) in `Validate`, following Core §3.3.2.11, and test it against Hydra with a client that allows that response type.
4. In [[Lab 06 - Decoding and Validating Tokens]], validate a Hydra ID token from the command line with `openssl dgst -sha256 -verify`, building the PEM key from the JWKS.

## What changed in your mental model?

Before: validating an ID token means "check the signature". After: the signature only proves the OP wrote it. The other checks prove it was written *for you* (`aud`), *by the OP you meant* (`iss`, keys), *for this login* (`nonce`), *recently enough* (`exp`, `iat`, `auth_time`) and *together with this access token* (`at_hash`). Libraries cover the half that does not depend on your session; the half that does is yours.

## Can you explain this to a teammate?

A teammate says "we use a certified OIDC library, so ID token validation is handled". Using cases 7 and 9 of the demo, explain in two minutes which two checks are still missing and where in your callback handler they belong.

## Red-team this design

> A company runs one OpenID Provider for twelve internal apps. To keep configuration simple, every app's validator accepts a token if its `aud` is any of the twelve client IDs. The validator reads `alg` from the token header and supports RS256 and HS256 "for compatibility". The nonce is sent but never checked because "PKCE already protects the code". Users are matched on `email`. Leeway is 15 minutes because "some servers drift".

What can go wrong?

> [!success]- Discussion
> - **Shared audience list:** a token issued to the least secure of the twelve apps logs the user in to all twelve. Each app must accept only its own `client_id`.
> - **`alg` from the header with HS256 enabled:** an attacker signs a token with HMAC using the RSA public key as the secret; the validator happily verifies it. Pin RS256 (or whatever discovery lists) per issuer.
> - **No nonce check:** PKCE protects the code exchange, but any ID token that reaches the app through another path (logs, `id_token_hint`, hybrid responses, a future flow change) can be replayed. RFC 9700 §4.5.3.2 also notes that nonce protection only works if the client checks it before using any token.
> - **Matching on `email`:** account takeover when an address is reassigned, and confusion when a second issuer is added.
> - **Fifteen-minute leeway:** a stolen token works for 15 minutes past `exp`. Fix NTP.
> - **Better design:** per-app `aud` checks, algorithm pinned from discovery, nonce stored and compared, users keyed on `iss` plus `sub`, leeway of seconds, and a library with the caller-side checks wrapped in one shared helper.

## Common interview and system-design question

*"How do you validate an ID token?"* A strong answer lists, in order: decode the header and check `alg` against an allow-list from discovery; find the key by `kid` in the issuer's JWKS (refetch once on miss); verify the signature; check `iss` exactly, `aud` contains your `client_id` and nothing untrusted, `exp` with seconds of leeway, `iat` sane; compare `nonce` with the value bound to this browser session; check `auth_time` against `max_age` and `acr` when requested; verify `at_hash` against the access token. It then keys the user on `iss` plus `sub` and starts a local session. Strong candidates mention that libraries often leave nonce and `at_hash` to the caller, that Core allows skipping the signature for tokens from the token endpoint over TLS but that doing the check anyway is cheap, and that ID tokens must never be accepted by APIs.

## What to build next

Do exercise 1: it leads straight into how keys are found and cached, which is the subject of [[03 - Discovery, JWKS and Key Rotation]].

**Next:** [[03 - Discovery, JWKS and Key Rotation]]
