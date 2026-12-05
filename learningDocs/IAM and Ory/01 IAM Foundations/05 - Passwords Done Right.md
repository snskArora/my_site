#iam-ory #foundations

# Passwords done right

> [!abstract] What you will learn
> - The two separate ways passwords get broken: *online* guessing against your login form, and *offline* cracking of a stolen hash database. Each needs different defences.
> - Why passwords are hashed rather than encrypted, why fast hashes like SHA-256 are wrong, and what salts, work factors, memory hardness and peppers each add.
> - Concrete, sourced parameters for Argon2id, scrypt, bcrypt and PBKDF2, and a benchmark from a real machine.
> - NIST SP 800-63B-4's password rules, which overturn several habits (composition rules, forced rotation).
> - How to check passwords against breach corpuses without sending them anywhere.
> - How to build login, reset and change flows that do not leak which accounts exist.
> - What Ory Kratos does by default, and which defaults to change.

## The problem

Passwords fail in two very different places.

**Online**, Mallory sends guesses to your real login form. She cannot try billions per second; your server limits her. Her best strategies are *credential stuffing* (trying username and password pairs leaked from other sites, because people reuse passwords), *password spraying* (trying a few very common passwords against many accounts, to stay under per-account limits), and phishing. Your defences are rate limits, breached-password checks, MFA and not leaking which accounts exist.

**Offline**, Mallory has stolen your password database: through SQL injection, a leaked backup, a misconfigured replica. Now nothing limits her except the cost of computing your hash function. Your defence is choosing a hash function that is deliberately expensive.

Most teams think only about the first. A breach of the second kind turns every weak hashing decision you made years ago into a list of plaintext passwords, which then feed credential stuffing against every other site.

## The mental model

```mermaid
flowchart TB
    subgraph Online["Online attack: against the login form"]
        G["Mallory's guesses"] --> RL["Rate limits<br/>per account, per IP, global"] --> BL["Breached-password and blocklist checks<br/>at registration and change"] --> MFA["Second factor"] --> LF["Login form"]
    end
    subgraph Offline["Offline attack: against a stolen database"]
        DB[("Stolen hashes")] --> H["Slow, salted, memory-hard hash<br/>(Argon2id)"] --> C["Each guess costs real time and memory"]
        P["Pepper in a separate secret store"] -. "if not stolen too, hashes are uncrackable" .-> H
    end
```

Keep this split in mind for the whole chapter. A slow hash does nothing against credential stuffing, because Mallory submits the *correct* password from someone else's breach. Rate limiting does nothing once the database is stolen.

## Storing passwords

### Hash, never encrypt

Encryption is reversible by design: whoever has the key gets every password back, and the key has to be somewhere the login service can read it. A **hash** is a one-way function: you can compute `hash(password)` and compare it with the stored value, but you cannot compute the password from the hash. The server never needs the original password back, only to check a guess, so hashing is the right tool ([OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)). [[08 - Cryptography Primer for IAM]] explains hash functions properly.

### Why a fast hash is the wrong hash

SHA-256 is a good hash function for many purposes. It is a terrible password hash, because it is *fast*. An attacker with a stolen database computes `SHA-256(guess)` for every word in a dictionary, every leaked password and every common pattern, and compares. Speed is exactly what they want.

