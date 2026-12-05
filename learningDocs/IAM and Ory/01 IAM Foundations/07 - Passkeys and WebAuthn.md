#iam-ory #foundations

# Passkeys and WebAuthn

> [!abstract] What you will learn
> - What a passkey is, in terms of the standards underneath it: WebAuthn (the browser API) and FIDO2/CTAP (the authenticator protocol).
> - The two ceremonies, registration and authentication, message by message.
> - Exactly what the server checks, and why that makes passkeys phishing-resistant, demonstrated with a runnable simulation.
> - The relying party ID rules that decide which sites can use a credential.
> - Synced versus device-bound passkeys, discoverable credentials, attestation, autofill sign-in, and phones as authenticators.
> - How Ory Kratos configures passkeys, and how it classifies them.

## The problem

Every method in the previous three chapters has the same weakness: at some point the user hands a secret (a password, a code, an approval) to a website, and a fake website can collect it and use it. Shared secrets also have to be stored by the server, so a database breach leaks them.

Public-key cryptography removes both problems. The user's device holds a private key that never leaves it; the server stores only the matching public key, which is useless to a thief. And the *browser*, not the user, tells the device which website is asking, so a fake site cannot get a signature that works on the real one. A **passkey** is the name the industry settled on for exactly this: a public-key credential for logging in to websites and apps.

## The pieces and their names

| Term | What it is | Defined by |
|---|---|---|
| **WebAuthn** (Web Authentication) | The JavaScript API browsers expose: `navigator.credentials.create()` and `navigator.credentials.get()` with a `publicKey` option | W3C. Level 3 became a W3C Recommendation on 25 August 2026 ([WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/)). |
| **CTAP** (Client to Authenticator Protocol) | How the browser or operating system talks to an authenticator over USB, NFC, Bluetooth, or internally | FIDO Alliance |
| **FIDO2** | The umbrella name for WebAuthn plus CTAP | FIDO Alliance and W3C |
| **Authenticator** | The thing holding private keys: a phone's or laptop's secure hardware (a *platform authenticator*), a USB or NFC security key (a *roaming authenticator*), or a password manager | |
| **Relying party (RP)** | The website or app the user logs in to | WebAuthn |
| **Passkey** | A discoverable WebAuthn credential used for sign-in. It may be synced between a user's devices or bound to one device. | FIDO Alliance terminology; WebAuthn calls it a discoverable credential |

## The mental model

```mermaid
flowchart LR
    subgraph Device["Asha's device"]
        AU["Authenticator<br/>private key for example.com<br/>(never leaves)"]
    end
    BR["Browser<br/>knows the real origin from the address bar"]
    RP["auth.example.com<br/>stores only the public key"]
    RP -- "1. challenge (random bytes)" --> BR
    BR -- "2. challenge + real origin + RP ID" --> AU
    AU -- "3. local check: fingerprint, face or PIN" --> AU
    AU -- "4. signature over (RP ID hash, flags, counter, hash of challenge + origin)" --> BR
    BR -- "5. signature + signed data" --> RP
    RP -- "6. verify signature with stored public key, then check challenge, origin, RP ID, flags" --> RP
```

Three properties do the work:

1. **Nothing secret travels.** The server sends a fresh random challenge and receives a signature over it. Even if the signature is captured, it is useless for any other challenge.
2. **The browser supplies the origin.** The website cannot lie to the authenticator about who it is. A page on `auth.examp1e.com` cannot ask for a credential belonging to `example.com`, and even if it relayed a signature from somewhere, the signed data says `auth.examp1e.com`.
3. **Keys are per relying party.** Each site gets its own key pair, so a credential cannot be used to track the user across sites, and a breach of one site's public keys tells an attacker nothing about another.

The biometric or PIN check in step 3 happens locally on the device. It is an *activation factor* that unlocks the key, which is why NIST counts a device that requires it as a multi-factor authenticator ([[04 - Authentication Factors]]).

## Registration (the "create" ceremony)

