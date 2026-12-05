#iam-ory #foundations

# Authentication factors

> [!abstract] What you will learn
> - The three factor categories (knowledge, possession, inherence), and why location, device fingerprints and behaviour are signals, not factors.
> - What makes two factors *independent*, and why "multi-step" is not "multi-factor".
> - Phishing resistance: the property that separates passkeys and smart cards from every code you can type, and the two ways NIST says it can be achieved.
> - A comparison of every common method: passwords, email and SMS codes, TOTP, push, passkeys, security keys, smart cards.
> - How Ory Kratos classifies its methods into `aal1` and `aal2`, including one place where Kratos and NIST disagree.

## The problem

A password alone fails in at least three ordinary ways. People reuse passwords, so a breach at one site unlocks accounts at another. People type passwords into convincing fake login pages. And passwords can be guessed. Adding "a second factor" is the standard answer, but the phrase hides huge differences. An SMS code stops a password-reuse attack, and does nothing against a phishing page that asks for the code too and relays it to the real site within seconds. A passkey stops both. If you do not understand why, you will deploy MFA that blocks the attacks you were not worried about and lets through the ones you were.

## The mental model: three categories, one property that matters most

A **factor** is a category of evidence that you are who you claim to be:

| Category | Also called | Examples | What the attacker must do |
|---|---|---|---|
| **Knowledge** | Something you know | Password, PIN, (badly) security questions | Learn the secret: guess, phish, buy a breach list |
| **Possession** | Something you have | Phone with an authenticator app, security key, smart card, a device holding a passkey | Steal or control the device, or trick its owner into using it for you |
| **Inherence** | Something you are | Fingerprint, face | Spoof the sensor, or coerce the person |

Two rules turn this table into something useful:

1. **Multi-factor means different categories.** A password plus a security question is two knowledge factors: it is *multi-step*, not multi-factor. If one phishing page can collect both, they fail together.
2. **The factors must fail independently.** A password plus a code sent to an email account protected by the same password is weak in practice: steal the password and you get both. NIST goes further and states that email **shall not** be used for out-of-band authentication at all, citing password-only access to mailboxes, interception and rerouting ([SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)).

### Signals are not factors

Location, IP reputation, device fingerprint, time of day and typing rhythm are **risk signals**. They are useful inputs to a decision such as "this login looks unusual, ask for a second factor" (see [[06 - MFA, TOTP and Recovery]]). They are not factors, because the user does not present them as proof and the attacker can often copy or fake them. A "trusted device" cookie is a possession factor only if it is bound to the device and cannot be copied, which plain cookies are not.

### Biometrics are local activation, not a credential sent to the server