> [!example] Measured: cost of one hash, AMD Ryzen 7 7445HS (12 threads), Go 1.27.4, `golang.org/x/crypto` v0.59.0, 2026-11-28
> ```text
> SHA-256 (unsalted, WRONG)                  67ns  c4bbcb1fbec99d65bf59d85c8cb62ee2...
> bcrypt cost 10                      43.862387ms  $2a$10$iH.L2ibOXmEDhcSHgvuoSu6o24BIFgVlOyMS4nGxiGcv0GmocuM0u
> bcrypt cost 12                     175.451316ms  $2a$12$axAQroabTuyfE57pmInG1ugU8qs0sswMx9Te/.5uPChZEzG7GZ6kK
> argon2id OWASP min (19MiB,t=2,p=1)  20.616417ms  $argon2id$v=19$m=19456,t=2,p=1$Jzw2JEeymm7zaxVX88Lk9Q$3D49KHJFDL7J7jU0/io2T8inrUxjnnVeSuYKU3PDM84
> argon2id Kratos default (128MB,t=1)  27.621401ms  $argon2id$v=19$m=131072,t=1,p=24$Jzw2JEeymm7zaxVX88Lk9Q$gc4ko0KLBsJnYDvqbdrOEI4edoFqiOazkUZbPjyiDcs
> ```
> Averages over 100,000 runs for SHA-256 and 5 runs for the others. The program's last line, the CPU count and Go version, is left out. One machine, one run; treat as orders of magnitude.

On this laptop, one bcrypt hash at cost 12 costs as much time as about 2.6 million SHA-256 hashes. A login that takes 175 ms is barely noticeable to Asha. For Mallory, testing a billion guesses against one bcrypt-12 hash would take this laptop about 5.5 years of CPU time, against about a minute for SHA-256. Attackers use GPUs rather than laptops, which shifts both numbers, but the *ratio* is what you control.

### The ingredients of a good password hash

**Salt.** A random value, unique per password, stored next to the hash (it is not secret). Without salts, identical passwords produce identical hashes: Mallory can crack every `Password123` in your database with one computation, and can use precomputed tables. With a unique salt per password, every hash must be attacked separately ([OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)). Modern password hashing functions require a salt as an input, so you get this for free if you use them.

**Work factor.** A tunable cost, so that you can make the hash slower as hardware gets faster. It is stored inside the hash string, so old and new hashes can coexist and be upgraded when users log in.

**Memory hardness.** GPUs and custom hardware are very good at running many small computations in parallel. A function that requires a large block of memory per guess (Argon2, scrypt) removes much of that advantage, because memory is expensive to parallelise. bcrypt and PBKDF2 are not memory-hard.

**Pepper (optional).** A secret value shared by all passwords and stored *outside* the database, for example in a secrets manager or a hardware security module. If the database is stolen without the pepper, the hashes cannot be cracked at all. OWASP describes two variants: adding the pepper to the password before hashing, or HMAC-ing the finished hash with the pepper as the key. The catch is rotation: a pepper cannot be changed without each user's password, so a compromised pepper means forcing resets ([OWASP, peppering](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#peppering)). OWASP lists it as defence in depth that provides no security on its own. NIST SP 800-63B-4 is firmer: verifiers SHOULD add such a keyed hashing step, with the key stored separately from the hashes and ideally inside a hardware security module ([SP 800-63B-4, password verifiers](https://pages.nist.gov/800-63-4/sp800-63b.html)).

### Which algorithm, which parameters

The OWASP Password Storage Cheat Sheet ([current version](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)) recommends, in order:

