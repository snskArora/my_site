#iam-ory #ory-stack #kratos

# MFA, passkeys and step-up in Kratos

> [!abstract] What you will learn
> - How Kratos models assurance: authentication methods with an AAL each, a session AAL computed from them, and an identity's "highest available" AAL.
> - How TOTP, lookup secrets (backup codes), WebAuthn security keys and passkeys are enrolled and used, request by request against Kratos v26.2.0.
> - How step-up works: `aal=aal2` login flows on an existing session, `required_aal` on `whoami` and settings, `refresh=true` for privileged actions.
> - Why passkeys resist phishing, shown byte by byte with a software authenticator that Kratos accepts from the right origin and rejects from a phishing page.
> - What Kratos does not do, measured: it accepts the same TOTP code twice, does not limit wrong TOTP guesses, and stores backup codes in plain text, against NIST SP 800-63B-4.
> - How to choose factors and settings for a real deployment.

## The problem

A password alone fails in predictable ways: it gets phished, reused, and stuffed from breach lists ([[05 - Passwords Done Right]]). Multi-factor authentication (MFA) adds a second, different kind of proof, so that a stolen password is not enough. Module 01 covered the factors in general ([[06 - MFA, TOTP and Recovery]], [[07 - Passkeys and WebAuthn]]). In Kratos you have to make concrete decisions:

- Which factors to offer, and which count as "second".
- When to demand the second factor: at every login, only for sensitive actions (step-up), or only when the user has set one up.
- How applications find out how strongly the current session was authenticated.
- What happens when the user loses the second factor ([[06 - Recovery and Verification]]).

## Concepts

### AAL in Kratos