```mermaid
sequenceDiagram
    participant U as Asha
    participant B as Browser (auth.example.com)
    participant A as Authenticator
    participant S as Server
    B->>S: I want to add a passkey (Asha is logged in, recently authenticated)
    S-->>B: PublicKeyCredentialCreationOptions (challenge, rp, user, algorithms, preferences)
    B->>A: create credential for RP ID example.com, user handle, challenge, origin
    A->>U: Confirm with fingerprint / face / PIN
    U-->>A: OK
    A->>A: Generate a new key pair for this RP ID and user
    A-->>B: credential ID + public key + authenticator data (+ attestation)
    B-->>S: attestationObject + clientDataJSON
    S->>S: Verify challenge, origin, RP ID hash and flags, then store credential ID, public key and flags
```

> [!example] Illustrative: creation options sent by the server (structure from [WebAuthn Level 3, section 5.4](https://www.w3.org/TR/webauthn-3/#dictionary-makecredentialoptions); binary fields shown base64url-encoded)
> ```json
> {
>   "challenge": "Q0hBTExFTkdFLTMyLUJZVEVTLVJBTkRPTQ",
>   "rp": { "id": "example.com", "name": "Example" },
>   "user": { "id": "9f1c2e4a6b1d4c1e9a550d3f7b2c8e11", "name": "asha@example.com", "displayName": "Asha Rao" },
>   "pubKeyCredParams": [ { "type": "public-key", "alg": -7 }, { "type": "public-key", "alg": -8 }, { "type": "public-key", "alg": -257 } ],
>   "authenticatorSelection": { "residentKey": "required", "userVerification": "required" },
>   "excludeCredentials": [],
>   "attestation": "none",
>   "timeout": 300000
> }
> ```

Field by field:

- `challenge`: random bytes from the server, single-use, checked when the response comes back.
- `rp.id`: the relying party ID; see the rules below.
- `user.id`: the **user handle**, an opaque identifier for the account. Use the identity's stable internal ID (or a random value mapped to it), never an email address: it is stored on the authenticator and returned during sign-in.
- `pubKeyCredParams`: the signature algorithms the server accepts, as COSE algorithm numbers: `-7` is ES256 (ECDSA with P-256 and SHA-256), `-8` is EdDSA, `-257` is RS256 ([[08 - Cryptography Primer for IAM]] explains these).
- `residentKey: "required"`: create a **discoverable credential**, one the authenticator can find without the server naming it first. That is what enables username-less sign-in, and it is what makes a credential a passkey.
- `userVerification: "required"`: the authenticator must check a biometric or PIN, not just a touch.
- `excludeCredentials`: credential IDs the user already has, so the same authenticator is not registered twice.
- `attestation: "none"`: do not ask for proof of the authenticator's make and model (see below).

## Authentication (the "get" ceremony)

The browser calls `navigator.credentials.get({ publicKey: { challenge, rpId, userVerification: "required", allowCredentials: [] } })`. An empty `allowCredentials` lets the user pick any discoverable credential for this RP ID. The authenticator returns:

- **`clientDataJSON`**: produced by the browser, containing `type` (`webauthn.get`), the `challenge`, the `origin`, and whether the call was cross-origin.
- **`authenticatorData`**: produced by the authenticator: the SHA-256 hash of the RP ID (32 bytes), a flags byte, and a 4-byte signature counter.
- **`signature`**: over the concatenation of `authenticatorData` and the SHA-256 hash of `clientDataJSON` ([WebAuthn Level 3, section 7.2](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion)).
- **`userHandle`**: the `user.id` set at registration, so the server knows whose credential this is.

The flags byte ([WebAuthn Level 3, section 6.1](https://www.w3.org/TR/webauthn-3/#sctn-authenticator-data)):

| Bit | Flag | Meaning |
|---|---|---|
| 0 | UP, user present | Someone touched or interacted with the authenticator |
| 2 | UV, user verified | The authenticator checked a biometric or PIN |
| 3 | BE, backup eligible | The credential *can* be synced to other devices |
| 4 | BS, backup state | The credential *is* currently backed up or synced |
| 6 | AT | Attested credential data (a new public key) follows; set during registration |
| 7 | ED | Extension data follows |

### What the server verifies

Condensed from [WebAuthn Level 3, section 7.2](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion), in order:

1. The credential ID belongs to a known credential, and the user handle matches its owner.
2. `clientDataJSON.type` is `webauthn.get`.
3. `clientDataJSON.challenge` equals the challenge this server issued for this ceremony, and that challenge has not been used before.
4. `clientDataJSON.origin` is one of the origins this relying party expects.
5. The RP ID hash in `authenticatorData` equals SHA-256 of the expected RP ID.
6. The UP flag is set; if the server requires user verification, the UV flag is set.
7. The backup flags are consistent with what was stored at registration.
8. The signature over `authenticatorData || SHA-256(clientDataJSON)` verifies with the stored public key.
9. The signature counter: if either the stored or the new value is non-zero, the new one should be greater. A counter that does not increase may mean a cloned authenticator; the specification leaves the response to the relying party's risk policy. Synced passkeys typically report 0.

## Hands-on: why phishing fails, in a simulation

This Go program plays authenticator, browser and server in one process, using real P-256 ECDSA signatures and the real data layout, so you can see each check reject an attack. It is a simulation: real authenticators keep keys in hardware and real browsers use the Public Suffix List for the RP ID check. [[08 - MFA, Passkeys and Step-Up in Kratos]] runs the same ceremony against a real Kratos, with a software authenticator.

```go
// A simulation of a WebAuthn assertion (login) ceremony: authenticator, browser and
// relying-party verifier in one process. Not a real authenticator.
package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const (
	flagUP = 1 << 0 // user present
	flagUV = 1 << 2 // user verified (biometric or PIN on the device)
	flagBE = 1 << 3 // backup eligible (a synced passkey)
	flagBS = 1 << 4 // backup state (currently backed up)
)

var b64 = base64.RawURLEncoding

type clientData struct {
	Type        string `json:"type"`
	Challenge   string `json:"challenge"`
	Origin      string `json:"origin"`
	CrossOrigin bool   `json:"crossOrigin"`
}

type assertion struct {
	ClientDataJSON    []byte
	AuthenticatorData []byte
	Signature         []byte
}

// Authenticator: holds a private key per RP ID; never sees or reveals it to the site.
type authenticator struct {
	keys map[string]*ecdsa.PrivateKey
}

func (a *authenticator) sign(rpID string, clientDataJSON []byte, flags byte) (*assertion, error) {
	k, ok := a.keys[rpID]
	if !ok {
		return nil, fmt.Errorf("authenticator: no credential for RP ID %q", rpID)
	}
	rpIDHash := sha256.Sum256([]byte(rpID))
	authData := append(rpIDHash[:], flags)
	authData = binary.BigEndian.AppendUint32(authData, 0) // signCount: synced passkeys report 0
	cdh := sha256.Sum256(clientDataJSON)
	digest := sha256.Sum256(append(append([]byte{}, authData...), cdh[:]...))
	sig, err := ecdsa.SignASN1(rand.Reader, k, digest[:])
	return &assertion{clientDataJSON, authData, sig}, err
}

// Browser: the origin comes from the address bar, not from the page. It refuses an
// RP ID that is not the origin's host or a parent domain of it (simplified: no Public Suffix List).
func browserGet(a *authenticator, origin, rpID, challenge string) (*assertion, error) {
	host := strings.TrimPrefix(origin, "https://")
	if host != rpID && !strings.HasSuffix(host, "."+rpID) {
		return nil, fmt.Errorf("browser: RP ID %q is not valid for origin %s", rpID, origin)
	}
	cd, _ := json.Marshal(clientData{Type: "webauthn.get", Challenge: challenge, Origin: origin})
	return a.sign(rpID, cd, flagUP|flagUV|flagBE|flagBS)
}

// Relying party verifier, following the order of WebAuthn L3 section 7.2 (abridged).
func verify(pub *ecdsa.PublicKey, rpID string, allowedOrigins []string, expectedChallenge string, as *assertion) error {
	var cd clientData
	if err := json.Unmarshal(as.ClientDataJSON, &cd); err != nil {
		return err
	}
	if cd.Type != "webauthn.get" {
		return errors.New("wrong type")
	}
	if cd.Challenge != expectedChallenge {
		return errors.New("challenge mismatch (replayed or forged)")
	}
	okOrigin := false
	for _, o := range allowedOrigins {
		okOrigin = okOrigin || cd.Origin == o
	}
	if !okOrigin {
		return fmt.Errorf("origin %s not allowed", cd.Origin)
	}
	want := sha256.Sum256([]byte(rpID))
	if !bytes.Equal(as.AuthenticatorData[:32], want[:]) {
		return errors.New("rpIdHash mismatch")
	}
	flags := as.AuthenticatorData[32]
	if flags&flagUP == 0 || flags&flagUV == 0 {
		return errors.New("user presence or verification missing")
	}
	cdh := sha256.Sum256(as.ClientDataJSON)
	digest := sha256.Sum256(append(append([]byte{}, as.AuthenticatorData...), cdh[:]...))
	if !ecdsa.VerifyASN1(pub, digest[:], as.Signature) {
		return errors.New("bad signature")
	}
	return nil
}

func newChallenge() string { b := make([]byte, 32); rand.Read(b); return b64.EncodeToString(b) }

func report(name string, err error) {
	if err != nil {
		fmt.Printf("%-52s REJECTED: %v\n", name, err)
	} else {
		fmt.Printf("%-52s ACCEPTED\n", name)
	}
}

func main() {
	const rpID = "example.com"
	origins := []string{"https://auth.example.com"}
	priv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	auth := &authenticator{keys: map[string]*ecdsa.PrivateKey{rpID: priv}}

	ch := newChallenge()
	as, err := browserGet(auth, "https://auth.example.com", rpID, ch)
	if err == nil {
		fmt.Printf("clientDataJSON: %s\n", as.ClientDataJSON)
		fmt.Printf("authenticatorData (%d bytes): rpIdHash=%x... flags=0x%02x signCount=%d\n\n",
			len(as.AuthenticatorData), as.AuthenticatorData[:6], as.AuthenticatorData[32], binary.BigEndian.Uint32(as.AuthenticatorData[33:]))
		err = verify(&priv.PublicKey, rpID, origins, ch, as)
	}
	report("1. legitimate login at auth.example.com", err)

	_, err = browserGet(auth, "https://auth.examp1e.com", rpID, newChallenge())
	report("2. phishing page asks for RP ID example.com", err)

	_, err = browserGet(auth, "https://auth.examp1e.com", "examp1e.com", newChallenge())
	report("3. phishing page asks for its own RP ID", err)

	ch2 := newChallenge()
	stolen, _ := browserGet(auth, "https://auth.example.com", rpID, ch2)
	report("4. replay of an old assertion against a new challenge", verify(&priv.PublicKey, rpID, origins, newChallenge(), stolen))

	ch3 := newChallenge()
	tampered, _ := browserGet(auth, "https://auth.example.com", rpID, ch3)
	tampered.ClientDataJSON = bytes.Replace(tampered.ClientDataJSON, []byte("auth.example.com"), []byte("auth.examp1e.com"), 1)
	report("5. attacker edits origin in clientDataJSON", verify(&priv.PublicKey, rpID, []string{"https://auth.examp1e.com"}, ch3, tampered))
}
```

> [!example] Captured: Go 1.27.4 (standard library only), 2026-11-28 (the challenge is random and differs on every run)
> ```text
> clientDataJSON: {"type":"webauthn.get","challenge":"Sp88-aRsENIt0sMLcpqSEW0_D7yM3av8DQA5F3FIqT8","origin":"https://auth.example.com","crossOrigin":false}
> authenticatorData (37 bytes): rpIdHash=a379a6f6eeaf... flags=0x1d signCount=0
>
> 1. legitimate login at auth.example.com              ACCEPTED
> 2. phishing page asks for RP ID example.com          REJECTED: browser: RP ID "example.com" is not valid for origin https://auth.examp1e.com
> 3. phishing page asks for its own RP ID              REJECTED: authenticator: no credential for RP ID "examp1e.com"
> 4. replay of an old assertion against a new challenge REJECTED: challenge mismatch (replayed or forged)
> 5. attacker edits origin in clientDataJSON           REJECTED: bad signature
> ```

Reading the results:

1. Flags `0x1d` is UP + UV + BE + BS: a user-verified, synced passkey. All checks pass.
2. The phishing page cannot even ask for Asha's credential: the browser refuses an RP ID that does not match the page's own domain. There is nothing to relay.
3. If the phishing page uses its own RP ID, the authenticator has no key for it. There is still nothing to relay.
4. A captured assertion is bound to the challenge of its own ceremony and fails against any other.
5. Even if the server were misconfigured to accept the phishing origin (scenario 5 passes it in the allowed list on purpose), editing the origin breaks the signature, because `clientDataJSON` is covered by it.

## Relying party ID rules

The RP ID decides which sites can use a credential. By default it is the origin's effective domain. A site may set it to a *registrable domain suffix* of its own domain, meaning the domain itself or a parent of it ([WebAuthn Level 3, RP ID](https://www.w3.org/TR/webauthn-3/#rp-id)). It cannot be a public suffix such as `com` or `co.in`.

| Page origin | RP ID requested | Allowed? | Credential usable from |
|---|---|---|---|
| `https://auth.example.com` | `auth.example.com` | Yes | `auth.example.com` and its subdomains |
| `https://auth.example.com` | `example.com` | Yes | `example.com` and every subdomain, including `app.example.com` |
| `https://auth.example.com` | `app.example.com` | No | |
| `https://auth.example.com` | `example.net` | No (unless related origins are configured, below) | |

> [!danger] Production-critical
> Choose the RP ID once, deliberately. Every passkey is bound to it, and changing it later makes every registered passkey unusable. A broad RP ID (`example.com`) lets passkeys work across subdomains, but also means any subdomain, including a compromised or user-content one, can request assertions for it. A narrow one (`auth.example.com`) is safer if all sign-in happens on the identity host.

**Related origins.** WebAuthn Level 3 adds a way for a relying party to use one RP ID across different registrable domains (for example `example.com` and `example.co.in`) by publishing the allowed origins at `https://<rp-id>/.well-known/webauthn` ([section 5.11](https://www.w3.org/TR/webauthn-3/#sctn-related-origins)). Browser support is newer than the rest of the API; check it before depending on it.

## Synced, device-bound, discoverable

- **Synced passkeys** are copied between a user's devices by the platform (Apple, Google, Microsoft) or a password manager, end-to-end encrypted by the provider. Losing a phone no longer locks the user out. The BE and BS flags tell the server a credential is of this kind. The private key is exportable to the sync fabric, so NIST does not allow synced passkeys at AAL3 ([SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)). The security of the user's sync account (their Apple or Google account) becomes part of the passkey's security.
- **Device-bound credentials** live in one piece of hardware, typically a security key or a managed laptop's secure enclave. They cannot be copied, which is why they reach AAL3, and they can be lost, which is why users must register two.
- **Discoverable credentials** (resident keys) are stored on the authenticator along with the user handle, so sign-in can start without a username. Non-discoverable credentials require the server to send the credential ID first (`allowCredentials`), so the user must type a username. Passkeys are discoverable.

## Attestation

During registration, an authenticator can include an **attestation statement**: a signature from a key embedded by its manufacturer, proving the make and model. Consumer services usually request `"none"`: they do not care which authenticator Asha uses, and attestation can reveal device details. Enterprises sometimes require attestation to allow only approved hardware (for example, only company-issued security keys for admins). Verifying attestation means maintaining trust roots for every allowed model, typically from the FIDO Alliance Metadata Service. Do it only if you have a policy that needs it.

## Usability features worth knowing

- **Autofill sign-in (conditional mediation).** The page calls `navigator.credentials.get()` with `mediation: "conditional"`, and the browser offers passkeys in the username field's autofill menu. Users who have a passkey just pick it; users who do not, type a username as usual. This is the smoothest way to introduce passkeys alongside passwords.
- **Phone as authenticator (hybrid transport).** On a computer with no passkey, the browser shows a QR code; the user scans it with their phone, which uses Bluetooth to prove it is physically nearby and then signs. The proximity check prevents a remote attacker from relaying the QR code.
- **Native apps** use the platform's passkey APIs, tied to the website through platform-specific association files (Apple's associated domains, Android's Digital Asset Links), so the same passkey works in the app and on the website.

## How it looks in Ory

Kratos has two WebAuthn-based methods, configured under `selfservice.methods` (v26.2.0 config schema):

| Method | Purpose | Configuration keys | AAL Kratos assigns |
|---|---|---|---|
| `passkey` | Passwordless sign-in with discoverable credentials | `config.rp.id`, `config.rp.display_name`, `config.rp.origins` | `aal1` |
| `webauthn` | Security keys as a second factor, or (with `passwordless: true`) a first factor | `config.passwordless`, `config.rp.id`, `config.rp.display_name`, `config.rp.origins` (and older `rp.origin`, `rp.icon`) | `aal2` as a second factor, `aal1` when passwordless |

Kratos uses the [go-webauthn](https://github.com/go-webauthn/webauthn) library (v0.11.2 in Kratos v26.2.0's `go.mod`) for the protocol checks.

An illustrative configuration for both methods (keys from the v26.2.0 config schema; `rp.id` and `rp.display_name` are required for `passkey`):

```yaml
selfservice:
  methods:
    passkey:
      enabled: true
      config:
        rp:
          id: example.com
          display_name: Example
          origins:
            - https://auth.example.com
    webauthn:
      enabled: true
      config:
        passwordless: false
        rp:
          id: example.com
          display_name: Example
          origins:
            - https://auth.example.com
```

As [[04 - Authentication Factors]] noted, Kratos records a passkey login as `aal1` and does not count passkeys as multi-factor credentials, even with user verification. If you require `aal2` for a feature, a passkey-only user will be asked for a second factor such as TOTP or a WebAuthn security key.

## Security notes

- Register at least two authenticators per user (for example, a synced passkey plus a security key, or passkeys on two platforms). This is your best recovery story.
- Require `userVerification: "required"` for sign-in, so a stolen unlocked security key alone is not enough.
- Treat challenges like CSRF tokens: random, single-use, bound to the session that requested them, short-lived.
- Never use an email address or other personal data as the user handle.
- Keep allowed origins exact. Do not accept any subdomain unless you need to; WebAuthn's own security considerations discuss the risks of allowing every subdomain of the RP ID.
- Recovery must not quietly undo the phishing resistance: if a passkey can be bypassed by an email link, the email link is the real login.

## Debugging

| Symptom | Likely cause |
|---|---|
| `SecurityError` in the browser console when calling `create()` or `get()` | RP ID is not the page's domain or a parent of it; or the page is not served over HTTPS (`localhost` is the exception) |
| Server rejects with an origin mismatch | `rp.origins` does not list the exact origin, including scheme and port |
| Existing passkeys stopped working after a config change | The RP ID changed |
| "No passkeys available" on a new laptop | The passkey is device-bound or synced to a different ecosystem; offer hybrid (QR) sign-in or a second registered credential |
| A passkey login lands as `aal1` and the app asks for TOTP | Kratos classifies passkey logins as `aal1` |

## When to use passkeys

- **As the primary sign-in for internal and homelab tools**: phishing-resistant, no password database to steal, fast.
- **Alongside passwords for consumer apps**, offered through autofill, with passwords kept as a fallback during adoption.
- **Device-bound security keys for administrators** when the threat model includes sync-account compromise or requires AAL3.
- **Not as the only credential** a user has: always a second authenticator or a recovery path that does not undo phishing resistance.

## Key takeaways

- A passkey is a discoverable WebAuthn credential: a per-site key pair whose private key never leaves the authenticator.
- The browser, not the website, supplies the origin; the authenticator signs data that includes the RP ID hash and the origin; so a phishing site has nothing it can relay.
- The server checks challenge, origin, RP ID hash, flags (UP, UV, backup), and the signature over `authenticatorData || SHA-256(clientDataJSON)`.
- The RP ID is the page's domain or a parent of it, never a public suffix, and changing it orphans every passkey.
- Synced passkeys survive device loss and stop at AAL2; device-bound keys can reach AAL3 and must be registered in pairs.
- Kratos: `passkey` (passwordless, `aal1`) and `webauthn` (second factor `aal2`, or passwordless `aal1`), with `rp.id` and exact `rp.origins`.

## Common misconceptions

- **"Passkeys send my fingerprint to the website."** The biometric stays on the device and only unlocks the key.
- **"A passkey is just a stored password."** There is no shared secret. The server holds only a public key.
- **"Phishing resistance depends on the user noticing the URL."** It depends on the browser reporting the real origin, which the user cannot be tricked into changing.
- **"If I lose my phone, I lose my passkeys."** Synced passkeys survive on other devices of the same ecosystem; device-bound ones do not, which is why you register two.
- **"Attestation makes passkeys more secure for everyone."** It proves the device model. Most services do not need it, and it adds maintenance and privacy cost.

## Self-check questions

1. Which party supplies the `origin` in `clientDataJSON`, and why does that matter?
2. What exactly does the authenticator sign during authentication?
3. A page on `https://app.example.com` requests RP ID `example.com`. Is that allowed? Can a credential created this way be used on `https://auth.example.com`?
4. What do the BE and BS flags tell the server, and why does NIST care?
5. Why should the user handle not be an email address?
6. Why does an empty `allowCredentials` list enable username-less sign-in?
7. In Kratos v26.2.0, what AAL does a passkey login produce, and what does that mean for a feature that requires `highest_available` for a user who also has TOTP?

> [!success]- Answers
> 1. The browser, from the page's real origin. The website cannot make the authenticator sign for a different site, so a phishing page cannot obtain a signature valid at the real one.
> 2. The concatenation of `authenticatorData` (RP ID hash, flags, counter) and the SHA-256 hash of `clientDataJSON` (type, challenge, origin).
> 3. Yes, `example.com` is a parent domain of `app.example.com`. Yes, because the credential is scoped to `example.com` and its subdomains, as long as the server accepts the `auth.example.com` origin.
> 4. BE says the credential can be synced; BS says it currently is. NIST does not allow synced (exportable) keys at AAL3.
> 5. The user handle is stored on the authenticator and returned to the site; it should be an opaque, stable identifier, not personal data that might change or leak.
> 6. With an empty list the authenticator offers any discoverable credential it holds for the RP ID, and the returned user handle tells the server which account it belongs to.
> 7. `aal1`. Because the user also has TOTP, `highest_available` requires `aal2`, so the user will be asked for TOTP after the passkey.

## Exercises

1. Modify the simulation so the authenticator reports a signature counter that increases, and make the verifier store the last value and reject a counter that does not increase. Then simulate a cloned authenticator.
2. Add an `allowCredentials` check: give the authenticator two credentials for two different users and make the verifier check the user handle.
3. Open DevTools in Chrome, find the WebAuthn panel (More tools > WebAuthn), enable a virtual authenticator, and register a passkey on a passkey demo site of your choice. Watch the `create()` and `get()` calls in the console.
4. Decide your homelab RP ID: `lab.sanskararora.in` or the identity host's own name. Write down which subdomains will be able to use the credentials under each choice.

## What changed in your mental model?

Before: passkeys are a nicer password, and phishing resistance comes from users being careful. After: a passkey is a per-site key pair; the browser binds every signature to the real origin and RP ID; the server verifies a fixed list of checks; nothing secret is stored on the server; the RP ID is a long-lived design decision; and sync, attestation and assurance level are trade-offs you choose deliberately.

## Can you explain this to a teammate?

Explain, in two minutes, why a pixel-perfect copy of your login page at `auth.examp1e.com` cannot log in as Asha if she uses a passkey, but can if she uses a password and TOTP. Use the words *origin*, *RP ID*, *challenge* and *signature*.

## Red-team this design

> Passkeys are registered with RP ID `example.com`. User-uploaded content is served from `files.example.com`. The server accepts any origin ending in `.example.com`. The user handle is the user's email address. If a user has no passkey available, an emailed magic link logs them in with full privileges. Attestation is required "for security", but the server only checks that an attestation statement is present.

> [!success]- Discussion
> Script on `files.example.com` (user content) is within the RP ID's scope and within the server's allowed origins, so it can run a `get()` ceremony for logged-in visitors who approve the prompt. Serve user content from a separate registrable domain and allow exact origins only. Emails as user handles leak personal data to authenticators and break on email change. The magic-link fallback with full privileges makes email the real login, undoing phishing resistance. Checking only that attestation exists provides no assurance; either verify it against trust roots for a stated policy or request `none`.

## Common interview and system-design question

*"How would you roll out passkeys to an existing product with password users?"* A strong answer: add passkey registration in settings after login (with recent authentication), offer it after successful password logins, use conditional mediation for sign-in so passkey users just pick theirs, keep passwords as a fallback, choose the RP ID carefully, encourage a second authenticator, measure adoption, decide what recovery may bypass, and eventually allow users to remove their password.

## What to build next

Do exercise 1, then keep the simulation as a reference implementation of the verification checks. In [[08 - MFA, Passkeys and Step-Up in Kratos]] a software authenticator registers and uses a passkey against a real Kratos; match each field of its payloads to what you built here. To see a browser do the same, register a passkey with a DevTools virtual authenticator (exercise 3) and watch the `create()` and `get()` calls.

**Next:** [[08 - Cryptography Primer for IAM]]