| Algorithm | Minimum parameters (OWASP) | Notes |
|---|---|---|
| **Argon2id** | 19 MiB memory (`m=19456`), 2 iterations (`t=2`), parallelism 1 (`p=1`) | First choice. Winner of the 2015 Password Hashing Competition. Memory-hard. Defined in [RFC 9106](https://www.rfc-editor.org/rfc/rfc9106). |
| **scrypt** | CPU/memory cost `N=2^17`, block size `r=8`, parallelism `p=1` | When Argon2id is unavailable. Memory-hard. |
| **bcrypt** | Work factor 10 or more | For legacy systems. Only the first **72 bytes** of the password are used, so long passphrases are silently truncated. |
| **PBKDF2** | 600,000 iterations or more, with HMAC-SHA-256 | When FIPS-140 compliance is required. Not memory-hard. |

OWASP's general rule for tuning is that computing a hash should take less than one second, and that you should measure on your own servers, because too high a cost turns your login endpoint into a denial-of-service target.

### Anatomy of a stored hash

Modern libraries store everything needed to verify in one string, in the PHC string format:

```text
$argon2id$v=19$m=19456,t=2,p=1$WdKq4NxqbljFZacHtJ6mwA$gvPEbnpjLtD3BOpLR/mFPp1Ohs5oSzqS+IKD8LU/x60
 └──┬───┘ └─┬┘ └─────┬──────┘ └─────────┬──────────┘ └──────────────────┬────────────────────┘
algorithm version  parameters     salt (base64)                 derived key (base64)
```

Because the parameters travel with the hash, you can raise them for new hashes and recognise old ones at login.

## Hands-on: a correct password store in Go

This package hashes with Argon2id at OWASP's minimum, applies Unicode NFC normalization as NIST recommends, compares in constant time, reports when an old hash should be upgraded, and offers a way to make "unknown user" cost the same time as "wrong password".

```go
package pwstore

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"

	"golang.org/x/crypto/argon2"
	"golang.org/x/text/unicode/norm"
)

type Params struct {
	MemoryKiB uint32
	Time      uint32
	Threads   uint8
	SaltLen   int
	KeyLen    uint32
}

// OWASP Password Storage Cheat Sheet minimum for Argon2id.
var Current = Params{MemoryKiB: 19 * 1024, Time: 2, Threads: 1, SaltLen: 16, KeyLen: 32}

var b64 = base64.RawStdEncoding

func Hash(password string, p Params) (string, error) {
	salt := make([]byte, p.SaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(norm.NFC.String(password)), salt, p.Time, p.MemoryKiB, p.Threads, p.KeyLen)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, p.MemoryKiB, p.Time, p.Threads, b64.EncodeToString(salt), b64.EncodeToString(key)), nil
}

func parse(encoded string) (Params, []byte, []byte, error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[1] != "argon2id" {
		return Params{}, nil, nil, errors.New("not an argon2id PHC string")
	}
	var v int
	var p Params
	if _, err := fmt.Sscanf(parts[2], "v=%d", &v); err != nil || v != argon2.Version {
		return Params{}, nil, nil, errors.New("unsupported argon2 version")
	}
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &p.MemoryKiB, &p.Time, &p.Threads); err != nil {
		return Params{}, nil, nil, err
	}
	salt, err := b64.DecodeString(parts[4])
	if err != nil {
		return Params{}, nil, nil, err
	}
	key, err := b64.DecodeString(parts[5])
	if err != nil {
		return Params{}, nil, nil, err
	}
	p.SaltLen, p.KeyLen = len(salt), uint32(len(key))
	return p, salt, key, nil
}

// Verify reports whether password matches encoded, and whether the hash should be
// re-computed with the current parameters (upgrade on successful login).
func Verify(password, encoded string) (ok, needsRehash bool, err error) {
	p, salt, want, err := parse(encoded)
	if err != nil {
		return false, false, err
	}
	got := argon2.IDKey([]byte(norm.NFC.String(password)), salt, p.Time, p.MemoryKiB, p.Threads, p.KeyLen)
	ok = subtle.ConstantTimeCompare(got, want) == 1
	return ok, ok && p != Current, nil
}

// A real hash of a random value, computed once. Used when the account does not exist,
// so "unknown user" takes as long as "wrong password".
var dummy, _ = Hash(base64.RawURLEncoding.EncodeToString(func() []byte { b := make([]byte, 32); rand.Read(b); return b }()), Current)

func VerifyUnknownUser(password string) { Verify(password, dummy) }
```

The tests check a round trip, an upgrade from weaker parameters, normalization (the password is typed with decomposed characters the second time), and timing parity:

```go
package pwstore

import (
	"testing"
	"time"
)

func TestRoundTripAndUpgrade(t *testing.T) {
	h, _ := Hash("correct horse battery staple", Current)
	t.Log("stored:", h)
	if ok, rehash, _ := Verify("correct horse battery staple", h); !ok || rehash {
		t.Fatalf("ok=%v rehash=%v", ok, rehash)
	}
	if ok, _, _ := Verify("correct horse battery stapler", h); ok {
		t.Fatal("wrong password accepted")
	}
	old := Params{MemoryKiB: 8 * 1024, Time: 1, Threads: 1, SaltLen: 16, KeyLen: 32}
	h2, _ := Hash("pässword-with-ümlauts", old)
	ok, rehash, _ := Verify("pässword-with-ümlauts", h2) // decomposed form, same characters
	t.Logf("old-params hash verifies with NFD input: ok=%v needsRehash=%v", ok, rehash)
	if !ok || !rehash {
		t.Fatal("expected ok and rehash")
	}
}

func TestUnknownUserTiming(t *testing.T) {
	h, _ := Hash("x", Current)
	s := time.Now(); Verify("guess", h); known := time.Since(s)
	s = time.Now(); VerifyUnknownUser("guess"); unknown := time.Since(s)
	t.Logf("wrong password for existing user: %v; unknown user: %v", known.Round(time.Millisecond), unknown.Round(time.Millisecond))
}
```

> [!example] Captured: `go test -v`, Go 1.27.4, `golang.org/x/crypto` v0.59.0, `golang.org/x/text` v0.44.0, 2026-11-28 (the `=== RUN` lines are left out; the salt, the hash and the timings differ on every run)
> ```text
>     pwstore_test.go:10: stored: $argon2id$v=19$m=19456,t=2,p=1$WdKq4NxqbljFZacHtJ6mwA$gvPEbnpjLtD3BOpLR/mFPp1Ohs5oSzqS+IKD8LU/x60
>     pwstore_test.go:20: old-params hash verifies with NFD input: ok=true needsRehash=true
> --- PASS: TestRoundTripAndUpgrade (0.06s)
>     pwstore_test.go:30: wrong password for existing user: 16ms; unknown user: 15ms
> --- PASS: TestUnknownUserTiming (0.05s)
> PASS
> ok  	pwstore	0.144s
> ```

In a login handler, the flow is: look up the identity by normalized identifier; if it does not exist, call `VerifyUnknownUser` and return the same generic error you would return for a wrong password; if it exists, `Verify`; on success with `needsRehash`, store a new hash computed with `Current`. That last step is how you migrate every active user to stronger parameters without forcing resets.

> [!info] Standard versus implementation
> You will rarely write this code in production, because your identity system (Kratos, in this book) does it for you. You write it once here so that you can review what the identity system does and recognise when a configuration weakens it.

## Rules for passwords themselves: NIST SP 800-63B-4

NIST's 2025 revision ([SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)) sets these requirements for password verifiers. Several contradict the policies many companies still enforce:

| Rule | Requirement |
|---|---|
| Minimum length, password as the only factor | **15 characters** (SHALL) |
| Minimum length, password used only as part of MFA | 8 characters (SHALL) |
| Maximum length | Should allow at least 64 characters |
| Allowed characters | Should accept all printing ASCII and space, and should accept Unicode; each code point counts as one character |
| Composition rules ("one uppercase, one digit, one symbol") | **SHALL NOT** be imposed |
| Periodic forced changes | **SHALL NOT** be required; force a change only on evidence of compromise |
| Blocklist | **SHALL** compare new passwords against known-breached, dictionary and context-specific words (service name, username), the whole password, and tell the user why it was rejected |
| Hints and security questions | SHALL NOT be stored or prompted for |
| Truncation | SHALL verify the entire password |
| Normalization | Should apply Unicode NFC before hashing |
| Guidance | SHALL help users choose strong passwords, especially after a blocklist rejection |
| Password managers and paste | SHALL allow password managers and autofill; SHOULD permit paste |
| Failed attempts | No more than 100 consecutive failures per authenticator, then disable it until rebound |

The reasoning, in short: composition rules produce predictable patterns (`Password1!`) without adding much real strength; forced rotation produces `Summer2026!` followed by `Autumn2026!`; length and a breached-password check do more for less user pain.

## Checking against breached passwords without leaking them

The standard approach is the *k-anonymity* range API of Have I Been Pwned's Pwned Passwords service ([API documentation](https://haveibeenpwned.com/API/v3#PwnedPasswords)). You hash the password with SHA-1, send only the first five hex characters, and the service returns every hash suffix in that range with a breach count. You compare locally. The service never sees the password or its full hash.

> [!example] Captured: 2026-11-28
> ```text
> $ python3 -c "import hashlib;print(hashlib.sha1(b'password').hexdigest().upper())"
> 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
> $ curl -s https://api.pwnedpasswords.com/range/5BAA6 | grep 1E4C9B93F3F0682250B6CF8331B7EE68FD8
> 1E4C9B93F3F0682250B6CF8331B7EE68FD8:52373976
> $ curl -s https://api.pwnedpasswords.com/range/5BAA6 | wc -l
> 1977
> ```
> The request revealed only `5BAA6`, shared by 1,977 different hashes in the response. The password `password` has appeared in breaches 52,373,976 times.

> [!warning] Trap
> SHA-1 is acceptable *here* only because the hash is a lookup key into a public breach list, not password storage. Never store passwords with SHA-1.

## Online defences

### Rate limiting and lockout

Rate-limit on several keys at once, because each catches a different attack:

- **Per account**: stops brute force against one user. NIST's ceiling is 100 consecutive failures per authenticator.
- **Per source** (IP, or IP prefix): stops one machine trying many accounts. Weak against botnets.
- **Global**: a sudden rise in failures across the whole system is how credential stuffing looks.

Hard lockout ("locked after 5 failures") lets Mallory lock out any user by failing on purpose. Prefer progressive delays, CAPTCHAs or risk-based challenges after a few failures, and a high hard limit. OWASP's [Credential Stuffing Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Credential_Stuffing_Prevention_Cheat_Sheet.html) lists layered defences, with MFA as the most effective.

### Do not reveal which accounts exist

Login, registration and reset forms all leak account existence if they respond differently. OWASP's guidance for the reset form is to return a consistent message and take a consistent time whether or not the account exists ([Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)). The same applies to login: "Invalid email or password", never "No account with that email", and equal timing, which is what `VerifyUnknownUser` above provides. Registration is the hardest form to make silent; the usual approach is to accept the request and send an email ("you already have an account, log in here") instead of showing an error.

## Reset and change flows

The reset flow is a second login path that bypasses the password, so it must be as strong as login. From the [OWASP Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html):

```mermaid
sequenceDiagram
    participant A as Asha's browser
    participant S as app.example.com
    participant M as Asha's mailbox
    A->>S: POST /reset {email}
    S-->>A: 200 "If an account exists, we sent a link" (same text and timing either way)
    S->>M: Link with a random, single-use, short-lived token
    A->>S: GET /reset?token=... (page sets Referrer-Policy: no-referrer)
    A->>S: POST new password (checked against policy and breach list)
    S->>S: Store new hash, invalidate the token, end existing sessions
    S->>M: "Your password was changed" notification
    S-->>A: Redirect to normal login (no automatic login)
```

Points that are easy to miss:

- **Tokens** must be random from a cryptographically secure generator, long enough to resist guessing, stored securely (hashed, like passwords), single-use, and short-lived.
- **Build the reset URL from configuration, not from the request's `Host` header.** Otherwise Mallory can trigger a reset for Asha with a forged `Host: evil.example` and receive a link pointing at her own server (host header injection).
- **Do not change the account until a valid token is presented.** A reset request must not lock the account or invalidate the current password, or anyone can disrupt anyone.
- **After the reset, send the user through normal login**, and end existing sessions (or ask).
- **Notify** the user through every registered channel.

For **password change** while logged in: require the current password or very recent authentication, apply the same policy and breach check, end other sessions, and notify.

## How it looks in Ory

Kratos implements password storage, policy, breach checking and recovery. Its defaults, from the v26.2.0 config schema (`embedx/config.schema.json`), with recommendations:

| Setting | Default | Comment |
|---|---|---|
| `hashers.algorithm` | `bcrypt` | Allowed values: `argon2`, `bcrypt`. Consider `argon2` to follow OWASP's first choice and avoid bcrypt's 72-byte limit. |
| `hashers.bcrypt.cost` | `12` | Above OWASP's minimum of 10. Measured at 175 ms per hash above. |
| `hashers.argon2.memory` / `iterations` / `parallelism` | `128MB` / `1` / `2 × CPU count` | Measured at 28 ms per hash on a 12-thread laptop. Calibrate for your servers (below). |
| `selfservice.methods.password.config.min_password_length` | `8` | NIST requires **15** for single-factor passwords. Raise it unless every user has MFA. Kratos counts *bytes* (`len(password)` in `selfservice/strategy/password/validator.go`), so non-ASCII passwords count longer than NIST's per-code-point rule. |
| `...password.config.haveibeenpwned_enabled` | `true` | Uses the k-anonymity range API, sending the first 5 characters of the SHA-1 hash (`validator.go`). |
| `...password.config.max_breaches` | `0` | Rejects any password seen in a breach at all. |
| `...password.config.ignore_network_errors` | `true` | **Fails open**: if the breach API is unreachable, the password is accepted. Decide deliberately. |
| `...password.config.identifier_similarity_check_enabled` | `true` | Rejects passwords too similar to the identifier, using edit distance and longest common substring. |
| `selfservice.flows.settings.privileged_session_max_age` | `1h` | Changing a password in settings requires having authenticated within the last hour. |

A configuration that follows this chapter:

```yaml
hashers:
  algorithm: argon2
  argon2:
    memory: 64MB
    iterations: 2
    parallelism: 1
    salt_length: 16
    key_length: 32

selfservice:
  methods:
    password:
      enabled: true
      config:
        min_password_length: 15
        haveibeenpwned_enabled: true
        max_breaches: 0
        ignore_network_errors: false
        identifier_similarity_check_enabled: true
```

Further Kratos behaviour worth knowing, from the same source tree:

- **Calibration.** `kratos hashers argon2 calibrate <requests-per-minute>` computes Argon2 parameters for your hardware and load, using the `expected_duration` (default `500ms`), `expected_deviation` and `dedicated_memory` (default `1GB`) settings. `kratos hashers argon2 load-test` simulates load.
- **Importing existing hashes.** Kratos can verify imported password hashes in many formats, among them bcrypt, Argon2id and Argon2i, PBKDF2, scrypt and Firebase's scrypt variant, MD5-crypt, SHA-256-crypt and SHA-512-crypt, SSHA, HMAC and plain MD5 and SHA (`hash/hash_comparator.go`). It re-hashes them with the configured algorithm the next time the user logs in. This is how migrations from other systems keep users' passwords; Module 05 covers it in [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]].
- **No pepper.** There is no pepper setting in Kratos v26.2.0.
- **No built-in rate limiting.** The v26.2.0 config schema has no rate-limit settings. Put rate limits in front of Kratos's public login, registration, recovery and verification endpoints, for example in Envoy Gateway or Oathkeeper. Ory Network applies its own rate limits; self-hosted open-source Kratos does not.
- **Recovery** uses one-time links or codes and can run the `revoke_active_sessions` hook afterwards (see [[06 - Recovery and Verification]]).

