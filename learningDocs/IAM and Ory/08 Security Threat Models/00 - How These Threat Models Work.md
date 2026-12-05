#iam-ory #threat-models #kratos

# How these threat models work

> [!abstract] What you will learn
> - The exact layout every threat model in this module follows, section by section, and what each section must contain to be useful.
> - The numbering conventions (A for assets, B for boundaries, F for flows, T for attack vectors, C, D and R for controls, detection signals and residual risks) that let you follow one attack from the diagram to its residual risk.
> - How likelihood and impact are rated here, and why every model rates against a first deployment with default settings.
> - The baseline of verified Ory v26.2.0 weaknesses that recur across the models, with the chapter that verified each.
> - Which of the fifteen models to read for the system you are building.
> - A small linter, `tmlint.py`, that checks a threat model for missing parts and broken cross-references, and what it found in the first drafts of this module.

## The problem

Module 01 taught the method: draw the system, mark the trust boundaries, ask STRIDE's six questions (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege) at every crossing, and write down a response to each threat ([[11 - Trust Boundaries and Threat Modeling Basics]]). This module applies the method fifteen times, once for each kind of system an identity engineer meets: password login, session cookies, OAuth clients, single-page apps, mobile apps, a backend for frontend, machine-to-machine services, SAML (Security Assertion Markup Language) and OIDC (OpenID Connect) federation, LDAP-connected (Lightweight Directory Access Protocol) enterprises, multi-tenant SaaS (software as a service), privileged users, API keys, token storage, and command-line tools (CLIs) and continuous integration (CI) pipelines.

Fifteen models are only useful if they are written the same way. If one model calls a threat "risk 3" and another calls it "the replay issue", you cannot compare them, reuse their controls, or check that every threat has a control. And a threat model that nobody verified is a list of opinions. So every model here follows one layout, one numbering scheme and one rating scale, and every model ends with a captured run that checks its central claims against real Ory components. This chapter is the reader's guide to that format, and the writer's guide if you want to add a sixteenth model for your own system.

## The layout of every model

