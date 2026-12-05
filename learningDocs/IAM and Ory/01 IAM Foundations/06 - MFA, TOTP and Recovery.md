#iam-ory #foundations

# MFA, TOTP and recovery

> [!abstract] What you will learn
> - Exactly how one-time codes are computed (HOTP, RFC 4226; TOTP, RFC 6238), verified against the RFC's own test vectors.
> - How to enrol and verify TOTP correctly: secret size, time windows, replay protection, rate limits, storage.
> - Recovery codes: how to generate, show, store and use them.
> - Account recovery, the path that decides your real security level, and how help desks get socially engineered.
> - Risk-based authentication: using signals to decide when to ask for more.
> - How Ory Kratos implements TOTP, recovery codes and recovery, including two places where its behaviour needs your attention.

## The problem

Chapter 4 explained why a second factor matters and which kinds resist phishing. This chapter is about operating one. Three things go wrong in practice:

1. **The second factor is implemented loosely.** Codes are accepted for minutes instead of seconds, accepted twice, not rate-limited, or the seeds sit unencrypted in a table next to the password hashes.
2. **Recovery undoes it.** The login requires a password and a TOTP code, but "lost your phone?" leads to an email link or a support agent who resets MFA after hearing a date of birth. An attacker who cannot pass the second factor just takes the recovery path. Your effective security is the weakest path into the account.
3. **Users are asked too often or too rarely.** Asking for a code on every request trains people to approve anything. Never asking again after the first login means a stolen session is as good as a password plus a code.

## How one-time codes work

### HOTP: an HMAC of a counter