> [!danger] Production-critical
> Self-hosted Kratos does not rate-limit login attempts. If you expose it without a rate limiter in front, you have no online-guessing defence apart from breached-password checks and MFA.

## Security notes

- Treat password hashes, reset tokens and their database tables as secrets. Encrypt backups.
- Upgrade hash parameters over time; rehash on login.
- Never log request bodies on authentication endpoints.
- Send "your password was changed" and "new sign-in" notifications; they are one of the few ways users discover compromise.
- Offer passkeys. The best password policy is the one users rarely need.

## Debugging

| Symptom | Likely cause |
|---|---|
| Login takes several seconds under load | Hash cost tuned on an idle machine; too many concurrent hashes for available memory (Argon2) or CPU (bcrypt) |
| Kratos rejects a long passphrase as too short only for some users | It does not; but byte-counting means non-ASCII passwords pass a length check with fewer characters than the user expects. Check what policy you document. |
| Users with long passwords can log in with only the first part | bcrypt's 72-byte truncation in a custom implementation |
| Every password is rejected as breached | `max_breaches: 0` plus users choosing common passwords, which is working as designed. Improve guidance text. |
| Passwords accepted during a breach-API outage | `ignore_network_errors: true` |
| Account enumeration reported in a pentest | Different messages or timing for unknown accounts on login, registration or reset |