Each model is one file with these sections, in this order. The eight numbered parts are the format defined in [[11 - Trust Boundaries and Threat Modeling Basics#Reading the threat models in Module 08]].

| Section | What it contains | What good looks like |
|---|---|---|
| `## The system under review` (some models say "The system in scope" or "Scope and the system being modelled") | The system in one or two paragraphs, what is in and out of scope with links to the neighbouring models, the assumptions, and a data flow diagram with trust boundaries drawn as boxes and flows numbered F1, F2, … | The diagram matches the system as built; out-of-scope items point to the model that covers them |
| `## 1. Assets` | Table: ID (A1, …), asset, why it matters | Specific items: "the session tokens in the Kratos database", not "data" |
| `## 2. Actors` | Table: legitimate actors and threat actors, with position and capability | "Mallory with malware on Asha's device", not "a hacker" |
| `## 3. Trust boundaries` | Table: ID (B1, …), boundary, the flows that cross it, and what the receiving side must not assume | Every flow that crosses a boundary appears in exactly one row |
| `## 4. Attack vectors` | Table: ID (T1, …), the boundaries crossed and STRIDE letters (written `B1, B2; S, I`), the attack as steps, and often the assets hit | An attack someone could actually perform, in order |
| `## 5. Impact` | Table: per vector, what happens if it succeeds; most models add likelihood and impact ratings | Stated in assets and people: "Mallory is Asha at every app for 24 hours" |
| `## 6. Controls` | Table: each control, the vectors it addresses, where it is enforced (which side of which boundary) and how to test it | Testable statements, not intentions |
| `## 7. Detection signals` | Table: what you would see if an attack were attempted or succeeded, where it comes from, and a starting threshold | Signals you already collect, or can, with no credentials in them |
| `## 8. Residual risks` | What remains after the controls, why, and who accepts it | Honest and specific; never empty |
| `## Verifying the model: …` | A captured run against real components (usually Kratos or Hydra v26.2.0), then `### Reading the output` | Each claim in parts 4 to 6 that is about product behaviour is measured, not asserted |
| `## How it looks in Ory` | The Ory settings and behaviours the model depends on, with v26.2.0 defaults and recommendations | Defaults from the source at the tag, not from memory |
| `## In the homelab` | What applies to the homelab today and which capstone decisions it raises (where relevant) | Facts from read-only checks; decisions left to you |
| `## Security review checklist` | Checkboxes a reviewer can tick against a real deployment | Each item is observable |
| The standard chapter ending | Key takeaways through "What to build next" and the link to the next model | As in every chapter of the book |

Some models fold controls or detection into one row per vector (`| T3 | control … |`) instead of numbering them C1 and D1. Both forms work as long as every vector is mentioned in parts 5, 6 and 7, which is exactly what the linter below checks.

## Conventions

**IDs.** A for assets, P for legitimate actors (Asha, Ravi), M for threat actors, B for boundaries, F for flows, T for attack vectors, C for controls, D for detection signals, R for residual risks. Every model in this module numbers its vectors T1, T2, …; the linter also accepts V1, V2, … for models written elsewhere. IDs are local to one model: T3 in the password model has nothing to do with T3 in the session model. When a model refers to another model's threat, it links the model by name.

**STRIDE tags.** Spoofing, Tampering, Repudiation, Information disclosure, Denial of service, Elevation of privilege, as defined in [[11 - Trust Boundaries and Threat Modeling Basics]]. A vector often has two letters: the first effect and what it leads to. "I, then S" means information disclosure that enables spoofing, for example a stolen session token.

**The cast.** The same as the rest of the book: Asha the user, Ravi the administrator, Mallory the attacker, and the hostnames `app.example.com`, `auth.example.com`, `api.example.com`, `idp.example.com`, plus `evil.example` and `partner.example.net` for other sites. Each model splits Mallory into the specific positions it needs (M1, M2, …), because "Mallory on the Wi-Fi" and "Mallory with read access to a backup" need different controls.

**Ratings.** Likelihood and impact use three levels, rated for a *first deployment*: Ory v26.2.0 with its defaults and nothing extra in front. That is deliberately pessimistic. It shows what you get if you deploy what the quickstart gives you, and each control then shows what it buys.

| Level | Likelihood | Impact |
|---|---|---|
| High | Works with public tools and no special position, or happens by default | Takeover of many accounts, the identity system itself, or data of many users |
| Medium | Needs a specific position (same network, a sibling host, a user's click) or a second mistake | Takeover of one account, or harm that is noticed and reversible |
| Low | Needs privileged access or several independent failures | Degraded service or information of limited use |

"Critical" appears for the few impacts that compromise every identity at once, such as an exposed admin API.

**What "verified" means.** A claim about Ory's behaviour is verified when the model's own run, or the chapter it links, shows it on v26.2.0 built from the tag. A claim from a standard is cited with its section. Anything else is labelled as unverified or as a recommendation.

## The Ory v26.2.0 baseline

The same handful of product behaviours turns up in model after model. Rather than re-derive them each time, the models refer to this list. Every row was verified in the chapter linked.

| Component | Behaviour in v26.2.0 | Verified in |
|---|---|---|
| Kratos | Admin API has no authentication; it can export password hashes and decrypted upstream OIDC tokens | [[01 - What Kratos Is]], [[10 - Admin APIs and Identity Management]] |
| Kratos | No rate limiting in open source | [[05 - Passwords Done Right]], [[01 - Threat Model - Password Authentication]] |
| Kratos | Password login leaks account existence by timing with default settings | [[04 - Registration and Login]] |
| Kratos | Client IP and location headers trusted without a proxy check | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| Kratos | No idle session timeout; persistent cookie; tokens stored verbatim | [[04 - Sessions in Depth]], [[02 - Threat Model - Session Cookies]] |
| Kratos | Session cookies written to the log on global CSRF failures | [[06 - CSRF]] |
| Kratos | `return_to` path matching is a string prefix, so `/dashboard` admits `/dashboard-evil` and `/dashboard/../admin` | [[08 - Open Redirects, Fixation, Hijacking and Replay]], [[Lab 16 - Attack Lab]] |
| Hydra | Admin API, including introspection, has no authentication | [[09 - Introspection and Revocation]] |
| Hydra | PKCE (Proof Key for Code Exchange) is not enforced by default; only S256 is accepted although discovery lists `plain` | [[03 - Authorization Code Flow with PKCE]] |
| Hydra | No PAR (pushed authorization requests), RAR (rich authorization requests), DPoP (demonstrating proof of possession), mutual-TLS-bound tokens, RFC 9207 `iss` (issuer in the authorization response) or RFC 8707 `resource` (resource indicators) | [[02 - PAR, JAR and RAR]], [[04 - Sender-Constrained Tokens - DPoP and mTLS]], [[03 - Resource Indicators and Audience]] |
| Hydra | Logout revokes no tokens; back-channel logout tokens have no `exp` | [[08 - Logout in Hydra]], [[07 - Session Management and Logout in OIDC]] |
| Hydra | `remember_for: 0` still gives a 720-hour login cookie | [[10 - SSO Concepts]] |
| Hydra | JWT access tokens carry `typ: JWT` and `scp`, not RFC 9068's `at+jwt` | [[11 - JWT Anatomy]] |
| Hydra | Refresh token lifetime slides on every rotation; reuse revokes the whole family | [[05 - Refresh Tokens and Rotation]] |
| Oathkeeper | The JWT authenticator checks `iss` and `aud` only when configured, `exp` is optional, `typ` is never checked | [[13 - JWT Validation and Attacks]], [[02 - Oathkeeper Rules]] |

> [!question] Verify against current documentation
> These rows describe the open-source v26.2.0 release, the latest when this book was written. A later release may change any of them. When you upgrade, rerun the verification script of each model you rely on; that is what the scripts are for.

## Which model to read

| If you are building or reviewing… | Read |
|---|---|
| Any login with passwords | [[01 - Threat Model - Password Authentication]] |
| Any browser app with a session | [[02 - Threat Model - Session Cookies]] |
| An application that receives OAuth tokens | [[03 - Threat Model - OAuth Clients]] |
| A single-page app holding tokens itself | [[04 - Threat Model - Public Single-Page Apps]], then [[14 - Threat Model - Token Storage in Browsers and Mobile]] |
| An iOS or Android app | [[05 - Threat Model - Mobile Apps]] |
| A single-page app with a server-side token holder | [[06 - Threat Model - Backend for Frontend]] |
| Services calling services | [[07 - Threat Model - Machine-to-Machine Services]], [[13 - Threat Model - API Keys and Service Accounts]] |
| Customer SSO with SAML | [[08 - Threat Model - Enterprise SAML Federation]] |
| Social or company sign-in with OIDC | [[09 - Threat Model - OIDC Federation]] |
| Login against Active Directory or OpenLDAP | [[10 - Threat Model - LDAP-Connected Enterprises]] |
| A product with customer organisations | [[11 - Threat Model - Multi-Tenant SaaS]] |
| Admin consoles, support tooling, break-glass access | [[12 - Threat Model - Privileged and Admin Users]] |
| Developer tools and pipelines | [[15 - Threat Model - CLI Tools and CI Pipelines]] |

Most real systems need two to four of these. The homelab capstone, for example, combines 01 (if passwords stay enabled), 02, 09 (GitHub sign-in), 12 and 15, and its own model is [[11 - Capstone Security Review and Threat Model]].

## How to read a model, and how to write one

**Reading.** Open the diagram next to part 4. For each vector, find the boundary it crosses on the diagram. Then read its controls and ask two questions: on which side of the boundary does this run, and what happens when it fails? Then read part 8 and decide whether each residual risk is acceptable *for your system*, which can differ from the system in the model. Finally, read the verification output: it tells you which claims were measured on the version you will run.

**Writing your own.** The steps are the four questions from Module 01, in the order the file is laid out:

1. Draw the data flow diagram with boundaries and number every flow that crosses one.
2. List assets and actors, specifically.
3. Walk every crossing flow with STRIDE and write each real threat as a vector with steps.
4. Rate it, give it controls with an enforcement point and a test, a detection signal and a residual risk.
5. Write a script that checks the product-behaviour claims, run it twice, and paste the output.
6. Run the linter below, fix what it finds, and put the model where the team will see it at the next design change.

## Hands-on: linting a threat model

A threat model has internal references that rot easily: a vector names a boundary that was renamed, a new vector gets no control, nobody writes a detection signal for the boring ones. `demos/08-threat-models/00-how-threat-models-work/tmlint.py` (Python standard library, about 140 lines) parses a model file and checks:

- the system section, the eight numbered parts in order, and a `Verifying` section are present;
- parts 1, 3 and 4 define IDs; every vector names at least one boundary defined in part 3 and has valid STRIDE letters;
- every vector is mentioned in parts 5, 6 and 7, with ranges such as "T1 to T3" expanded;
- part 8 is not empty.

It warns, without failing, about assets no vector attacks (when part 4 has an Assets column), boundaries no vector crosses, a missing review checklist or Ory section, and a model with no repudiation threat at all. With `--matrix` it prints which STRIDE letters each boundary has at least one vector for, which shows the questions nobody asked.

The core of the cross-reference check:

```python
for part in ("5. Impact", "6. Controls", "7. Detection signals"):
    missing = [t for t in vectors if t not in mentioned(sec[part])]
    if missing:
        errors.append("part %s never mentions %s" % (part[0], ", ".join(missing)))
```

`run.sh` lints the two models written alongside this guide and `sample-weak-model.md`, a deliberately weak model in the style of the red-team exercise at the end of [[11 - Trust Boundaries and Threat Modeling Basics]] ("use a WAF" as the control for everything).

**First run, on the drafts.** The first time it ran, before the drafts of models 01 and 02 were final, it failed both. An excerpt of `output-first-draft.txt` in the demo folder (captured 2026-11-29, Python 3.13; the STRIDE matrices are left out):

```text
01 - Threat Model - Password Authentication.md: FAIL
  error:   part 7 never mentions T5, T7
  warning: no repudiation (R) vector anywhere
...
02 - Threat Model - Session Cookies.md: FAIL
  error:   part 7 never mentions T2, T6, T7, T8, T10, T11
  warning: assets never attacked in part 4: A3
```

The drafts had controls for every vector but no way to notice six of the session attacks happening, and nothing that attacked the cookie secret. The final models add detection signals D11 and D12 to model 01 and D8 to D13 to model 02, tag the admin-API vector in model 01 with repudiation (nothing records who called it), and extend model 02's database vector to the cookie secret.

**Final run.** Output (captured 2026-11-29, Python 3.13):

```text
01 - Threat Model - Password Authentication.md: OK
  STRIDE coverage by boundary (letters with at least one vector):
    B1   S . . I D E
    B2   S . . I . .
    B3   S . . I . .
    B4   S . . . D .
    B5   S . . . . .
    B6   . . R I . E
02 - Threat Model - Session Cookies.md: OK
  STRIDE coverage by boundary (letters with at least one vector):
    B1   S . . I . .
    B2   S T . I . E
    B3   S . R I . E
    B4   . . . I . .
    B5   S . . I . .
    B6   . . . . D E
    B7   S . R . . .
exit status: 0
sample-weak-model.md: FAIL
  error:   T2 has no valid STRIDE tag ('')
  error:   T3 uses B9, which part 3 does not define
  error:   part 6 never mentions T4
  error:   part 8 is empty or nearly empty
  warning: no '## How it looks in Ory'
  warning: no '## Security review checklist'
  warning: assets never attacked in part 4: A3
  warning: boundaries with no attack vector: B2
  warning: no repudiation (R) vector anywhere
exit status: 1
```

### Reading the output

- **Both final models pass**, and the exit status is 0, so the script can run in CI on every change to a model.
- **The matrices are prompts, not scores.** In model 01, boundary B5 (Kratos to email) has only spoofing: nobody asked whether Mallory could tamper with or flood recovery emails. A flood of recovery mails is a real denial-of-service against Asha's inbox, and [[06 - Recovery and Verification]] discusses it; the model leaves it to that chapter. Model 01 has no tampering vector anywhere, which fits a password login (the password is either right or wrong), but the empty column is the place to look first when the system changes.
- **The weak sample fails four ways** that a human reviewer often misses: a vector with no STRIDE category, a vector crossing a boundary that does not exist in the diagram (B9, probably renamed), a vector with no control, and "None." as the residual risk. The warnings add that the admin API (A3) is listed as an asset but nothing attacks it, and that the gateway-to-dashboard boundary (B2) has no threats, which in a real system is where header spoofing lives.
- **What the linter cannot check** is whether the threats are the right ones. It enforces the format's bookkeeping so that review time goes to the substance. Two runs gave identical output; the script has no randomness.

## How it looks in Ory

Every model in this module has the same Ory skeleton under it, because every Ory service splits its API across ports so that a boundary can sit between them ([[11 - Trust Boundaries and Threat Modeling Basics#How it looks in Ory]]): Kratos public 4433 and admin 4434, Hydra public 4444 and admin 4445, Keto read 4466 and write 4467, Oathkeeper proxy 4455 and API 4456. The privileged side of each has no authentication of its own in open source, which is why "the admin API is reachable" appears as a vector in nearly every model, and why its control is always a network control. The verification scripts bind `127.0.0.1` ports between 22100 and 23199, each model its own block (see its `run.sh`), and most use the Kratos and Hydra binaries built by `demos/build-ory.sh`.

Ory Network and the Ory Enterprise License (OEL, Ory's paid licence for self-hosted builds) add features that change some models: Ory Network applies its own rate limits ([[05 - Passwords Done Right]]), and both offer B2B organizations in Kratos ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]). The models assume open source and say so wherever the answer differs.

## In the homelab

The capstone's security review is written in this format ([[11 - Capstone Security Review and Threat Model]]), so everything here is practice for it. Two homelab facts recur across the models and are worth knowing before you read them. Public names reach the cluster through the Cloudflare tunnel, so Cloudflare terminates TLS and sees passwords and cookies, a transfer every model records as a residual risk. And LAN clients reach Envoy Gateway directly, so every control placed "at the edge" must exist on the LAN path as well as on the tunnel path. Which models apply, and which residual risks you accept, are your decisions when you write the capstone model.

## When to write a full model

| Situation | What to produce |
|---|---|
| A new system or a major redesign | A full model in this layout, with a verification script |
| A system that matches one of the fifteen | Copy the model, change the diagram and assets to match, delete what does not apply, rerun its script |
| A change that adds one flow across a boundary | A new row in parts 3 to 8 of the existing model, and a lint run |
| An Ory upgrade | Rerun every verification script you rely on; update the baseline rows that changed |
| An incident | Find the vector in the model; if none exists, add it, with the detection signal that would have caught it |

## Key takeaways

- Every model in this module has the same sections: the system, eight numbered parts, a captured verification, the Ory mapping, the homelab, a review checklist and the standard ending.
- IDs (A, B, F, T, C, D, R) let you follow one attack from the diagram through impact, controls and detection to the risk that remains.
- Ratings are for a first deployment with defaults, which shows what each control buys.
- A short list of verified Ory v26.2.0 behaviours (unauthenticated admin APIs, no rate limiting, missing idle timeout, Hydra's PKCE and logout gaps, Oathkeeper's opt-in checks) shapes most models.
- A linter catches broken bookkeeping, and it found real gaps in this module's own drafts: detection is the part that gets skipped.
- A model is finished when its product claims are measured and its residual risks have an owner, not when the table is full.

## Common misconceptions

- **"A threat model is a list of vulnerabilities."** It is a list of ways assets can be harmed at specific boundaries, each with a response. Vulnerabilities are what you look for in the places it points to.
- **"If every vector has a control, the model is done."** The drafts of this module had that and still lacked detection for eight vectors. A control that fails silently needs a signal.
- **"Ratings are objective."** They are judgements for a stated baseline. Change the baseline (a rate limiter in front, a mandatory second factor) and the ratings change.
- **"One model per system is enough."** Real systems combine several of the fifteen; the capstone needs at least four.
- **"The product's documentation tells you its behaviour."** For Ory, the documentation describes the hosted product; the models verify the open-source release instead.

## Self-check questions

1. In which section would you look for "who accepted this risk", and what is a red flag there?
2. What does `B2, B3; I, then S` in a vector's tag mean?
3. Why are likelihood ratings given for a first deployment with defaults?
4. What did the linter find in the first drafts of models 01 and 02, and what kind of omission was it?
5. A model's vector T4 names boundary B9, but part 3 defines only B1 to B6. What probably happened, and why does it matter?
6. Which Ory behaviour appears in the baseline for both Kratos and Hydra, and what kind of control addresses it?

> [!success]- Answers
> 1. Part 8, residual risks. An empty section, or "None", is the red flag: every real design leaves something, and an empty section means nobody wrote it down.
> 2. The vector crosses boundaries B2 and B3; its first effect is information disclosure, which then enables spoofing (for example, a token leaks and is then replayed).
> 3. Because that is what a team gets from a quickstart, and it makes the value of each control visible. A model rated against an imagined hardened deployment hides the default weaknesses the controls are there to fix.
> 4. Missing detection signals: part 7 never mentioned two vectors in model 01 and six in model 02, and one asset in model 02 was never attacked. Controls existed, but nothing would show the attack happening; that is the most commonly skipped part.
> 5. The boundary was probably renamed or removed from the diagram after the vector was written. It matters because the vector's controls are supposed to sit on that boundary; if the boundary is gone or different, the control may be in the wrong place or missing.
> 6. The admin API has no authentication of its own (Kratos 4434, Hydra 4445). The control is a network control: no route, a separate ClusterIP Service and a NetworkPolicy, with operator access through `kubectl port-forward`.

## Exercises

1. Run `tmlint.py --matrix` on every model in this folder. For one empty cell in one matrix, write the vector that would fill it, or a sentence explaining why none exists.
2. Copy model 02 and adapt it to an app you run that has its own session cookie (not Kratos). Rerun the linter after each part.
3. Extend `tmlint.py` to check that every control row names an enforcement point, and that every vector's assets exist in part 1.
4. Add the linter to a pre-commit hook or CI job for your notes repository, so that a model with a broken reference cannot be merged.

## What changed in your mental model?

Before: a threat model is a document a security person writes once, in whatever shape suits them. After: it is a structured, cross-referenced artefact in a fixed layout, where every attack can be traced from the diagram to an owner of the risk that remains, product claims are measured on the version you run, and a linter keeps the bookkeeping honest so that reviews can focus on whether the threats are the right ones.

## Can you explain this to a teammate?

In two minutes, explain to a teammate who has never seen this module how to read one model: where to start, how to follow a vector to its controls and detection, what the ratings assume, and what the verification section proves. Use the linter's first-draft output to show why detection signals are the part people skip.

## Red-team this design

> A team keeps its threat model in a wiki page. It lists "Threats" (SQL injection, XSS, CSRF, DDoS, insider threat) and "Mitigations" (WAF, input validation, MFA, monitoring). There is no diagram "because the architecture changes too often". Residual risks: "None identified." The page was written before the team adopted Hydra and has not been updated. The security team signs it off once a year.

What can go wrong?

> [!success]- Discussion
> - **No diagram, no boundaries:** threats cannot be placed, so nobody can tell where a control must run or which route avoids it. Changing architecture is the reason to keep a diagram, not to skip it.
> - **Generic threats:** vulnerability classes instead of attacks on this system's assets. Hydra-specific vectors (unenforced PKCE, an unauthenticated admin API, logout that revokes no tokens) are absent.
> - **Mitigations not tied to threats or boundaries:** "monitoring" and "WAF" cannot be tested, and nothing says which threat each one addresses.
> - **No detection signals:** nobody knows what an attack would look like in the logs.
> - **"None identified" residual risks:** a red flag; it means nobody looked.
> - **Stale and annual:** the model predates Hydra, and once-a-year sign-off ignores every boundary-crossing change in between. Keep it next to the code, lint it in CI, and update it with each change that adds a flow.

## Common interview and system-design question

*"How do you keep threat models useful over time?"* A strong answer gives them a fixed structure (system and diagram, assets, actors, boundaries, vectors, impact, controls, detection, residual risks), uses IDs so every threat traces to a control, a signal and an owner, and turns controls into tests. It keeps the model next to the code, updates it with every change that adds a boundary-crossing flow, verifies product behaviour on the deployed version instead of trusting documentation, and automates the bookkeeping (a linter in CI). It treats incidents as feedback: each one either maps to an existing vector, which means a control failed, or adds a new one.

## What to build next

Run exercise 1 across the whole folder as you read the module; the empty cells are good discussion material. Then read the first model, [[01 - Threat Model - Password Authentication]], with its diagram open next to part 4.

**Next:** [[01 - Threat Model - Password Authentication]]
