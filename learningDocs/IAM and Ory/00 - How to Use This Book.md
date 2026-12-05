#iam-ory

# How to use this book

> [!abstract] What you will learn
> - How the book is organised and which path through it fits your goal.
> - The conventions every chapter uses: example domains and people, callout types, how diagrams and HTTP messages are written, how versions and sources are handled.
> - What you need installed, and where the full environment setup lives.
> - How to study this material so it sticks, and the safety rules for the attack labs.

## Who this is for

You are a software engineer. You can read Go and Python, you know what an HTTP request looks like, you have run containers and `kubectl`, and you have probably added a "Login with Google" button by following a tutorial. You have never had to explain *why* that button works, what the browser sends at each step, what the server must check, or what happens when one of those checks is skipped.

Identity is the part of a system where small misunderstandings become breaches. "We validate the JWT" can mean anything from "we check the signature, issuer, audience and expiry against a pinned key set" to "we base64-decode the middle part and read the email". Both teams would say the same sentence in a design review. This book exists to make you the person in that review who knows the difference and can show it with a packet capture.

## How the book is organised

The book has ten modules plus this chapter and a glossary. The root [[IAM and Ory/_landing|landing page]] has the full table of contents, a dependency map and a time estimate per module.

| Module | What it gives you |
|---|---|
| 01 IAM Foundations | The vocabulary and mental models everything else rests on: identity, authentication, authorization, factors, passwords, MFA, passkeys, a cryptography primer, the roles in federation, SSO, threat modeling |
| 02 Web Security and Sessions | How browsers and servers keep you logged in: HTTP, origins, cookies, sessions, CORS, CSRF, XSS, tokens versus sessions, JWTs in depth, API keys |
| 03 Protocols | Federation and SSO, OAuth 2.0, OpenID Connect, modern OAuth extensions, SAML 2.0, LDAP and directories, SCIM and lifecycle, workload identity |
| 04 Ory Stack | Kratos, Hydra, Keto, Oathkeeper, Polis, one by one and together |
| 05 Architecture Patterns | Twelve reference architectures with trust boundaries, request flows and review checklists |
| 06 Hands-On Labs | Twenty labs, each run for real before being written up |
| 07 Debugging and Operations | DevTools, token inspection, redirect tracing, Ory logs, Kubernetes operations, observability, incident response |
| 08 Security Threat Models | Fifteen threat models in one consistent format |
| 09 Reference and Cheatsheets | Lookup tables, an RFC index, India-specific context, an interview question bank |
| 10 Capstone | Putting every user-facing tool and API in the homelab behind Ory |

Labs live in Module 06 so they can be found in one place, but you should not read Module 06 on its own. Every chapter that has a lab links to it at the point where you should stop reading and do it.

### The chapter skeleton

Every chapter follows the same shape, so you always know where to look:

1. **What you will learn**, in a box at the top.
2. **The problem**: what breaks, or what is impossible, without the thing the chapter teaches.
3. **The mental model**: a picture you can hold in your head before any specification detail.
4. **The mechanics**: actors, messages, headers, payloads, what each party stores, trusts and verifies.
5. **How it looks in Ory**, where Ory is involved.
6. **Hands-on**: commands and code, with output captured from a real run.
7. **Security notes** and **debugging**.
8. **When to use it, and when not to.**
9. The closing sections: key takeaways, common misconceptions, self-check questions with hidden answers, exercises, what changed in your mental model, a teammate explanation challenge, a red-team exercise, a common interview or system-design question, what to build next, and a link to the next chapter.

## Paths through the book