## When to use passwords at all

Passwords are still the most widely understood first factor and the easiest to support across every device. Use them, done properly, with an MFA option, and offer passkeys alongside as the better path. For internal and homelab tools, consider skipping passwords entirely: passkeys or GitHub federation remove the whole offline-cracking problem, because there is no password hash to steal.

## Key takeaways

- Separate online attacks (rate limits, breach checks, MFA, no enumeration) from offline attacks (slow, salted, memory-hard hashes).
- Hash, never encrypt. Never use fast hashes. Prefer Argon2id at OWASP's minimum (19 MiB, t=2, p=1) or stronger; bcrypt at cost 10+ for legacy, remembering its 72-byte limit.
- Salts are unique and public; peppers are shared and secret, and optional.
- NIST SP 800-63B-4: 15 characters for single-factor passwords, no composition rules, no forced rotation, mandatory blocklist, NFC normalization.
- Use the k-anonymity range API to check breached passwords without revealing them.
- Reset flows are a login path: random, hashed, single-use, short-lived tokens; consistent responses; no Host-header URLs; end sessions after.
- Kratos defaults to bcrypt-12, an 8-byte minimum length, breach checks that fail open, and no rate limiting. Change the minimum length, decide on fail-open, and add a rate limiter.

## Common misconceptions