HOTP (HMAC-based one-time password, [RFC 4226](https://www.rfc-editor.org/rfc/rfc4226)) needs two things shared between the server and the authenticator: a secret key `K` and a counter `C`.

1. Compute `HMAC-SHA-1(K, C)`, where `C` is an 8-byte big-endian counter. [[08 - Cryptography Primer for IAM]] explains HMAC; for now, it is a keyed hash that only holders of `K` can compute.
2. **Dynamic truncation.** Take the low 4 bits of the last byte of the 20-byte result as an offset. Read 4 bytes starting at that offset, and clear the top bit to get a 31-bit number.
3. Take that number modulo 10^digits. RFC 4226 requires at least 6 digits.

The RFC requires the shared secret to be at least 128 bits and recommends 160 bits ([RFC 4226, section 4](https://www.rfc-editor.org/rfc/rfc4226#section-4)).

### TOTP: the counter is the clock

TOTP (time-based one-time password, [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238)) is HOTP where the counter is the number of time steps since a fixed start: `C = floor((unix_time - T0) / X)`. The RFC recommends a time step `X` of 30 seconds and `T0 = 0` (the Unix epoch), and allows HMAC-SHA-256 and HMAC-SHA-512 as well as SHA-1. Both sides compute the same code during the same 30-second window without communicating, as long as their clocks roughly agree.

```mermaid
flowchart LR
    T["Unix time 1795874532"] --> C["C = 1795874532 / 30<br/>= 59862484"]
    K["Shared secret K<br/>(160 bits)"] --> H["HMAC-SHA-1(K, C)"]
    C --> H
    H --> TR["Dynamic truncation<br/>31-bit integer"] --> M["mod 10^6"] --> O["588503"]
```

### Hands-on: TOTP in 20 lines, checked against the RFC

```python
import hashlib, hmac, struct, time, base64

def hotp(key: bytes, counter: int, digits: int = 6, algo=hashlib.sha1) -> str:
    mac = hmac.new(key, struct.pack(">Q", counter), algo).digest()
    offset = mac[-1] & 0x0F
    code = struct.unpack(">I", mac[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(code % 10 ** digits).zfill(digits)

def totp(key: bytes, unix_time: int, step: int = 30, digits: int = 6, algo=hashlib.sha1) -> str:
    return hotp(key, unix_time // step, digits, algo)

if __name__ == "__main__":
    # RFC 6238 Appendix B test vectors (8 digits). Seeds per algorithm as in the RFC's reference code.
    seeds = {
        "SHA1": (b"12345678901234567890", hashlib.sha1),
        "SHA256": (b"12345678901234567890123456789012", hashlib.sha256),
        "SHA512": (b"1234567890123456789012345678901234567890123456789012345678901234", hashlib.sha512),
    }
    expected = {
        59: ("94287082", "46119246", "90693936"),
        1111111109: ("07081804", "68084774", "25091201"),
        1234567890: ("89005924", "91819424", "93441116"),
        20000000000: ("65353130", "77737706", "47863826"),
    }
    for t, exp in expected.items():
        got = tuple(totp(k, t, digits=8, algo=a) for k, a in seeds.values())
        print(f"T={t:<12} counter={t//30:<10} {got}  {'OK' if got == exp else 'MISMATCH ' + str(exp)}")
    secret_b32 = "JBSWY3DPEHPK3PXP"
    key = base64.b32decode(secret_b32)
    now = int(time.time())
    print(f"\nsecret {secret_b32} at {now}: current code {totp(key, now)}, valid for {30 - now % 30}s more")
    print("otpauth URI: otpauth://totp/Example:asha@example.com?secret=%s&issuer=Example&algorithm=SHA1&digits=6&period=30" % secret_b32)
```

> [!example] Captured: Python 3.13, 2026-11-28
> ```text
> T=59           counter=1          ('94287082', '46119246', '90693936')  OK
> T=1111111109   counter=37037036   ('07081804', '68084774', '25091201')  OK
> T=1234567890   counter=41152263   ('89005924', '91819424', '93441116')  OK
> T=20000000000  counter=666666666  ('65353130', '77737706', '47863826')  OK
>
> secret JBSWY3DPEHPK3PXP at 1795874532: current code 588503, valid for 18s more
> otpauth URI: otpauth://totp/Example:asha@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example&algorithm=SHA1&digits=6&period=30
> ```
> Every value matches the test vectors in [RFC 6238, Appendix B](https://www.rfc-editor.org/rfc/rfc6238#appendix-B).

The `otpauth://` URI is what the QR code shown during enrolment contains. It is not an IETF standard; it comes from Google Authenticator's key URI format and has become the de facto convention. The secret is base32-encoded. Because some authenticator apps have historically ignored the `algorithm`, `digits` or `period` parameters, the safe choice for broad compatibility is SHA-1, 6 digits and 30 seconds. Test with the apps your users actually use before choosing anything else.

> [!info] Standard versus implementation
> HOTP and TOTP are standardised in RFCs 4226 and 6238. The `otpauth://` URI and QR enrolment are a de facto convention. SHA-1 is fine here: HOTP's security rests on HMAC, which does not depend on SHA-1's collision resistance.

## Doing TOTP correctly

### Enrolment

```mermaid
sequenceDiagram
    participant A as Asha (logged in, recently authenticated)
    participant S as app.example.com
    participant P as Authenticator app
    A->>S: Start TOTP enrolment
    S->>S: Generate 160-bit secret with a CSPRNG, hold it as "pending"
    S-->>A: QR code (otpauth URI) + the secret as text
    A->>P: Scan QR
    P-->>A: Current code 588503
    A->>S: Submit 588503
    S->>S: Verify, then on success store secret encrypted and mark TOTP active
    S-->>A: TOTP enabled + recovery codes (shown once)
    S->>A: Notification email: "Two-factor authentication was enabled"
```

- Require recent authentication to start enrolment. Otherwise anyone with a stolen session can add *their own* authenticator to the account.
- Generate the secret with a cryptographically secure random generator, at least 128 bits and preferably 160, as RFC 4226 requires.
- Do not activate the factor until the user proves the app works by submitting a valid code. Otherwise a mis-scanned QR code locks them out.
- Show recovery codes at enrolment time.

### Verification

- **Window.** RFC 6238 recommends allowing at most one time step of network delay ([section 5.2](https://www.rfc-editor.org/rfc/rfc6238#section-5.2)), and suggests limiting how many steps out of sync a device may be ([section 6](https://www.rfc-editor.org/rfc/rfc6238#section-6)). Accepting the previous, current and next step (±1) is the common choice: about 90 seconds of validity in total. Wider windows increase the time an intercepted code stays usable.
- **Replay.** The verifier must not accept the same code twice after a successful validation ([section 5.2](https://www.rfc-editor.org/rfc/rfc6238#section-5.2)). Store the last accepted time step per credential and reject anything at or below it.
- **Rate limits.** A 6-digit code has one million values. With a ±1 window, three are valid at any time. NIST caps consecutive failures per authenticator at 100 before it must be disabled ([SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)); a lower limit with backoff is better.
- **Constant-time comparison**, like any secret.
- **Storage.** The server must keep the TOTP secret in a recoverable form, because it needs it to compute codes. Encrypt it at rest with a key held outside the database, and restrict who can read it. A stolen TOTP secret works forever until the user re-enrols.

## Recovery codes

Recovery codes (NIST calls them *look-up secrets*) are a short list of single-use secrets the user stores somewhere safe for when their other factors are unavailable. NIST's requirements ([SP 800-63B-4, look-up secrets](https://pages.nist.gov/800-63-4/sp800-63b.html)):

- Generate them with an approved random bit generator.
- Each must be at least six decimal digits or equivalent.
- If delivered online, deliver them in a session authenticated at AAL2 or higher.
- Each code may be used successfully **only once**.
- **Store them hashed**, in a form resistant to offline attacks, exactly like passwords.

Practical additions: show them once, let the user download or print them, show how many remain, let the user regenerate them (which invalidates the old set), notify when one is used, and prompt for regeneration when few are left. Recovery codes are not phishing-resistant: a phishing page can ask for one.

## Account recovery: your real security level

Every account has a recovery path. Its strength, not the login's, is the account's real security level. OWASP's [Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) and NIST's account recovery requirements point in the same direction:

| Recovery method | Strength | Notes |
|---|---|---|
| A second registered passkey or security key | High | The best recovery is another strong authenticator registered in advance. Ask every user to register two. |
| Saved recovery codes | Medium | Strong if stored well, phishable, and users lose them |
| Email link or code | Weak to medium | Equal to the email account's own security. Fine for a password reset on a low-risk account; not enough to bypass MFA on a valuable one. |
| SMS | Weak | SIM swap and porting attacks |
| Help desk with knowledge questions | Very weak | Personal facts are public or guessable; agents can be pressured |
| Help desk with identity proofing (video plus document check, or in person) | Medium to high | Expensive; appropriate for workforce and high-value accounts |

For recovery after a suspected compromise, OWASP adds: do not rely only on *recently* added or changed recovery information, which the attacker may have set; do not automatically restore superseded addresses or phone numbers; after recovery, end existing sessions and outstanding reset links; review all recovery addresses and factors with the verified owner; notify through every established channel.

> [!danger] Production-critical
> If an email link can disable MFA, your MFA protects only against attackers who do not have the user's email. Decide, per risk tier, what recovery may bypass. For administrators, recovery should require another strong authenticator or supervised identity verification, never email alone.

### The help desk is part of the authentication system

Social engineering of help desks ("I'm the VP, I'm travelling, I lost my phone, reset my MFA now") has been behind many publicly reported breaches. Controls: no MFA resets on inbound calls alone; call back on a number already on file; require a manager or second agent to approve resets for privileged accounts; prefer self-service recovery with pre-registered authenticators; log and alert on every reset.

## Risk-based authentication

Asking for a second factor on every request is annoying and trains people to approve prompts reflexively. Never asking again makes a stolen session cookie as good as both factors. **Risk-based** (also called *adaptive*) authentication uses signals to decide when to ask for more:

| Signal | What it suggests |
|---|---|
| New device or browser (no prior device cookie) | Possibly a new attacker device |
| Unusual location or "impossible travel" (two logins from distant places within minutes) | Possibly a stolen credential |
| IP reputation (known proxies, hosting providers, Tor) | Higher risk; not proof |
| Login velocity (many accounts from one source) | Credential stuffing |
| Sensitive action (changing email, adding a factor, exporting data, deleting backups) | Risk comes from the *action*, not the login |

Possible responses: allow; require a second factor now (step-up); require a phishing-resistant factor; slow down; block; and notify the user in every case where you asked for more. Signals are probabilistic and can be spoofed or can mislead (VPNs, mobile networks that move IPs around). Use them to *add* friction, never to *remove* a required factor for an action that always needs it.

A **"remember this device"** option skips the second factor on a device for a period. It is a reasonable usability trade-off for low-risk accounts, implemented as a long-lived, random, HttpOnly cookie tied server-side to the identity. It is a possession factor only as long as the cookie cannot be copied, which in practice means "until the device is compromised". Do not offer it for admin accounts, and let users revoke remembered devices.

## How it looks in Ory

Kratos implements TOTP (`totp` method), recovery codes (`lookup_secret` method), and account recovery (the recovery flow, with link or code delivery). What the v26.2.0 source does:

**TOTP** (`selfservice/strategy/totp/`):

- Secrets are 160 bits, codes are 6 digits, the period is 30 seconds (`generator.go`). The only TOTP setting in the config schema is the `issuer` shown in the authenticator app (`selfservice.methods.totp.config.issuer`).
- Verification uses `github.com/pquerna/otp` v1.4.0's `totp.Validate`, which checks SHA-1, 6 digits, a 30-second period and a skew of 1 step in each direction.
- The credential stores the full `otpauth://` URL, including the secret, in the identity's credential configuration (`identity/credentials_totp.go`).
- The login code path validates the code without recording the last accepted time step, so the same code can be accepted again within its window. RFC 6238 says a verifier must not do that. The impact is limited, because the attacker would need the code within about 90 seconds, but rate-limit the endpoint in front of Kratos and keep the window in mind.

**Recovery codes** (`selfservice/strategy/lookup/`):

- Kratos generates 12 codes of 8 characters each, from lowercase letters and digits (`settings.go`).
- Codes are single-use: each records `used_at` when consumed.

> [!warning] Kratos stores recovery codes unhashed
> In v26.2.0, recovery codes are held as plain strings in the credential configuration (`identity/credentials_lookup.go`) and compared with `==` at login (`selfservice/strategy/lookup/login.go`). NIST requires look-up secrets to be stored hashed. Until this changes, treat the Kratos database as containing usable second factors: encrypt it at rest, encrypt backups, and tightly restrict access. Check the changelog when upgrading.

**Assurance requirements** (`embedx/config.schema.json`):

- `selfservice.flows.settings.required_aal` and `session.whoami.required_aal` both accept `aal1` or `highest_available`, and both **default to `highest_available`** in the v26.2.0 schema.
- `highest_available` means: if the identity has a second factor set up, the session must have completed it (be `aal2`) to change settings, or for `/sessions/whoami` to return it as valid. An `aal1` session for a user with TOTP gets an error telling the client to complete the second factor.

**Recovery and MFA:**

- Recovery sends a link or a one-time code to a recovery address taken from the identity's traits. Completing it gives the user a *privileged session* and sends them to settings to set a new password. Recovery does not reset the second factor.
- Ory's documentation says that by default recovery grants this privileged session *without* the second factor, and that setting `selfservice.flows.settings.required_aal: highest_available` makes users pass their second factor before changing settings ([Kratos account recovery docs](https://www.ory.com/docs/kratos/self-service/flows/account-recovery-password-reset)).

> [!question] Verify against current documentation
> The v26.2.0 config schema already defaults `selfservice.flows.settings.required_aal` to `highest_available`, which contradicts the documentation's description of the default (the documentation may describe Ory Network project defaults). Do not rely on either default: set `required_aal` explicitly in your configuration and test recovery for a user with TOTP in [[Lab 07 - Kratos End to End]].

A configuration that follows this chapter:

```yaml
selfservice:
  methods:
    totp:
      enabled: true
      config:
        issuer: lab.sanskararora.in
    lookup_secret:
      enabled: true
  flows:
    settings:
      required_aal: highest_available
      privileged_session_max_age: 15m
    recovery:
      enabled: true
      use: code

session:
  whoami:
    required_aal: highest_available
```

[[08 - MFA, Passkeys and Step-Up in Kratos]] goes through these settings in depth.

## Security notes

- Two registered strong authenticators per user is the single best recovery control.
- Every factor change and every recovery is an audit event and a user notification.
- Rate-limit TOTP and recovery-code endpoints in front of Kratos; Kratos has no built-in rate limiting (see [[05 - Passwords Done Right]]).
- Keep server clocks synchronised with NTP. TOTP verification on a server whose clock drifts fails for everyone.

## Debugging

| Symptom | Likely cause |
|---|---|
| TOTP codes rejected for one user | Their phone clock is wrong. Most authenticator apps have a "sync time" option; phones should use network time. |
| TOTP codes rejected for everyone | The server's clock is wrong. Check NTP on the host and in containers. |
| Code rejected right after enrolment | QR scanned into the wrong account, or a non-default algorithm, digit count or period that the app ignored |
| `/sessions/whoami` returns an error asking for a second factor | `session.whoami.required_aal: highest_available` and the session is `aal1` for a user with a second factor. Send the user through login with `aal=aal2`. |
| Users can change settings right after recovery without their second factor | `selfservice.flows.settings.required_aal` is `aal1` |

## When to use what

- TOTP is a good, widely supported second factor, and an acceptable backup for users without passkey-capable devices. It is not phishing-resistant.
- Recovery codes should accompany every MFA enrolment.
- Email recovery is acceptable for resetting a password on low-risk accounts. It should not bypass MFA on high-value ones.
- Risk-based prompts reduce friction; they never replace step-up for sensitive actions.

## Key takeaways

- HOTP is an HMAC of a counter with dynamic truncation; TOTP uses the time step as the counter. You can implement and verify both against the RFC vectors in a few lines.
- Enrol only after a successful code, with recent authentication, a 160-bit random secret, encrypted storage and recovery codes.
- Verify with at most ±1 step, reject replays, rate-limit, compare in constant time.
- Recovery codes are single-use and must be stored hashed.
- The account's real security is its weakest recovery path. Help desks are part of the attack surface.
- Risk signals decide when to *add* friction, never when to skip a required factor.
- Kratos: 160-bit TOTP with ±1 skew, no replay tracking; 12 unhashed recovery codes; `required_aal` defaults to `highest_available` in the v26.2.0 schema. Set it explicitly.

## Common misconceptions

- **"TOTP codes are random."** They are deterministic: an HMAC of the shared secret and the time. Anyone with the secret can generate them.
- **"A wider TOTP window is just more user-friendly."** It also keeps intercepted codes valid for longer.
- **"Recovery codes are a backdoor we should avoid."** Without them, users fall back to weaker paths such as email or the help desk. Store them hashed and treat their use as an event.
- **"MFA is done once the login asks for a code."** Recovery, factor management and remembered devices all need the same rigour.
- **"Risk-based authentication means fewer prompts."** It means prompts where risk is higher. It also means more prompts when something looks wrong.

## Self-check questions

1. Write the three steps that turn `HMAC-SHA-1(K, C)` into a 6-digit HOTP code.
2. What is `C` for TOTP at Unix time 1795874532 with a 30-second step?
3. Why must a TOTP verifier remember the last accepted time step?
4. What does NIST require of recovery-code storage, and how does Kratos v26.2.0 differ?
5. Why must starting TOTP enrolment require recent authentication?
6. Asha's account requires a password and TOTP, but "forgot password" emails a link that, after the reset, logs her straight into settings without TOTP. What is the account's effective security level?
7. Which Kratos setting decides whether a recovering user must pass their second factor before changing settings, and what should you do about its default?

> [!success]- Answers
> 1. Take the low 4 bits of the last byte as an offset; read 4 bytes from that offset and clear the top bit; take the result modulo 10^6, padding with leading zeros.
> 2. `1795874532 // 30 = 59862484`.
> 3. RFC 6238 forbids accepting the same OTP twice. Without remembering the step, a code captured by a phishing page or shoulder-surfer can be replayed within the window.
> 4. NIST requires hashed storage resistant to offline attack. Kratos v26.2.0 stores them as plain strings and compares with `==`.
> 5. Otherwise anyone with a stolen session can add their own authenticator and make the account theirs.
> 6. Equal to the security of her email account alone. The TOTP factor is bypassed by recovery.
> 7. `selfservice.flows.settings.required_aal`. Set it explicitly to `highest_available` instead of relying on a default, and test recovery for a user with TOTP.

## Exercises

1. Add replay protection to the Python `totp` code: a `verify(key, code, last_step)` function that accepts ±1 step and returns the new `last_step`, rejecting reuse.
2. Write a Go recovery-code generator that produces 10 codes of 10 characters from an unambiguous alphabet (no `0/O`, `1/l`), returns them for display, and returns Argon2id hashes for storage. Reuse `pwstore` from [[05 - Passwords Done Right]].
3. Write the recovery policy for your homelab: what each recovery method may do, for regular users and for admins, and who approves an admin reset.

## What changed in your mental model?

Before: MFA is a code from an app, and recovery is a "forgot password" link. After: TOTP is a deterministic HMAC of a shared secret and the clock, with specific rules about windows, replay and storage; recovery codes are single-use secrets that must be hashed; the recovery path, including the help desk, sets the account's true security level; risk signals decide when to add friction; and Kratos's defaults and storage choices need to be checked, not assumed.

## Can you explain this to a teammate?

Explain why "we have MFA" is meaningless without describing recovery. Use the example of an email-link reset that bypasses TOTP, and say what you would require instead for admins.

## Red-team this design

> TOTP verification accepts codes from the previous five and next five time steps "to avoid support tickets". The same code can be used repeatedly. TOTP secrets are stored in plaintext in the users table. Lost-phone recovery: the user emails support, support checks the user's registered phone number and date of birth and disables TOTP. Recovery codes are offered but stored as plaintext and never expire.

> [!success]- Discussion
> An 11-step window keeps each code valid for about five and a half minutes, and allowing reuse turns a phished code into minutes of access. Plaintext secrets mean a database leak yields working second factors for every user. Support's checks use information that is often public or guessable, so the help desk is the real login. Plaintext recovery codes are a second leaked factor. Fix: ±1 step, replay protection, encrypted secrets, hashed single-use recovery codes, self-service recovery with a second registered authenticator, and supervised, approved resets for anything else.

## Common interview and system-design question

*"Design account recovery for a product with optional MFA."* A strong answer separates password reset from MFA recovery, keeps email-based reset for password-only accounts, requires a pre-registered second authenticator or recovery codes to bypass MFA, adds waiting periods and notifications to every channel for MFA removal, ends sessions after recovery, defines a supervised path for users who lost everything, and treats help-desk resets as privileged, approved and audited operations.

## What to build next

Finish exercise 1 and add it to your Python token toolbox. In [[Lab 07 - Kratos End to End]] you will enrol TOTP in Kratos and read the stored credential with the admin API. The replay behaviour described above is confirmed by the capstone's test harness (check H28 in [[12 - Capstone Test Plan]]): the same code works for a second login.

**Next:** [[07 - Passkeys and WebAuthn]]