NIST SP 800-63B-4 defines authentication assurance levels (AAL): AAL1 is single-factor, AAL2 requires two factors ("either a multi-factor authenticator or a combination of two separate authentication factors") and must offer a phishing-resistant option, AAL3 requires a hardware-backed, phishing-resistant cryptographic authenticator ([SP 800-63B-4, AAL2](https://pages.nist.gov/800-63-4/sp800-63b.html#aal2req)). Kratos borrows the names but uses its own, simpler rule.

Every completed authentication method adds an entry to the session's `authentication_methods` list (its AMR, "authentication methods references"), each with a fixed AAL:

| Method | AAL Kratos records | Role |
|---|---|---|
| `password` | aal1 | First factor |
| `oidc` (social sign-in) | aal1 | First factor |
| `code` (email or SMS one-time code) | aal1, or aal2 whenever `selfservice.methods.code.mfa_enabled` is true: the label comes from the config, not from how the code was used (`CompletedAuthenticationMethod` in `selfservice/strategy/code/strategy_login.go`) | Either |
| `passkey` | aal1 (`CompletedAuthenticationMethod` in `selfservice/strategy/passkey/passkey_strategy.go`) | First factor |
| `webauthn` | aal2 by default; aal1 when `webauthn.config.passwordless: true` | Second factor (security key) |
| `totp` | aal2 | Second factor |
| `lookup_secret` | aal2 | Second factor (backup codes) |

The session's AAL is aal2 if its AMR contains at least one aal1 method and at least one aal2 method, otherwise aal1 (`SetAuthenticatorAssuranceLevel` in `session/session.go`). The identity's *available* AAL is aal2 as soon as it has any second-factor credential, aal1 if it has only first-factor credentials, and `aal0` if it has none (`SetAvailableAAL` in `identity/identity.go`). `required_aal: highest_available` compares the two.

> [!info] Standard versus implementation
> NIST counts a passkey with user verification (a PIN or biometric on the device) as a multi-factor cryptographic authenticator, which on its own reaches AAL2. Kratos records every passkey login as aal1, because its rule is about the *kind* of method, not about the authenticator's properties. If your policy follows NIST, a passkey-only Kratos session is stronger than its `aal1` label says; if your policy follows Kratos's labels, a passkey user who also enrols TOTP will be asked for TOTP after the passkey.

### The factors

**TOTP** (time-based one-time password, RFC 6238): Kratos generates a 160-bit secret (`secretSize = 160 / 8` in `selfservice/strategy/totp/generator.go`), shows it as a QR code and as text, and asks for one code to confirm. Codes are 6 digits, SHA-1, 30-second steps, and Kratos accepts the current step plus one step either side (`totp.Validate` from `github.com/pquerna/otp` v1.4.0, `Skew: 1`). TOTP is not phishing-resistant: a fake login page can ask for the code and relay it within its 90-second acceptance window.

**Lookup secrets** (backup codes): 12 codes of 8 lowercase letters and digits (`numCodes = 12` and `randx.MustString(8, randx.AlphaLowerNum)` in `selfservice/strategy/lookup/settings.go`), each usable once, meant to be printed or stored in a password manager for when the phone is lost.

**WebAuthn and passkeys.** WebAuthn (W3C Web Authentication) lets a site register a public key held by an authenticator (a phone, a laptop's secure hardware, a security key) and later verify signatures from it. The browser writes the page's origin into the signed data, so a signature made on a phishing site does not verify at the real one. Kratos has two methods built on it:

| | `webauthn` | `passkey` |
|---|---|---|
| Intended use | Security keys as a second factor (or passwordless when `passwordless: true`) | Passkeys as the first and only factor |
| Discoverable credential (no username needed) | Not required | Required (`residentKey: required` in the options Kratos generates) |
| AAL | aal2 (aal1 if passwordless) | aal1 |
| Config | `selfservice.methods.webauthn.config.rp` | `selfservice.methods.passkey.config.rp` (`display_name` and `id` required) |

The relying party (RP) configuration says which site the keys belong to: `rp.id` is a domain (the browser only allows it if it equals or is a registrable suffix of the page's host), and `rp.origins` lists the exact origins whose signatures Kratos accepts.

### Step-up and privileged sessions

Kratos has three related controls:

- **`session.whoami.required_aal`** (default `highest_available`): `GET /sessions/whoami` answers `403 session_aal2_required` with a `redirect_browser_to` pointing at a login flow with `aal=aal2` when the session is below what the identity has available. Applications (and Oathkeeper, [[01 - What Oathkeeper Is]]) that check sessions through `whoami` therefore enforce MFA for users who set it up.
- **`selfservice.flows.settings.required_aal`** (default `highest_available`): the same rule for the settings flow, so a password-only session cannot remove the second factor.
- **`selfservice.flows.settings.privileged_session_max_age`** (default `1h`): settings changes need a recent authentication. Older sessions get `403 session_refresh_required` and a redirect to a login flow with `refresh=true`.

An application can ask for step-up itself by sending the browser to `/self-service/login/browser?aal=aal2` (add the second factor to the current session) or `?refresh=true` (re-authenticate now), and then checking `authenticator_assurance_level` and `authenticated_at` on the session.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as app.example.com
    participant K as Kratos
    B->>K: password login
    K-->>B: session (aal1, AMR: password)
    B->>A: GET /billing (cookie)
    A->>K: GET /sessions/whoami
    K-->>A: 403 session_aal2_required, redirect_browser_to /self-service/login/browser?aal=aal2
    A-->>B: 303 to Kratos login flow with aal=aal2
    B->>K: POST login flow (method=totp, totp_code)
    K-->>B: same session, now aal2 (AMR: password, totp)
    B->>A: GET /billing
    A->>K: GET /sessions/whoami
    K-->>A: 200 aal2
```

## Seeing it: MFA, step-up and passkeys against real Kratos

The demo is one Go program (Go 1.27.4, standard library only) that plays several browsers against Kratos v26.2.0. It computes TOTP codes itself (RFC 6238 in 20 lines, `totp.go`) and contains a software passkey authenticator (`softauthn.go`) that builds WebAuthn responses by hand: the same bytes a browser and a platform authenticator would send.

`kratos.yml` (SQLite database, Kratos on `localhost:21020` because WebAuthn needs a domain name as RP ID, short privileged-session window to show refresh):

```yaml
serve:
  public:
    base_url: http://localhost:21020/
    host: 127.0.0.1
    port: 21020
  admin:
    host: 127.0.0.1
    port: 21021
identity:
  default_schema_id: person
  schemas:
    - id: person
      url: file://./identity.schema.json
session:
  whoami:
    required_aal: highest_available
selfservice:
  default_browser_return_url: http://localhost:21029/
  methods:
    password:
      enabled: true
    totp:
      enabled: true
      config:
        issuer: Example Auth
    lookup_secret:
      enabled: true
    passkey:
      enabled: true
      config:
        rp:
          display_name: Example Auth
          id: localhost
          origins: [http://localhost:21020]
  flows:
    login: { ui_url: http://localhost:21029/login }
    registration:
      ui_url: http://localhost:21029/registration
      after:
        password: { hooks: [{ hook: session }] }
        passkey: { hooks: [{ hook: session }] }
    settings:
      ui_url: http://localhost:21029/settings
      required_aal: highest_available
      privileged_session_max_age: 10s
ciphers:
  algorithm: xchacha20-poly1305
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log: { level: info, format: json }
```

The identity schema marks `email` as the password identifier, the TOTP account name (`"totp": {"account_name": true}`) and the passkey display name (`"passkey": {"display_name": true}`).

The software authenticator, `softauthn.go`. Registration returns a credential with a `none` attestation; login signs `authenticatorData || SHA-256(clientDataJSON)` with the private key. The `origin` argument is what a browser would write into `clientDataJSON`: the origin of the page that called WebAuthn.

```go
// Flags from WebAuthn Level 3 §6.1: UP=0x01, UV=0x04, BE=0x08, BS=0x10, AT=0x40.
const flagsUPUV = 0x01 | 0x04 | 0x08 | 0x10

func clientData(typ, challenge, origin string) []byte {
	j, _ := json.Marshal(map[string]any{"type": typ, "challenge": challenge, "origin": origin, "crossOrigin": false})
	return j
}

// Create answers navigator.credentials.create() options with a "none" attestation.
func (a *SoftAuthenticator) Create(options M, origin string) M {
	pk := options["publicKey"].(M)
	a.rpID = pk["rp"].(M)["id"].(string)
	a.userHandle, _ = b64.DecodeString(pk["user"].(M)["id"].(string))
	a.key, _ = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	a.credID = make([]byte, 32)
	rand.Read(a.credID)

	rpHash := sha256.Sum256([]byte(a.rpID))
	authData := append(rpHash[:], flagsUPUV|0x40, 0, 0, 0, 0)
	authData = append(authData, make([]byte, 16)...) // AAGUID: all zero
	authData = binary.BigEndian.AppendUint16(authData, uint16(len(a.credID)))
	authData = append(append(authData, a.credID...), coseKey(&a.key.PublicKey)...)

	att := []byte{0xa3}
	att = append(append(att, cborText("fmt")...), cborText("none")...)
	att = append(append(att, cborText("attStmt")...), 0xa0)
	att = append(append(att, cborText("authData")...), cborBytes(authData)...)

	return M{"id": b64.EncodeToString(a.credID), "rawId": b64.EncodeToString(a.credID), "type": "public-key",
		"authenticatorAttachment": "platform", "clientExtensionResults": M{},
		"response": M{
			"clientDataJSON":    b64.EncodeToString(clientData("webauthn.create", pk["challenge"].(string), origin)),
			"attestationObject": b64.EncodeToString(att),
			"transports":        []string{"internal"},
		}}
}

// Get answers navigator.credentials.get() options. origin is what the browser
// would write into clientDataJSON: the origin of the page that asked.
func (a *SoftAuthenticator) Get(options M, origin string) M {
	pk := options["publicKey"].(M)
	a.counter++
	rpHash := sha256.Sum256([]byte(a.rpID))
	authData := binary.BigEndian.AppendUint32(append(rpHash[:], flagsUPUV), a.counter)
	cd := clientData("webauthn.get", pk["challenge"].(string), origin)
	cdHash := sha256.Sum256(cd)
	digest := sha256.Sum256(append(append([]byte{}, authData...), cdHash[:]...))
	sig, _ := ecdsa.SignASN1(rand.Reader, a.key, digest[:])
	return M{"id": b64.EncodeToString(a.credID), "rawId": b64.EncodeToString(a.credID), "type": "public-key",
		"authenticatorAttachment": "platform", "clientExtensionResults": M{},
		"response": M{
			"clientDataJSON":    b64.EncodeToString(cd),
			"authenticatorData": b64.EncodeToString(authData),
			"signature":         b64.EncodeToString(sig),
			"userHandle":        b64.EncodeToString(a.userHandle),
		}}
}
```

`coseKey`, `cborText` and `cborBytes` (in the same file) encode the public key as a COSE EC2 map and the few CBOR items the attestation object needs.

> [!warning] Toy code
> The software authenticator keeps its private key in memory and signs whatever it is asked to. It exists to show the protocol. Real authenticators keep keys in hardware or an OS keychain and refuse to sign for an RP ID that does not match the page.

`main.go` runs twelve scenarios. The interesting calls, condensed from `main.go` (helper and variable names shortened, error handling left out):

```go
// step-up: a login flow with aal=aal2 on the existing session, answered with TOTP
_, lf := laptop.Call("GET", "/self-service/login/browser?aal=aal2", nil)
laptop.Call("POST", "/self-service/login?flow="+lf["id"].(string),
	M{"method": "totp", "totp_code": TOTP(secret, time.Now()), "csrf_token": csrf(lf)})

// passkey registration: profile first, then the credential
_, f = ravi.Call("POST", "/self-service/registration?flow="+id, M{"method": "profile", "traits": traits, "csrf_token": csrf(f)})
json.Unmarshal([]byte(nodeValue(f, "passkey_create_data").(string)), &create)
cred, _ := json.Marshal(key.Create(create["credentialOptions"].(M), "http://localhost:21020"))
ravi.Call("POST", "/self-service/registration?flow="+id, M{"method": "passkey", "traits": traits, "passkey_register": string(cred), "csrf_token": csrf(f)})

// passkey login: read the challenge from the flow, sign it with the given origin
json.Unmarshal([]byte(nodeValue(lf, "passkey_challenge").(string)), &ch)
assertion, _ := json.Marshal(key.Get(ch, origin))
b.Call("POST", "/self-service/login?flow="+lf["id"].(string), M{"method": "passkey", "passkey_login": string(assertion), "csrf_token": csrf(lf)})
```

`run.sh` migrates a fresh SQLite database, starts `kratos serve --dev -c kratos.yml` and runs the program. Output (Kratos built from the v26.2.0 tag with `-tags sqlite`, Go 1.27.4, captured 2026-11-29):

```text
== 1. Asha registers with a password
   whoami: 200 aal1 [password/aal1]
== 2. Asha enrols TOTP in settings
   totp_secret_key: 32 base32 characters (160 bits); a totp_qr image node is also present: true
   submit totp_code -> 200 success [1050001 Your changes have been saved!]
   whoami with the same session, right after enrolment: 200 aal2 [password/aal1 totp/aal2]
== 3. Asha signs in on her laptop: password first, then TOTP (step-up to AAL2)
   whoami after password: 403 session_aal2_required, redirect_browser_to /self-service/login/browser?aal=aal2
   login flow with aal=aal2: requested_aal=aal2, offers [totp]
   submit TOTP -> 200 aal2 [password/aal1 totp/aal2]
   whoami: 200 aal2 [password/aal1 totp/aal2]
== 4. Asha generates lookup secrets (backup codes)
   12 codes, e.g. 1uajvi4g
   confirm -> 200 success
== 5. A new device: password only, then a backup code
   whoami after password: 403 session_aal2_required
   step-up with backup code: 200 aal2 [password/aal1 lookup_secret/aal2]
   the same backup code on another device: 400 [4000012 This backup recovery code has already been used.]
== 6. TOTP: replay and guessing
   device 1 submits TOTP 649313: 200 aal2 [password/aal1 totp/aal2]
   device 2 submits TOTP 649313: 200 aal2 [password/aal1 totp/aal2]
   20 wrong codes in one flow (20 rejected with 400), then the right one: 200 aal2 [password/aal1 totp/aal2]
== 7. How Kratos stores the second factors
   lookup_secret config contains code y22ezbpz in plain text: true
   totp config: totp_url = otpauth://totp/Example%20Auth:asha@example.com?algorithm=SHA1&digits=6&issuer=Example%20Auth&period=30&secret=<secret>
== 8. Privileged session: change the password 11 s after the last authentication
   -> 403 session_refresh_required, redirect_browser_to /self-service/login/browser?refresh=true&return_to=http%3A%2F%2Flocalhost%3A21020%2Fself-service%2Fsettings%3Fflow%3D72dbc1bf-332f-4cd6-ace2-8d80a0d34c9e
   refresh login flow: refresh=true requested_aal=aal1
   re-enter password -> 200 aal2 [password/aal1 totp/aal2 lookup_secret/aal2 password/aal1]
   change password again -> 200 success [1050001 Your changes have been saved!]
   a refresh that also demands the second factor (refresh=true&aal=aal2): requested_aal=aal2, offers [totp lookup_secret]
== 9. Ravi registers with a passkey only (software authenticator)
   creation options: rp.id=localhost, authenticatorSelection=map[authenticatorAttachment:platform requireResidentKey:true residentKey:required userVerification:preferred], attestation=<nil>
   register -> 200 aal1 [passkey/aal1]
== 10. Ravi signs in with the passkey on a fresh browser
   origin http://localhost:21020: 200 aal1 [passkey/aal1]
== 11. A phishing page relays Kratos's challenge (the browser writes the page's origin into clientDataJSON)
   origin https://login-example.evil.example: 400 4000008 The provided authentication code is invalid, please try again.
== 12. Mallory replays the valid assertion from step 10 into a new login flow
   -> 400 4000008 The provided authentication code is invalid, please try again.
```

Two consecutive runs produced the same output apart from random values: TOTP codes, backup codes and flow IDs.

### Reading the output

**Enrolment upgrades the session (step 2).** Submitting a valid TOTP code during enrolment proves possession of the authenticator, so Kratos added `totp/aal2` to the current session's AMR. The session went from aal1 to aal2 without a new login.

**`highest_available` enforces MFA for users who have it (steps 3 and 5).** On a new device, the password alone produced a session, but `whoami` refused it with `403 session_aal2_required` and pointed at a login flow with `aal=aal2`. That flow offered only `totp` (step 3, before backup codes existed) and later `totp` and `lookup_secret`. After the second factor, the same session was aal2 with both methods in its AMR. Users who never enrolled a second factor are not affected: their available AAL is aal1.

**Backup codes are single-use (step 5).** The first use worked. The same code on another device was rejected with `4000012 This backup recovery code has already been used.`

**TOTP is not single-use (step 6).** Two devices submitted the *same* TOTP code and both reached aal2. NIST requires the opposite: "Verifiers SHALL accept a given OTP only once while it is valid to provide replay resistance" ([SP 800-63B-4, Single-Factor OTP Verifiers](https://pages.nist.gov/800-63-4/sp800-63b.html#single-factor-otp-verifiers)), and RFC 6238 says "The verifier MUST NOT accept the second attempt of the OTP after the successful validation has been issued for the first OTP" ([RFC 6238 §5.2](https://www.rfc-editor.org/rfc/rfc6238#section-5.2)). The TOTP strategy calls `totp.Validate` and stores nothing about used codes (`Login` in `selfservice/strategy/totp/login.go`). A phisher who relays a code can use it in parallel with the victim.

**No limit on TOTP guesses (step 6).** Twenty wrong codes in one flow were each rejected with 400, and the correct code was still accepted afterwards. Nothing in the TOTP strategy counts failures. With three valid codes at any moment (the skew window), an attacker who already has the password needs on the order of 300,000 guesses on average, which is a matter of hours without a rate limit. NIST's throttling section allows at most 100 consecutive failed attempts per account ([SP 800-63B-4, Rate Limiting](https://pages.nist.gov/800-63-4/sp800-63b.html#throttle)).

**Backup codes are stored in plain text (step 7).** The `lookup_secret` credential's `config` column contains the codes as written. NIST says verifiers "SHALL store look-up secrets in a form that is resistant to offline attacks. All look-up secrets SHALL be stored in a hashed form using an approved hashing function" ([SP 800-63B-4, Look-Up Secret Verifiers](https://pages.nist.gov/800-63-4/sp800-63b.html#lookupver)). Kratos needs the plain text because settings can show the codes again (`lookup_secret_reveal`). The TOTP secret is stored in the `totp_url` too, which is unavoidable for TOTP: the verifier must have the key.

**Privileged sessions (step 8).** Eleven seconds after the last authentication, with `privileged_session_max_age: 10s`, a password change got `403 session_refresh_required` and a redirect to `login?refresh=true` with a `return_to` back to the settings flow. Re-entering the password was enough, and the session *stayed aal2*: its AMR now lists `password` twice plus the earlier `totp` and `lookup_secret`. A refresh renews `authenticated_at` but keeps earlier factors. If a sensitive action should require the second factor again, start the refresh with `aal=aal2` as well: that flow offered `totp` and `lookup_secret`.

**Passkey registration (step 9).** Kratos asked for a discoverable credential (`residentKey: required`) on a platform authenticator, with `userVerification: preferred` and no attestation preference. The software authenticator's response was accepted and the new identity's session was aal1 with method `passkey`: no password exists for Ravi at all.

**Passkey login and phishing (steps 10 and 11).** From the configured origin, the signed assertion logged Ravi in. Step 11 changed exactly one thing: the `origin` inside `clientDataJSON`, which is what a browser would write if Ravi used the passkey on Mallory's page `https://login-example.evil.example` after she relayed Kratos's challenge to it. Kratos rejected it. The check is WebAuthn's: "Verify that the value of C.origin is an origin expected by the Relying Party" ([WebAuthn Level 3 §7.2](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion)), implemented by `CollectedClientData.Verify` in `github.com/go-webauthn/webauthn` v0.11.2, which Kratos v26.2.0 uses. In a real browser the attack fails even earlier: the browser will not use a credential for RP ID `localhost` (or `example.com`) on a page whose host is not that domain or a subdomain of it. Kratos's error message is generic, and its info log only says "The provided authentication code is invalid", so origin problems are hard to tell apart from other failures when debugging.

**Replay (step 12).** The valid assertion from step 10, submitted to a new login flow, was rejected: each flow has its own challenge, and the signature covers it.

## Where Kratos's MFA stops

> [!danger] Put a rate limit in front of the login endpoint
> Open-source Kratos v26.2.0 accepts unlimited TOTP attempts per flow and unlimited flows per account, and accepts a valid TOTP code more than once. Rate-limit `POST /self-service/login` by IP and by identity (or session) at your proxy, alert on bursts of `totp` failures, and prefer passkeys or security keys for anyone who matters. The same edge limit protects passwords and recovery codes ([[06 - Recovery and Verification]]).

> [!warning] Trap: backup codes in the database are live credentials
> Because lookup secrets are stored in plain text, a database backup or a read-only SQL injection gives an attacker usable second factors for every user who generated them. Encrypt backups, restrict database access, and treat a database leak as a reason to regenerate everyone's backup codes.

> [!question] Verify against current documentation
> These behaviours were measured on v26.2.0 (released 2026-03-20). Later Ory Enterprise License (OEL) builds and Ory Network may differ. Check the TOTP and lookup strategies in the version you run.

## Other second-factor options

- **Security keys as a second factor:** enable `selfservice.methods.webauthn` with `rp.id` and `rp.origins` and leave `passwordless` unset. Users register keys in settings and use them at `aal=aal2`. This is the phishing-resistant second factor NIST says AAL2 must offer.
- **Email or SMS codes as a second factor:** `selfservice.methods.code.mfa_enabled: true` makes the `code` method available at `aal=aal2`. NIST says "Email SHALL NOT be used for out-of-band authentication" ([SP 800-63B-4, Out-of-Band Authenticators](https://pages.nist.gov/800-63-4/sp800-63b.html#ooba)) and restricts SMS. Use it as a convenience for low-risk apps, not as your strongest option.
- **Passwordless with a second factor:** a passkey login (aal1) followed by TOTP or a security key gives aal2 under Kratos's rule.

## How it looks in Ory

| Item | v26.2.0 |
|---|---|
| Enable methods | `selfservice.methods.{totp,lookup_secret,webauthn,passkey}.enabled` |
| TOTP issuer label | `selfservice.methods.totp.config.issuer` |
| WebAuthn / passkey RP | `selfservice.methods.{webauthn,passkey}.config.rp.{id,origins,display_name}` |
| Schema hooks | `"ory.sh/kratos": {"credentials": {"totp": {"account_name": true}, "passkey": {"display_name": true}, "webauthn": {"identifier": true}}}` |
| Enforce on `whoami` | `session.whoami.required_aal: highest_available` (default) or `aal1` |
| Enforce on settings | `selfservice.flows.settings.required_aal` (default `highest_available`) |
| Privileged window | `selfservice.flows.settings.privileged_session_max_age` (default `1h`) |
| Step-up URL | `/self-service/login/browser?aal=aal2`, add `refresh=true` to force re-authentication; `return_to` to come back |
| Errors | `403 session_aal2_required`, `403 session_refresh_required`, both with `redirect_browser_to` |
| Session fields | `authenticator_assurance_level`, `authentication_methods[]` (method, aal, completed_at), `authenticated_at` |
| Settings node names | `totp_code`, `totp_unlink`, `lookup_secret_regenerate`, `lookup_secret_confirm`, `lookup_secret_reveal`, `lookup_secret_disable`, `passkey_settings_register`, `passkey_remove` |

For server-side checks in Go, read the session with the Ory Go SDK's `FrontendAPI.ToSession` (which calls `whoami`) and check `AuthenticatorAssuranceLevel` and `AuthenticatedAt` yourself for sensitive operations, instead of relying only on the global `required_aal`.

## In the homelab

For the homelab's handful of users, the strongest practical choice is passkeys for everyone plus TOTP or printed backup codes as the fallback, with `required_aal: highest_available`. The admin tools (Grafana admin, Airflow, Flux-adjacent UIs) are the ones where a security key as `webauthn` second factor is worth it. Two homelab-specific points: the RP ID must be the registrable domain you will keep (`sanskararora.in`, or `lab.sanskararora.in` if Kratos lives only on the LAN names), because changing it later invalidates every registered passkey; and `rp.origins` must list exactly the origin of the login UI. Which RP ID to use is a capstone decision ([[03 - Capstone Identity Schema and Data Model]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Users with TOTP can still use apps after a password-only login | `session.whoami.required_aal: aal1`, or the app does not call `whoami` and trusts a cached session |
| Every passkey registration fails with an origin or RP ID error | `rp.origins` does not contain the exact UI origin (scheme, host and port), or `rp.id` is not a suffix of the UI host |
| Passkeys stopped working after a domain move | Credentials are bound to the old `rp.id`; users must register new ones |
| TOTP codes "randomly" fail | Device clock drift beyond one 30-second step |
| `session_refresh_required` loops | The UI does not follow `redirect_browser_to` with its `return_to`, or the refresh login fails silently |
| User lost the phone and has no backup codes | Recovery gives an AAL1 session, and settings with `highest_available` then demands the lost factor; an administrator must remove the TOTP credential ([[10 - Admin APIs and Identity Management]]) |
| Brute-force attempts on TOTP are invisible | No rate limit or alerting at the edge; Kratos logs each failure at info level only |

## Debugging

- **Read the AMR.** `authentication_methods` tells you exactly which methods made the session what it is. A surprising aal2 usually has an old `totp` entry from earlier in the same session.
- **Compare available and session AAL.** `GET /admin/identities/{id}` shows the credentials; any `totp`, `lookup_secret` or second-factor `webauthn` credential makes aal2 available.
- **For WebAuthn errors, decode `clientDataJSON`.** It is base64url JSON. Check `origin`, `type` and `challenge` against the flow. Kratos's error text is the same for most failures.
- **Test step-up URLs directly.** `GET /self-service/login/browser?aal=aal2` with a session cookie should return a flow listing second-factor nodes. If it redirects instead, the session is already aal2.

## When to use which factor

| Situation | Choose | Why |
|---|---|---|
| Consumer app, modern browsers | Passkeys as first factor, password optional | Phishing-resistant, nothing to remember |
| Existing password users | TOTP or security keys as second factor, `highest_available` | Opt-in MFA that is enforced once enrolled |
| Admins and operators | Security keys (`webauthn`) or passkeys, required | Phishing resistance where compromise is most expensive |
| Fallback when a device is lost | Lookup secrets, plus admin recovery | Single-use, offline; store them like passwords |
| Low-risk app, users without authenticator apps | Email code as second factor | Better than nothing, not NIST out-of-band |
| Sensitive action inside a session | `refresh=true&aal=aal2` step-up and check `authenticated_at` | Proves the user is present now, with both factors |

## Key takeaways

- Kratos records an AAL per authentication method and computes the session AAL from the mix: aal2 needs a first-factor method plus a second-factor method in the AMR.
- `highest_available` on `whoami` and settings enforces MFA for exactly the users who set it up, with `403 session_aal2_required` and a step-up URL.
- Step-up is a login flow on the existing session with `aal=aal2`; re-authentication is `refresh=true`. A refresh keeps earlier factors unless you also ask for `aal=aal2`.
- Passkeys are aal1 in Kratos's labels, even though NIST would count a user-verifying passkey as multi-factor.
- WebAuthn's phishing resistance comes from the origin in the signed client data: the demo's relayed assertion with a phishing origin was rejected, and a replayed assertion failed on the per-flow challenge.
- v26.2.0 accepts a TOTP code twice, does not limit TOTP guesses, and stores backup codes in plain text. Rate-limit at the edge, prefer WebAuthn for important accounts, and protect the database.

## Common misconceptions

- **"MFA is on, so phishing is solved."** TOTP and backup codes can be relayed by a phishing page. Only WebAuthn and passkeys bind the proof to the origin.
- **"`aal2` means the user just typed a second factor."** It means the session's AMR contains one. Check `completed_at` or force `refresh=true&aal=aal2` for sensitive actions.
- **"Passkeys are a second factor in Kratos."** The `passkey` method is a first factor (aal1). The `webauthn` method is the second-factor variant.
- **"A one-time password can only be used once."** Not in Kratos v26.2.0, as step 6 shows.
- **"Recovery codes are hashed like passwords."** Kratos stores lookup secrets in plain text.

## Self-check questions

1. Why did Asha's existing session become aal2 right after she enrolled TOTP, without a new login?
2. A user with TOTP enrolled logs in with a password on a new device. What does `whoami` return, and what should the UI do next?
3. In step 8, the refresh with only a password produced an aal2 session. Explain why, and how to force the second factor again.
4. What exactly differed between steps 10 and 11, and why does that difference defeat a phishing page that relays the challenge?
5. Name three ways Kratos v26.2.0 falls short of NIST SP 800-63B-4 for TOTP and backup codes, and a mitigation for each.
6. Why is changing `rp.id` after launch expensive?

> [!success]- Answers
> 1. Submitting a valid code during enrolment counts as completing the `totp` method, so Kratos appended `totp/aal2` to the session's AMR. With `password/aal1` already there, the session AAL became aal2.
> 2. `403 session_aal2_required` with `redirect_browser_to` set to `/self-service/login/browser?aal=aal2`. The UI should send the browser there; Kratos shows the second-factor options and, after success, the same session is aal2.
> 3. The refresh added another `password/aal1` entry, but the AMR still contained the earlier `totp/aal2` and `lookup_secret/aal2`, so the computed AAL stayed aal2. Start the refresh with `refresh=true&aal=aal2` to demand a second factor now.
> 4. Only the `origin` field inside `clientDataJSON`. The signature covers the client data, and Kratos accepts only origins listed in `rp.origins`, so an assertion created on Mallory's page carries her origin and fails verification. A real browser would also refuse to use the credential for that RP ID on her page.
> 5. A TOTP code is accepted more than once (mitigation: prefer WebAuthn; detect duplicate use in logs; add replay protection in a proxy or patch); unlimited TOTP guesses (rate-limit login at the edge per IP and per identity); backup codes stored in plain text (protect and encrypt the database and backups; regenerate codes after any leak).
> 6. Every registered WebAuthn credential is scoped to the RP ID it was created for. A new RP ID means every user must register new passkeys or keys, and users who relied only on passkeys need recovery first.

## Exercises

1. Add `selfservice.methods.webauthn` with the same RP and register a second software authenticator as a security key in settings (`webauthn_register` node). Show that it reaches aal2 at `aal=aal2`.
2. Put a small Go reverse proxy in front of Kratos that rejects a second successful `totp_code` value per identity within 90 seconds. Rerun step 6.
3. Change `session.whoami.required_aal` to `aal1` and rerun step 3. Explain what an app that relies only on `whoami` loses.
4. Make the software authenticator clear the UV flag and set `userVerification: required` in a fork of the passkey config. Record what Kratos returns (hint: check whether the v26.2.0 config exposes this; if not, explain why).
5. Write a Python script that decodes a real browser's `attestationObject` from your own passkey registration in [[Lab 07 - Kratos End to End]] and compare it with the software authenticator's.

## What changed in your mental model?

Before: MFA is a checkbox, and "AAL2" is a property of the user. After: in Kratos, assurance is a property of a *session*, computed from the list of methods completed in it, enforced by `whoami` and settings against what the identity has available, and raised on demand with step-up flows. Factors differ in what they defend: TOTP and backup codes add a second secret, while WebAuthn and passkeys bind the proof to the origin and defeat phishing. And the implementation details you can measure, such as replay, guessing and storage, matter as much as the factor's name.

## Can you explain this to a teammate?

A teammate says "we turned on TOTP in Kratos, so we meet AAL2 and phishing is covered". Using steps 6, 7 and 11 of the output, explain in two minutes what TOTP does and does not protect against in Kratos v26.2.0, and what you would add.

## Red-team this design

> An internal admin portal uses Kratos with password plus optional TOTP. `session.whoami.required_aal` is `aal1` "so users without TOTP are not locked out". The portal checks only that a session exists. `privileged_session_max_age` is 24h. There is no rate limiting. Backup codes are enabled and the nightly database dump is copied to a shared drive. Passkeys are enabled with `rp.id: admin.example.com`, and the team plans to move the portal to `portal.example.com` next quarter.

What can go wrong?

> [!success]- Discussion
> - **`required_aal: aal1` plus "session exists" checks:** a phished password gives full access even for users who enrolled TOTP. Use `highest_available`, and require aal2 explicitly for the admin portal.
> - **24-hour privileged window:** a stolen session cookie can remove the victim's TOTP and change the password for a day. Keep it short (minutes) and use `refresh=true&aal=aal2` for security settings.
> - **No rate limit:** TOTP can be brute-forced after a password leak, and valid codes can be replayed. Limit at the edge.
> - **Database dump on a shared drive:** contains plain-text backup codes and TOTP secrets for every admin. Restrict and encrypt it, and rotate secrets if it was exposed.
> - **`rp.id: admin.example.com` and a planned move:** passkeys will not work on `portal.example.com`. Use `example.com` as RP ID now (if every subdomain is trusted) or plan re-registration.
> - **Optional MFA for admins:** require phishing-resistant factors (security keys or passkeys) for administrators.

## Common interview and system-design question

*"How would you add MFA and step-up authentication to a web app?"* A strong answer separates factors from enforcement. Factors: passkeys or security keys first (phishing-resistant, origin-bound), TOTP as a common fallback, single-use backup codes, and email or SMS codes only for low risk. Enforcement: record which methods completed in a session (AMR) and derive an assurance level; require the highest level the user has set up for normal access; require recent, two-factor re-authentication for sensitive actions (step-up with a freshness check); protect settings that change factors with the same rule; rate-limit and alert on second-factor failures; reject reused OTPs; store backup codes hashed; and plan recovery for lost devices without letting recovery become the weak path.

## What to build next

Wire TOTP and passkeys into the reference UI in [[Lab 07 - Kratos End to End]] and register a real passkey from Chrome. Then read [[09 - Hooks, Webhooks and Customization]], where you will add the "a new second factor was added to your account" notification that Kratos does not send by itself.

**Next:** [[09 - Hooks, Webhooks and Customization]]