- **"SHA-256 with a salt is fine."** It is fast, so a stolen database is cracked quickly. Use a password hashing function.
- **"Complexity rules make passwords strong."** They make them predictable. Length and breach checks matter more.
- **"Users should change passwords every 90 days."** NIST says not to, unless there is evidence of compromise.
- **"A slow hash protects against credential stuffing."** Stuffing submits correct passwords stolen elsewhere; the hash cost is irrelevant. Rate limits, breach checks and MFA are the defences.
- **"Encrypting passwords is safer than hashing because we control the key."** Whoever gets the key gets every password. Hashing has no key to steal.
- **"Lockout after five failures is best practice."** It lets anyone lock out anyone. Use throttling and risk-based challenges.

## Self-check questions

1. Which defences address online attacks, and which address offline attacks? Why does a slow hash not stop credential stuffing?
2. What does a salt prevent? What does a pepper add, and what does it cost?
3. Why does bcrypt need special care with long passphrases?
4. List four NIST SP 800-63B-4 password rules that contradict common corporate policy.
5. How does the Pwned Passwords range API avoid learning the password?
6. Why must a reset link be built from configuration rather than from the request's `Host` header?
7. Name two Kratos password defaults you would change for a homelab exposed to the internet, and why.

> [!success]- Answers
> 1. Online: rate limiting, breach checks, MFA, no enumeration. Offline: slow, salted, memory-hard hashing, and optionally a pepper. Stuffing uses the correct password from another breach, so the server accepts it after one hash computation no matter how slow.
> 2. A salt makes every hash unique, so identical passwords do not share hashes and precomputed tables do not work. A pepper makes the hashes uncrackable if the database is stolen without it. It costs operational complexity, and if it leaks, everyone must reset their password.
> 3. bcrypt uses only the first 72 bytes, so characters after that are silently ignored.
> 4. Any four of: no composition rules; no periodic rotation; minimum 15 characters for single-factor use; should allow at least 64 characters; should accept spaces and Unicode; must check a blocklist; no hints or security questions.
> 5. Only the first five hex characters of the SHA-1 hash are sent. The response contains hundreds or thousands of matching suffixes, and the comparison happens locally.
> 6. Mallory can send a reset request for Asha with a forged `Host` header, causing the emailed link to point to Mallory's server. When Asha clicks it, the token goes to Mallory.
> 7. Raise `min_password_length` to 15 (unless MFA is mandatory), set `ignore_network_errors: false` if you prefer failing closed, consider `algorithm: argon2`, and above all put a rate limiter in front of the public endpoints, because Kratos has none.