The [[IAM and Ory/_landing#How to read this book|landing page]] describes three paths: the full path, a homelab-first path that gets Ory in front of your own tools quickly, and a reference path. If you are unsure, take the full path. Modules 01 and 02 feel slow, but later modules get faster because of them. Readers who skip them tend to come back after their first redirect loop.

## Conventions

### Example domains

Every example uses the same four hostnames, so you can follow a request across chapters without re-learning the cast:

| Hostname | Plays the role of |
|---|---|
| `app.example.com` | The web application the user is trying to use |
| `auth.example.com` | The identity layer you run: Ory Kratos and Ory Hydra in later modules |
| `api.example.com` | An API the application calls |
| `idp.example.com` | Someone else's identity provider: a company's Okta, Entra ID or Keycloak |

Two hostnames under `example.com` are the *same site* but different *origins*. That distinction drives cookie and CSRF behaviour, and Module 02 spends a chapter on it. When an example needs a truly different site, it uses `partner.example.net` or `evil.example`.

The capstone (Module 10) uses the homelab's real hostnames under `sanskararora.in`.

### Example people

| Name | Role |
|---|---|
| Asha (`asha@example.com`) | An ordinary user |
| Ravi (`ravi@example.com`) | An administrator |
| Mallory | The attacker. She can run her own website, send emails and links, sit on the same Wi-Fi, and buy leaked password lists. Unless a chapter says so, she cannot break TLS or read the server's memory. |

### Callouts

Callouts mark text that needs a particular kind of attention:

> [!danger] Production-critical
> Getting this wrong causes a security incident or an outage. Never skim these.

> [!warning] Trap
> A mistake that is easy to make and hard to notice.

> [!info] Standard versus implementation
> Says whether a behaviour comes from a standard (with the RFC or specification section) or from one product, library or browser. Products often add features or defaults that the standard does not require. Mixing the two up is how teams end up depending on behaviour that changes in the next release.

> [!question] Verify against current documentation
> Behaviour that varies by version or has been changing recently. Check it against the version you run.

> [!example] Worked example
> A concrete walk-through with real values.

> [!tip] Tip
> A shortcut or habit that saves time.

### HTTP messages

HTTP requests and responses are written the way they travel, with only the headers that matter for the point being made:

```http
GET /oauth2/auth?response_type=code&client_id=app&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback HTTP/1.1
Host: auth.example.com
Cookie: ory_kratos_session=MTc5...
```

Long query strings are sometimes broken across lines with the parameters listed separately so you can read them. On the wire they are a single line. Tokens and other long values are shortened with `...`. When a full value matters, for example to decode it, the full value is shown.

### Diagrams

Sequence diagrams use Mermaid. Read them top to bottom. Each arrow is one message, and the participants across the top are the actors. A solid arrow is a request, a dashed arrow is a response, and a note spans the actors it applies to:

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as app.example.com
    B->>A: GET /dashboard
    A-->>B: 302 Location: https://auth.example.com/login
    Note over B,A: The browser follows the redirect on its own
```

Architecture diagrams draw trust boundaries as labelled boxes. Anything crossing a boundary line is something a component must verify, not assume.

### Versions

The book is pinned to Ory v26.2.0, the latest open-source release when it was written. The root [[IAM and Ory/_landing#Versions this book targets|landing page]] lists every pinned version and how each was checked. Configuration keys and defaults quoted in the text come from Ory's source code at the `v26.2.0` tag, because Ory's documentation website describes the current hosted product and is not versioned per release.

### Output: measured, captured, illustrative

- **Captured**: output pasted from a real run while writing. Labs and most hands-on sections are captured, with the date and environment stated. Captures are dated from 2026-11-28 (Module 01) to 2026-12-03 (the later labs and the capstone), most of them 2026-11-29, and each block states its own date.
- **Measured**: numbers from a benchmark on a stated machine. Treat them as orders of magnitude, not as targets.
- **Illustrative**: an example shaped like the real thing but not taken from a run, for example a message structure copied from a specification. Illustrative output is always labelled.

### Tags

The first line of each chapter carries at most three tags: `#iam-ory`, then exactly one module tag (`#foundations`, `#web-security`, `#protocols`, `#ory-stack`, `#patterns`, `#labs`, `#ops`, `#threat-models`, `#reference` or `#capstone`), then optionally one Ory component tag (`#kratos`, `#hydra`, `#keto`, `#oathkeeper` or `#polis`) for the component the chapter uses most. Topics, protocols and RFCs are never tags; search the text or the [[Glossary]] for those.

### Sources

Every non-trivial claim links to its source: RFCs, OpenID Foundation and OASIS specifications, W3C recommendations, NIST and OWASP publications, Ory's documentation and Ory's source code. Blog posts are used only when no primary source exists, and the text then says so. If something could not be verified, the text says that too.

## What you need

The full setup is in [[Lab 00 - Environment Setup]]. In short:

- Docker with Compose, `kubectl` and Helm.
- k3d, a small Kubernetes distribution (k3s) that runs inside Docker. Labs use it because it is light and can be switched off when you are not studying: `k3d cluster stop iam-lab` frees its CPU and memory, and `k3d cluster start iam-lab` brings it back with its state.
- Go and Python 3.
- `curl`, `jq`, `openssl`, and a Chromium-based browser or Firefox with DevTools.

Module 01 needs only Go, Python, `curl` and `openssl`. Module 02 adds the Ory binaries and headless Chrome. Containers come in from Module 03, and a Kubernetes cluster only where the topic is Kubernetes itself (workload identity, running Ory on Kubernetes, and the capstone).

Rootless Podman works in place of Docker through its Docker-compatible socket. Set `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` and the plain `docker` and `docker compose` commands in every script reach Podman. Rootless engines publish only ports 1024 and above, so every demo binds `127.0.0.1` on a high port.

### Runnable code

Every captured example has its code under `demos/` next to the book: one folder per module (`demos/03-protocols/`, `demos/06-labs/`, `demos/10-capstone/` and so on), one subfolder per chapter or lab, each with its source, run script, configuration and the captured output the chapter quotes. `demos/README.md` is the index: every folder with its chapter, what it shows, what it needs and the command that runs it. Each module's landing page names its folder (Module 09 has none).

The Ory binaries are built, not downloaded: `demos/build-ory.sh` clones Kratos, Hydra, Keto and Oathkeeper at the `v26.2.0` tag, builds each with SQLite support and the release version stamped in, and puts them in `demos/bin/`. Scripts find them through `${ORY_BIN:-../../bin}`, so set `ORY_BIN` to a directory of your own to use binaries from elsewhere. Some labs run Keto and Oathkeeper from the `oryd/keto:v26.2.0` and `oryd/oathkeeper:v26.2.0` images instead. Polis, PostgreSQL, Keycloak (as an image or a checksum-verified download) and the Ory reference UI are pinned in each script.

## How to study this

- **Do the labs.** Reading a sequence diagram and watching the redirects in DevTools are different experiences, and the second one is what you will rely on at 2 a.m. during an incident.
- **Answer self-check questions before opening the answer.** The answers are in collapsed callouts so you can test recall first.
- **Do the teammate challenge out loud.** If you cannot explain a flow in two minutes without notes, you know it less well than you think.
- **Take the red-team exercises seriously.** Most of the skill in IAM is spotting the missing check. The exercises train exactly that.
- **Keep a log of your own misconceptions.** Each chapter lists common ones. Mark the ones you held. They are the parts of your old mental model that need the most attention.

## Safety rules for the attack material

Module 02, Lab 16 and the threat models demonstrate real attacks: CSRF, session fixation, token theft and replay, open redirects, JWT forgery.

> [!danger] Only against systems you own
> Run attack labs only against the local lab environment or systems you own and are authorised to test. The techniques are standard and widely documented, but using them against someone else's system without permission is illegal in most jurisdictions, including under India's Information Technology Act, 2000.

> [!danger] Never paste real tokens into websites
> A session cookie, an access token or a refresh token *is* the user's login for as long as it is valid. Pasting one into an online JWT decoder hands it to a third party. The book uses local tools for every decoding task, and Module 07 shows how to inspect tokens safely.

## Key takeaways

- Each chapter has the same skeleton. The closing sections are where you test yourself.
- Four example hostnames, three example people. Same-site but cross-origin is deliberate.
- Callouts separate production-critical warnings, traps, standard-versus-implementation notes and version-sensitive behaviour.
- Everything is pinned to Ory v26.2.0 and sourced. Output is labelled captured, measured or illustrative.

## Common misconceptions about learning IAM

- **"I can learn this from a library's README."** A library hides the protocol. That is fine until something fails, and then you need to know which of a dozen checks failed and why. This book teaches the protocol first and the library second.
- **"Security is mostly cryptography."** Most identity breaches involve no broken cryptography. They come from a missing check, a confused role, an over-broad cookie or a redirect that goes somewhere it should not. The cryptography primer in Module 01 is deliberately short; the chapters on mechanics are long.
- **"Using a well-known product makes us secure."** Mature products implement the protocols with care, but even they ship defaults and gaps you must configure around: later chapters show several in Ory v26.2.0, such as PKCE not being enforced by default in Hydra. And your integration can still be insecure: skipping a check on your side, trusting the wrong claim, or exposing an admin API. Most of this book is about the parts the product cannot do for you.

## Self-check

1. Why are `app.example.com` and `auth.example.com` a deliberate choice for the examples?
2. What is the difference between captured and illustrative output?
3. Why does the book read Ory's source code at the `v26.2.0` tag instead of relying only on Ory's documentation website?

> [!success]- Answers
> 1. They are the same site (same registrable domain, `example.com`) but different origins. Cookies, CSRF defences and CORS behave differently across those two boundaries, and the examples need to show that.
> 2. Captured output was pasted from a real run while writing. Illustrative output has the right shape but was not produced by a run, for example a structure copied from a specification. Illustrative output is always labelled.
> 3. The documentation website describes the current hosted product and is not versioned. The source at the tag is what you actually run when you deploy v26.2.0.

## Before you start

- [ ] Go and Python 3 installed.
- [ ] A browser whose DevTools you can open (F12).
- [ ] An Obsidian vault or the published site open on the [[IAM and Ory/_landing|table of contents]].
- [ ] A text file for your own misconception log.

**Next:** [[01 - What Is Identity]]