NIST does not recognise a biometric characteristic as an authenticator by itself. A biometric counts only when used together with a physical authenticator, and NIST prefers local biometric matching, where your fingerprint unlocks a key on your own device, over sending biometric data to a server ([SP 800-63B-4, AAL2 requirements and section 3.2.3](https://pages.nist.gov/800-63-4/sp800-63b.html)). This is exactly how passkeys work: your face or fingerprint never leaves your phone; it only *activates* the private key. The server sees a signature, not your face.

## Phishing resistance

**Phishing resistance** is the most important property of a modern authenticator. An authenticator is phishing-resistant if a fake site cannot capture something it can replay at the real site. Most methods fail this test:

```mermaid
sequenceDiagram
    participant U as Asha's browser
    participant P as Phishing site login.examp1e.com
    participant R as Real site app.example.com
    U->>P: Password + one-time code
    P->>R: Same password + same code, relayed within seconds
    R-->>P: Session cookie for Asha
    Note over P,R: Any secret Asha can type or approve can be relayed
```

A typed code, an approved push notification and a password all have this shape: the user hands a value to whoever is asking, and the asker can forward it. Modern phishing kits automate this relay in real time, so "the code expires in 30 seconds" does not help.

NIST SP 800-63B-4 recognises two ways to make an authenticator phishing-resistant ([section 3.2.5](https://pages.nist.gov/800-63-4/sp800-63b.html)):

- **Verifier name binding.** The authenticator's output is cryptographically bound to the verifier's authenticated name. For web logins, that is the hostname or a parent domain at least one level below the public suffix. A passkey's signature includes the origin the browser is actually talking to, so a signature produced on `login.examp1e.com` is useless at `app.example.com`. The user cannot be tricked into producing the wrong one, because the *browser*, not the user, supplies the name.
- **Channel binding.** The authenticator's output is bound to the specific TLS connection. Client-certificate TLS, as used by government smart cards (PIV, CAC), works this way.

NIST states plainly that passwords, out-of-band methods and OTPs are not phishing-resistant, and requires phishing resistance at AAL3. At AAL2 it requires that a phishing-resistant option be *offered* ([SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)).

> [!danger] Production-critical
> Treat any code a user can read and type, and any prompt a user can approve, as phishable. If your threat model includes targeted phishing (and for any admin, anyone with production access, or anyone handling money, it should), the second factor must be a passkey, a security key or a smart card.

## Comparing the common methods

| Method | Factor category | Phishing-resistant | Shared secret on server? | Main weaknesses | NIST SP 800-63B-4 notes |
|---|---|---|---|---|---|
| Password | Knowledge | No | Hash only (if done right) | Reuse, phishing, guessing | Allowed; strict rules for length and blocklists ([[05 - Passwords Done Right]]) |
| Security questions | Knowledge | No | Yes, often plaintext | Answers are public or guessable | Not a listed authenticator type; verifiers shall not prompt for them when passwords are chosen, and knowledge-based verification shall not be used for identity verification during proofing ([SP 800-63A-4](https://pages.nist.gov/800-63-4/sp800-63a.html)) |
| Email code or magic link | Possession of a mailbox | No | Short-lived code | Mailbox often protected only by a password; interception | Shall not be used for out-of-band authentication |
| SMS or voice code | Possession of a phone number | No | Short-lived code | SIM swap, number porting, interception, relay | The only *restricted* authenticator: allowed with extra conditions ([section 3.2.9](https://pages.nist.gov/800-63-4/sp800-63b.html)) |
| TOTP app | Possession | No | **Yes**: the seed | Relay phishing; seed theft from the server | Single-factor OTP |
| Push approval (tap "Yes") | Possession | No | Device key | Fatigue attacks: spam prompts until the user taps yes | Simple approve-only push is no longer acceptable |
| Push with code entry | Possession | No | Device key | Relay phishing | Acceptable if the user transfers a code; push rate limits recommended |
| Recovery (look-up) codes | Possession | No | Hashes | Stored insecurely by users | Look-up secret |
| Synced passkey | Possession, activated by inherence or knowledge | **Yes** | No: public key only | Security of the sync account (Apple, Google, password manager) | Allowed up to AAL2; not AAL3, because the key is exportable |
| Device-bound passkey or security key | Possession, activated by inherence or knowledge | **Yes** | No: public key only | Loss of the device (so register two) | Can reach AAL3 |
| Smart card with client TLS | Possession plus PIN | **Yes** (channel binding) | No: certificate | Deployment and reader cost | AAL3 |

Notes on the less obvious rows:

- **Push fatigue.** NIST SP 800-63B-4 explicitly withdraws acceptance of the push method where the user just approves a prompt, because of "authentication fatigue" attacks in which an attacker triggers many prompts until the user approves one to make them stop. It also recommends limiting how many push notifications can be sent since the last successful authentication ([SP 800-63B-4, out-of-band devices](https://pages.nist.gov/800-63-4/sp800-63b.html)). Number matching, where the user types the number shown on the login page into the app, is the common mitigation.
- **TOTP stores a shared secret on the server.** Unlike a passkey's public key, a TOTP seed stolen from your database lets the thief generate valid codes forever. Encrypt seeds at rest and treat them like passwords.
- **Synced versus device-bound passkeys.** A synced passkey's private key is copied between your devices through a provider's sync service, which is convenient and makes losing a phone survivable. Because the key can leave the hardware, NIST does not allow syncable authenticators at AAL3 ([SP 800-63B-4, AAL3](https://pages.nist.gov/800-63-4/sp800-63b.html)). [[07 - Passkeys and WebAuthn]] covers both kinds.

## Mapping factors to assurance levels

From [SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html):

- **AAL1**: any single factor (or more). Services should offer MFA.
- **AAL2**: two distinct factors, either a multi-factor authenticator (for example a device-bound key unlocked by a fingerprint) or two single-factor authenticators. If two are combined, one must be a physical authenticator (look-up secret, out-of-band device, OTP or cryptographic authenticator) used with a password or a biometric. A phishing-resistant option must be offered. Reauthentication at least every 24 hours is recommended, with an inactivity timeout of no more than an hour.
- **AAL3**: a phishing-resistant cryptographic authenticator with a non-exportable private key, plus a second factor (an activation factor or a password).

A password plus TOTP is AAL2 and not phishing-resistant. A synced passkey with user verification is AAL2 and phishing-resistant. A device-bound security key with a PIN can reach AAL3. "We have MFA" does not tell you which of these you have.

## How it looks in Ory

Kratos calls each way of authenticating a **method** and classifies every completed method as `aal1` or `aal2`. A session's assurance level is computed from the methods used during the session: if it has at least one `aal1` method and at least one `aal2` method, the session is `aal2`; otherwise it is `aal1` (`session/session.go`, `SetAuthenticatorAssuranceLevel`, v26.2.0).

What each method counts as, read from each strategy's `CompletedAuthenticationMethod` in the v26.2.0 source:

| Kratos method | Typical role | AAL it contributes | Factor category |
|---|---|---|---|
| `password` | First factor | `aal1` | Knowledge |
| `oidc` (social or enterprise login) | First factor | `aal1` | Whatever the upstream provider required, which Kratos does not see by default |
| `code` (one-time code by email or SMS) | Passwordless first factor, or second factor when configured for MFA | `aal1`, or `aal2` whenever the method's `mfa_enabled` setting is on | Possession of a mailbox or phone number |
| `passkey` | First factor (passwordless) | `aal1` | Possession plus local activation |
| `webauthn` | Second factor, or a passwordless first factor when `passwordless` is enabled | `aal2` normally, `aal1` in passwordless mode | Possession plus local activation |
| `totp` | Second factor | `aal2` | Possession |
| `lookup_secret` | Second factor or recovery | `aal2` | Possession of the printed codes |

> [!warning] Where Kratos and NIST disagree
> - **Passkeys.** NIST treats a passkey used with user verification (fingerprint, face or PIN on the device) as a multi-factor authenticator that can satisfy AAL2 on its own. Kratos v26.2.0 records a `passkey` login as `aal1`, and its passkey strategy reports zero multi-factor credentials. If you require `aal2` for a feature, a passkey-only user will be asked for another factor. That is safe, but stricter than NIST. Check the Kratos changelog when you upgrade.
> - **Email codes.** NIST says email shall not be used for out-of-band authentication. Kratos lets the `code` method send codes by email and counts them as a factor, including as a second factor. That can be a reasonable product choice for low-risk logins, but do not describe email-code MFA as AAL2 in a compliance document.

> [!question] Verify against current documentation
> How Kratos classifies methods has changed across versions. The table above reflects the v26.2.0 source. Re-check it when upgrading.

## Security notes

- **Offer phishing-resistant methods to everyone, and require them for privileged users.** For the homelab capstone, that means passkeys for anyone with access to infrastructure dashboards.
- **Count factors by category, not by number of steps.** A password and a PIN are one factor twice.
- **Protect factor management.** Adding or removing a factor must require recent authentication at the highest level the user has, and must notify the user through another channel. Attackers who get in often remove the owner's second factor first.
- **Rate-limit every guessable factor.** A six-digit code has one million values. NIST caps consecutive failures per authenticator at 100 before disabling it ([SP 800-63B-4, rate limiting](https://pages.nist.gov/800-63-4/sp800-63b.html)).
- **Recovery is part of the authentication system.** A strong second factor with a weak recovery path (support resets MFA after a date-of-birth check) has the strength of the recovery path. [[06 - MFA, TOTP and Recovery]] covers this.

## Debugging

| Symptom | Likely cause |
|---|---|
| Users with passkeys keep being asked for a second factor | The feature requires `aal2`, and Kratos records passkey logins as `aal1` |
| TOTP codes are rejected for some users | Phone clock drift; the verifier accepts too narrow a time window ([[06 - MFA, TOTP and Recovery]]) |
| Users report MFA prompts they did not trigger | Someone has their password and is attempting push fatigue. Treat it as an incident. |
| SMS codes do not arrive for some countries | Delivery routing. This is also why SMS should not be the only recovery path. |

## When to use which

- **Consumer apps**: passwords (done right) or passkeys as the first factor; offer passkeys and TOTP as second factors; avoid SMS-only.
- **Internal tools and homelab dashboards**: passkeys as the primary method, with a second registered passkey or security key as a backup. Federation to GitHub with GitHub's own phishing-resistant MFA is also reasonable, because the factor then lives at GitHub.
- **Administrators and production access**: phishing-resistant only. A device-bound security key if the threat model includes compromise of sync accounts.
- **Never**: security questions; email as a second factor for high-value actions; approve-only push without number matching.

## Key takeaways

- Factors are knowledge, possession and inherence. Multi-factor means different categories that fail independently.
- Location, device and behaviour are risk signals, not factors.
- Biometrics are local activation of a possession factor, not credentials sent to a server.
- Phishing resistance comes from binding the authenticator's output to the verifier's name (passkeys) or to the TLS channel (smart cards). Anything a user can type or approve is phishable.
- NIST SP 800-63B-4: AAL2 must offer a phishing-resistant option; AAL3 requires one with a non-exportable key, so synced passkeys stop at AAL2; email shall not be used for out-of-band authentication; SMS is restricted; approve-only push is no longer acceptable.
- Kratos maps methods to `aal1` and `aal2`, and records passkey logins as `aal1` in v26.2.0.

## Common misconceptions

- **"Any MFA stops phishing."** Only phishing-resistant MFA does. Codes and push approvals are relayed in real time.
- **"Two passwords are two factors."** They are two knowledge secrets, which fail together.
- **"Biometric login sends my fingerprint to the server."** With passkeys and platform authenticators, the biometric stays on the device and only unlocks a key.
- **"TOTP is as safe as a security key."** TOTP is phishable and stores a shared secret on the server. Security keys are neither.
- **"SMS is useless."** It stops credential-stuffing at scale and is better than nothing. It is not phishing-resistant and is weak against targeted attacks, so it should not protect high-value accounts or be the only recovery path.

## Self-check questions

1. Why is a password plus a security question not multi-factor authentication?
2. Explain in one paragraph why a passkey resists phishing and a TOTP code does not.
3. Which NIST requirement prevents synced passkeys from reaching AAL3?
4. What is push fatigue, and what two mitigations does the chapter mention?
5. A Kratos session was created with `password` followed by `totp`. What is its AAL? And one created with `passkey` only?
6. Why should adding or removing a factor require recent, strong authentication?

> [!success]- Answers
> 1. Both are knowledge factors. One phishing page or one data leak can capture both, so they do not fail independently.
> 2. A passkey's signature covers the origin that the browser is actually connected to. A signature produced for a look-alike domain does not verify at the real site, and the user cannot change which origin the browser reports. A TOTP code is just six digits, valid for anyone who submits it in the next few seconds, so a phishing site can relay it.
> 3. AAL3 requires a non-exportable private key. A synced passkey's key is exported to the sync service by design.
> 4. An attacker who has the password triggers repeated push prompts until the user approves one to stop them. Mitigations: number matching (the user transfers a code instead of tapping approve) and rate limits on push notifications.
> 5. `password` contributes `aal1` and `totp` contributes `aal2`, so the session is `aal2`. A passkey-only session is `aal1` in Kratos v26.2.0.
> 6. Because the attacker's first move after getting into an account is often to remove the owner's second factor or add their own. Requiring fresh, strong authentication and notifying the user out of band blocks or exposes that.

## Exercises

1. List every way you can log in to three services you use daily. Classify each method by factor category and phishing resistance.
2. For your homelab users, write a one-page policy: which methods are allowed, which are required for whom, and how recovery works. Keep it; the capstone needs it.
3. Read the "Phishing Resistance" section of [SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html) and explain in your own words why channel binding is considered stronger than verifier name binding.

## What changed in your mental model?

Before: MFA is a checkbox, and a code from an app is as good as anything. After: factors are categories that must fail independently, signals are not factors, and the property that actually stops modern phishing is binding the authenticator's output to the real site, which only public-key methods such as passkeys and smart cards do. Assurance levels give you precise words for "how strong", and Kratos implements them with a few opinions of its own.

## Can you explain this to a teammate?

Explain to a teammate who says "we already have TOTP, why bother with passkeys?" why passkeys stop a phishing attack that TOTP does not. Use the relay diagram and the phrase "verifier name binding".

## Red-team this design

> Admin login to the homelab is a password plus a push prompt to a phone app ("Approve sign-in?"). Lost phones are handled by an admin-reset page that emails a link to the admin's address. The admin's email account is protected by the same password.

Find three independent ways Mallory gets in, and redesign it.

> [!success]- Discussion
> (1) Phish the password and relay it, then spam push prompts until one is approved (fatigue). (2) Phish the password, which also opens the email account, and use the lost-phone reset to remove the push factor. (3) Phish both the password and the approval in real time with a relay kit, since an approved push is not bound to the real site. Redesign: passkeys (two registered, at least one device-bound) as the only admin method; recovery through a second registered passkey or offline recovery codes, never through email; notifications on every factor change; no shared password between the mailbox and the admin account.

## Common interview and system-design question

*"How would you roll out MFA for a company of 500 people, including engineers with production access?"* A strong answer distinguishes risk tiers, requires phishing-resistant factors (passkeys or security keys) for privileged access, offers them to everyone, keeps TOTP as a fallback for people without compatible devices, designs recovery with the same care as login (two registered authenticators, help-desk identity verification that cannot be socially engineered easily), rate-limits and monitors push, and measures adoption.

## What to build next

Write down the authentication policy for the capstone (exercise 2). When you reach [[08 - MFA, Passkeys and Step-Up in Kratos]], you will turn it into Kratos configuration.

**Next:** [[05 - Passwords Done Right]]