## Exercises

1. Run the benchmark program on your own machine and on one homelab node. How long does bcrypt-12 take on each? What does that mean for the number of concurrent logins a node can handle?
2. Add a `needsRehash` upgrade path for bcrypt hashes to the Go package: verify bcrypt hashes with `golang.org/x/crypto/bcrypt`, and on success return a new Argon2id hash.
3. Write a small Python function that checks a password against the range API and returns the breach count. Use only the standard library.
4. Map every response your current product's login, registration and reset endpoints can return. Which ones reveal whether an account exists?

## What changed in your mental model?

Before: "we hash passwords" is a complete answer, and strong passwords have symbols and expire. After: there are two attack surfaces needing different defences; the hash must be deliberately slow, salted and preferably memory-hard, with parameters stored alongside so they can be raised; password rules should favour length and breach checks over composition and rotation; reset flows are an alternative login and need the same rigour; and an identity product's defaults are a starting point you review, not a guarantee.

## Can you explain this to a teammate?

A teammate proposes `sha256(salt + password)` "because bcrypt is slow". In two minutes, explain why slowness is the point, using the measured numbers from this chapter, and what to use instead.

## Red-team this design

> Passwords are stored with bcrypt cost 8. The password policy requires 8 characters with an uppercase letter, a digit and a symbol, and expires passwords every 60 days. The login page says "No account found" for unknown emails. Reset links contain the user ID and a timestamp, are valid for 7 days and can be reused. After a reset the user is logged in automatically. Kratos-style breach checking is off "because it calls an external API".

> [!success]- Discussion
> bcrypt cost 8 is below OWASP's minimum of 10. Composition rules and rotation push users to predictable patterns; NIST forbids both. "No account found" enables enumeration. Reset links built from user ID and timestamp are guessable if not signed and random; 7 days and reuse give an attacker a long window; auto-login after reset skips the normal login path and leaves existing sessions alive. Turning off breach checks removes a cheap, strong control; the range API sends only a 5-character hash prefix. Fix: Argon2id at OWASP's minimum or above; 15-character minimum with breach and blocklist checks; generic login errors with timing parity; random, hashed, single-use reset tokens valid for well under an hour; normal login after reset with sessions ended; notifications.

## Common interview and system-design question

*"How would you store passwords for a new service, and how would you migrate an existing service that uses unsalted MD5?"* Strong answer: Argon2id with OWASP's minimum parameters or calibrated stronger, PHC strings, NFC normalization, constant-time comparison, breach checks, rate limits. For the migration: wrap existing hashes immediately (store `argon2id(md5(password))` for every user, so the weak hashes no longer exist at rest), then on each user's next login verify through the wrapper and replace it with a plain `argon2id(password)`; set a deadline after which remaining wrapped accounts must reset; or import into an identity system such as Kratos that verifies legacy formats and re-hashes on login.

## What to build next

Write the Kratos password configuration for your homelab, with the values you chose in exercise 7's spirit, and note why you chose each one. You will apply it in [[Lab 07 - Kratos End to End]].

**Next:** [[06 - MFA, TOTP and Recovery]]
