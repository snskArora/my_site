#iam-ory #foundations

# Trust boundaries and threat modeling basics

> [!abstract] What you will learn
> - What a trust boundary is, and where they are in every identity system, including the ones nobody draws.
> - The vocabulary of a threat model: assets, actors, entry points, threats, vulnerabilities, risk, controls, detection signals and residual risk.
> - The four questions of threat modeling, and what each one produces.
> - How to draw a data flow diagram that shows trust boundaries, and how to apply STRIDE to every flow that crosses one.
> - How to rate threats and choose a response: mitigate, eliminate, transfer or accept.
> - A small tool that finds boundary crossings in a diagram and generates the STRIDE questions for each, run on the homelab's planned login wall for vmui.
> - The eight-part format that every threat model in Module 08 uses, and how to read one.

## The problem

Remember the red-team exercise at the end of [[02 - Authentication, Authorization and Auditing]]: a gateway checks the session cookie and adds an `X-User-Id` header, and the services behind it trust that header. The design looked sensible. Every component did its job. The flaw was not in any component. It was an *assumption between* components: that only the gateway could reach the services. Anyone who could send a request to a service by another route could claim to be any user.

Generic security checklists do not catch this kind of flaw. "Use HTTPS", "validate input" and "enable MFA" were all true of that design. What catches it is asking, systematically, at every place where one part of a system receives something from another: *what does this side assume about that side, and what enforces the assumption?*

That question is the core of threat modeling, and the places where it matters most are called **trust boundaries**. In identity systems, nearly every serious vulnerability is a broken assumption at a trust boundary: a header trusted from the wrong network, a token accepted from the wrong issuer, a redirect accepted to the wrong host, an admin API reachable from the wrong place, an attribute trusted from a provider that never verified it. This chapter teaches the method you will use for the rest of the book to find those assumptions before an attacker does, and the format of the fifteen threat models in Module 08.

## The mental model: borders and customs

Think of a system as a set of countries.

- Inside one country, people share the same laws and trust each other to a similar degree. That is a **trust zone**: components that run with the same privileges, are operated by the same party and would be compromised together.
- Between countries there are **borders**. Anything crossing a border goes through **customs**, which checks documents and contents because the other country's rules may differ. That is a **trust boundary**, and the checks are your **controls**: authentication, validation, authorization, encryption.
- **Smuggling routes** are paths across the border that avoid customs: a pod that can reach a service directly, a LAN address that skips the gateway, an admin port left reachable. Most real attacks on identity systems use a smuggling route, not a frontal assault on the customs post.
- **What the country protects** (its treasury, its citizens' records) are the **assets**. **Who might try to cross illegally**, and with what resources, are the **threat actors**.

The question this model forces is never "is component X secure?". It is "for each border: who is on the other side, what do they send, what do we check, and what is the route that avoids the check?"

## Definitions

| Term | Plain definition | Identity example |
|---|---|---|
| **Asset** | Something of value that an attacker wants, or that you must keep available | Session cookies, signing keys, the identity database, the admin API, the ability to log in at all |
| **Actor** | Anyone or anything that interacts with the system, legitimate or not | Users, admins, services, the upstream IdP |
| **Threat actor** | An actor with harmful intent, described by position and capability | An anonymous internet attacker; Mallory, a logged-in user; a compromised pod; a device on your LAN |
| **Entry point** | A place where an actor can send input into the system | The login form, the token endpoint, an admin port, a webhook receiver |
| **Trust zone** | A set of components that share the same level of trust | The identity namespace in the cluster; Cloudflare's edge; the user's browser |
| **Trust boundary** | A line between zones where the level of trust changes, so anything crossing it must be checked | Browser to gateway; gateway to app; app to IdP; your IdP to GitHub |
| **Threat** | Something that could go wrong: a way an asset could be harmed | "Someone reaches vmui without logging in" |
| **Vulnerability** | A specific weakness that makes a threat possible | "vmui's Service is reachable from the LAN without passing the gateway" |
| **Risk** | How much a threat matters: roughly likelihood combined with impact | High: easy to do, and exposes all metrics |
| **Control** | A measure that reduces the likelihood or impact of a threat | A NetworkPolicy that only lets the gateway reach vmui |
| **Detection signal** | Evidence that a threat is being attempted or has happened | Requests in vmui's log that did not come from the gateway |
| **Residual risk** | What remains after the controls, stated and accepted by someone | "A compromised gateway pod could still reach vmui" |

The difference between a *threat* and a *vulnerability* matters in reviews. A threat is a possibility ("credential stuffing against the login form"). A vulnerability is a fact about your system that makes it work ("there is no rate limit in front of Kratos"). Threat modeling starts from threats so that you look for vulnerabilities in the places that matter, instead of collecting every weakness you can think of.

## Where the trust boundaries are in identity systems

Some boundaries are obvious, like the internet edge. The dangerous ones are the boundaries nobody draws because the components "are all ours". Here are the boundaries that every system in this book has, with the assumption that typically breaks at each.

| Boundary | What crosses it | The assumption that breaks | Typical bug |
|---|---|---|---|
| Internet to your edge | Every request | "Requests come from browsers" | Credential stuffing, scripted signups, floods |
| Browser to anything | Cookies, tokens, form posts, redirects | "The browser sends what we gave it" | Tampered parameters, injected codes, CSRF ([[06 - CSRF]]) |
| Third-party edge (CDN, tunnel) to you | Decrypted traffic | "Nobody between the user and us sees the cookie" | Session cookies visible to the provider and in its logs |
| Gateway or proxy to backend | The request plus identity headers | "Only the gateway can reach the backend" | Header spoofing by anyone with another route in |
| App to your IdP | Redirects (front channel); code exchange (back channel) | "Responses are for requests we made" | Code or assertion injection, open redirects ([[05 - state, nonce and PKCE - Who Protects Against What]]) |
| Your IdP to an upstream IdP | Assertions, profile data | "The upstream's attributes are verified and stable" | Account takeover through unverified or mutable email ([[09 - Identity Providers and the Role Map]]) |
| Public API to admin API | Management calls | "The admin port is internal" | Admin API reachable from the network, with no authentication of its own |
| Service to database | Queries, credentials | "Only our service talks to the database" | Shared database credentials, a database reachable from other namespaces |
| Tenant to tenant | Data and permissions in a shared system | "Every query is scoped to the caller's tenant" | Cross-tenant access through a missing filter ([[11 - Threat Model - Multi-Tenant SaaS]]) |
| Operator to production | `kubectl`, the GitOps repository, CI | "Only trusted changes reach the cluster" | Whoever can merge to the Flux repository controls the cluster |

Two rules come out of this table.

1. **A boundary is where trust changes, not where the network changes.** Two pods in the same namespace can sit on either side of a boundary if one faces the internet and the other holds signing keys. A single process can contain a boundary if it parses untrusted input next to secrets.
2. **A zone is a claim, and claims need enforcement.** Drawing Kratos and its database in one "identity zone" claims that nothing else can reach the database. If no NetworkPolicy, firewall rule or credential makes that true, the diagram is wrong and the threat model built on it is wrong too.

> [!danger] Production-critical: Ory admin APIs have no authentication of their own
> In self-hosted Ory, the admin APIs are protected only by where you expose them. Anyone who can reach Kratos's admin API can create identities, change credentials and generate account recovery links for any user. Ory's production guide says: "Never expose the Ory Kratos Admin API to the internet unsecured. Always require authorization. A good practice is to not expose the Admin API at all to the public internet" ([Kratos production guide](https://www.ory.com/docs/kratos/guides/production)). Hydra's says: "The administrative port shouldn't be exposed to public internet traffic" ([Hydra production guide](https://www.ory.com/docs/hydra/self-hosted/production)). Keto's write API, which changes permissions, deserves the same treatment. The default ports in v26.2.0 are listed under [[#How it looks in Ory]] below.

## The four questions

The [Threat Modeling Manifesto](https://www.threatmodelingmanifesto.org/), written by a group of practitioners, defines threat modeling as "analyzing representations of a system to highlight concerns about security and privacy characteristics", organised around four questions:

1. What are we working on?
2. What can go wrong?
3. What are we going to do about it?
4. Did we do a good enough job?

The OWASP [Threat Modeling Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Threat_Modeling_Cheat_Sheet.html) turns them into four steps: system modeling, threat identification, response and mitigations, and review and validation. Each produces something concrete.

### 1. What are we working on? A data flow diagram

The standard answer is a **data flow diagram** (DFD) with five kinds of element:

| Element | Meaning | Drawn in this book as |
|---|---|---|
| **External entity** | Something outside your control that sends or receives data: a user, a browser, GitHub | A rounded box |
| **Process** | Code you run that handles data: Kratos, a gateway, an app | A rectangle |
| **Data store** | Where data rests: a database, a file, a cache, a log | A cylinder |
| **Data flow** | Data moving between two elements, labelled with what it carries | An arrow |
| **Trust boundary** | Where trust changes | A labelled box (subgraph) around a zone |

Keep the diagram at the level where boundaries are visible. A diagram with forty boxes hides the three borders that matter; a diagram with three boxes hides the smuggling route. The Manifesto lists "Perfect Representation" as an anti-pattern: "It is better to create multiple threat modeling representations because there is no single ideal view". In practice that means one overview and one detailed diagram per risky area.

### 2. What can go wrong? STRIDE

**STRIDE** is a mnemonic for six kinds of threat, originally developed at Microsoft. Each one is the violation of a security property. OWASP's table pairs them this way; the identity examples and controls are this book's.

| Threat | Violates | Identity examples | Typical controls |
|---|---|---|---|
| **S**poofing | Authentication | Credential stuffing; a stolen session cookie; a forged JWT; a spoofed `X-User-Id` header; a fake IdP | MFA and passkeys; signature checks with pinned keys; header stripping at the edge; mTLS between services |
| **T**ampering | Integrity | Editing a token's role claim; changing `redirect_uri`; altering a SAML assertion; modifying identity data through an unexpected path | Signatures; exact-match allowlists; server-side validation of every field |
| **R**epudiation | Accounting (non-repudiation) | An admin changes a user's MFA and nobody can prove who; a shared admin account | Audit events with actor and subject ([[02 - Authentication, Authorization and Auditing]]); append-only log storage; individual accounts |
| **I**nformation disclosure | Confidentiality | Tokens in URLs, logs or `Referer` headers; account enumeration from login errors; personal data inside readable JWTs | Short-lived tokens kept out of URLs; uniform error messages; minimal claims |
| **D**enial of service | Availability | Lockout policies abused to lock users out; the IdP down means every app is down; recovery emails used to flood an inbox; memory-hard hashing exhausting CPU | Rate limits; lockout that slows rather than locks; IdP redundancy; hashing parameters sized to capacity |
| **E**levation of privilege | Authorization | BOLA and BFLA ([[02 - Authentication, Authorization and Auditing]]); a user editing their own role; a confused deputy | Object-level checks; roles held where users cannot write them; least privilege for services |

> [!warning] Trap: storing roles where users can edit them
> A Kratos-specific case of elevation of privilege: Kratos identities have **traits**, which the user can change through the settings flow, and **metadata**, which they cannot. Ory's docs put it plainly: traits "can be updated by the identity owner", while metadata "can't be updated or modified by the identity owner. The only way to update the metadata is through the `/admin/identities` APIs" ([identity metadata and traits](https://www.ory.com/docs/kratos/manage-identities/managing-users-identities-metadata)). A `role` field in the traits schema is a role the user can grant themselves. Roles belong in `metadata_admin` (or `metadata_public` if the frontend needs to read them), or better, in Keto.

**Applying STRIDE.** The common practice is *STRIDE per element*: some categories make more sense for some kinds of element. Only processes can be elevated, data stores can be tampered with and read, and external entities can be impersonated or deny their actions. The convention used in this book:

| Element kind | Categories to ask about |
|---|---|
| External entity | S, R |
| Process | S, T, R, I, D, E |
| Data store | T, I, D (and R for audit logs) |
| Data flow | T, I, D |

Apply it with most care to every flow that **crosses a trust boundary**, asking the flow's questions and the receiving element's questions. The hands-on section automates exactly that.

**Other lenses.** STRIDE suits technical designs. OWASP suggests others when the scope needs them: *attack trees* when there is one high-value goal (shown below), *misuse and abuse cases* for valid workflows used in unintended ways (completing a recovery flow out of order, redeeming the same code twice), and *LINDDUN* for privacy threats such as linking a person's activity across apps. Identity systems hold personal data, which India's Digital Personal Data Protection Act, 2023 regulates; [[09 - India Context for Identity Systems]] covers what that means for your design, and LINDDUN is the lens for it.

#### Attack trees

An attack tree starts from an attacker's goal and breaks it into the alternative ways to reach it. Here is one for the homelab's most valuable goal from an attacker's point of view:

```mermaid
flowchart TD
    G["Goal: use your homelab tools as you"]
    G --> A["Get a valid Kratos session"]
    G --> B["Reach a tool without a session"]
    G --> C["Control the identity system itself"]
    A --> A1["Phish your GitHub login<br/>and your second factor"]
    A --> A2["Steal the session cookie:<br/>XSS, malware, logs, Cloudflare"]
    A --> A3["Abuse account recovery"]
    B --> B1["Direct route to the tool's Service<br/>from the LAN or another pod"]
    B --> B2["Spoof the identity header"]
    B --> B3["Policy enforcement point fails open"]
    C --> C1["Reach the Kratos admin API"]
    C --> C2["Read or change the Kratos database"]
    C --> C3["Merge a change into the Flux repository"]
```

The value of the tree is in seeing which control cuts several branches at once. A NetworkPolicy that lets only the gateway reach tools and only Kratos reach its database cuts B1, B2, C1 and C2 together. A passkey as the second factor cuts most of A1. Nothing in the identity stack cuts C3; that is a GitHub and CI problem, which [[15 - Threat Model - CLI Tools and CI Pipelines]] covers.

### 3. What are we going to do about it? Responses

Every threat gets one of four responses. OWASP lists them following Adam Shostack:

- **Mitigate:** take action to reduce likelihood or impact. Most threats get this.
- **Eliminate:** remove the feature or component. The strongest response when the feature is not needed: an admin API that is never exposed cannot be attacked through the network.
- **Transfer:** make another party responsible. OWASP adds a caution that applies directly to the Cloudflare tunnel: transfer "does not itself reduce the likelihood or harmful consequences of an event"; you still have to "document who owns the remaining controls and residual risk".
- **Accept:** do nothing, deliberately, and write down why.

Turn each mitigation into a testable requirement ("an unauthenticated request to `vmui.lab.sanskararora.in` returns a redirect to login, from both the LAN and the tunnel"), and write down each accepted risk with the reason. An untested mitigation is a hope.

**Rating.** To decide what to fix first, rate each threat's likelihood and impact as high, medium or low, and work from the high-high corner outwards. OWASP notes that a product of likelihood and impact is the theory, that both "can be challenging to calculate", and that it ignores how much work a fix takes. For a homelab or a small team, a three-by-three grid and an honest conversation beat a spreadsheet of scores.

### 4. Did we do a good enough job? Review

OWASP's review questions, condensed: does the diagram match the system as built? Has every identified threat got a response? Do the mitigations reduce risk to an acceptable level? Is the model written down where the people who need it can find it? Can each mitigation be tested, and is it? Revisit the model whenever a change adds a new flow across a boundary. The Manifesto's values include "continuous refinement over a single delivery".

## Hands-on: finding the boundary crossings in the vmui login wall

The capstone will put vmui (VictoriaMetrics's web UI) behind Kratos, using a policy enforcement point at the edge. Today the `victoria-metrics-single` chart serves vmui and the VictoriaMetrics HTTP API together at `metrics.lab.sanskararora.in` on the LAN, with no login; your monitoring README says it directly: "Anyone on the LAN can read metrics and logs." Which PEP, Oathkeeper or Envoy Gateway's own policy, is a capstone decision; the threat model is the same for both. Here is the planned design as a data flow diagram:

```mermaid
flowchart LR
    subgraph Z1["Internet: untrusted"]
        BR([Browser])
        GH([GitHub])
    end
    subgraph Z2["Cloudflare: third party, terminates TLS"]
        CF([Cloudflare edge])
    end
    subgraph Z6["Operator"]
        LT([Your laptop])
    end
    subgraph CL["Kubernetes cluster"]
        subgraph Z3["Edge zone"]
            GW[Envoy Gateway<br/>+ cloudflared]
            PEP[Policy enforcement point]
        end
        subgraph Z4["Identity zone"]
            KP[Kratos public API]
            KA[Kratos admin API]
            KD[(Kratos database)]
        end
        subgraph Z5["Apps zone"]
            VM[vmui]
            VS[(VictoriaMetrics storage)]
        end
    end
    BR -- "1 request + session cookie" --> CF
    CF -- "2 through the tunnel" --> GW
    GW -- "3 check request" --> PEP
    PEP -- "4 /sessions/whoami" --> KP
    KP -- "5 session lookup" --> KD
    PEP -- "6 allowed request + X-User" --> VM
    VM -- "7 query" --> VS
    BR -.->|"8 login (via the edge)"| KP
    KP -- "9 OAuth 2.0 + /user" --> GH
    LT -- "10 kubectl port-forward" --> KA
```

Flow 8 is dotted because, in reality, it travels through Cloudflare and the gateway like flow 1; it is drawn directly to keep the diagram readable. The diagram includes the Cloudflare tunnel because publishing vmui through it is the harder case and a choice the capstone may make. If vmui stays LAN-only, drop the Cloudflare zone and flows 1 and 2.

Either way, the LAN is an entry path of its own: names under `lab.sanskararora.in` resolve to MetalLB addresses on your home network, skipping Cloudflare entirely, and the threat table below has to cover it. There is also a second LAN name for the same service, `http://metrics.sunny`, which is plain HTTP. A `Secure` session cookie is never sent over plain HTTP, so on that name the login wall will either not work or tempt someone to weaken the cookie. Retiring the name or redirecting it to HTTPS is part of the design.

This Python script (standard library only) holds the same diagram as data, finds every flow that crosses from one zone to another, and prints the STRIDE questions for any flow you ask about, using the per-element convention above.

```python
"""List the trust-boundary crossings in a data flow diagram and the STRIDE questions for each."""
import sys

ZONES = {
    "internet": "untrusted: anyone on the internet",
    "cloudflare": "third party: Cloudflare's edge, which terminates TLS",
    "edge": "cluster edge: gateway and policy enforcement point",
    "identity": "identity: Kratos and its database",
    "apps": "applications: vmui and VictoriaMetrics",
    "operator": "your laptop, holding cluster credentials",
}

# name: (kind, zone); kind is external, process or store
ELEMENTS = {
    "browser": ("external", "internet"),
    "github": ("external", "internet"),
    "cloudflare-edge": ("external", "cloudflare"),
    "gateway": ("process", "edge"),
    "pep": ("process", "edge"),
    "kratos-public": ("process", "identity"),
    "kratos-admin": ("process", "identity"),
    "kratos-db": ("store", "identity"),
    "vmui": ("process", "apps"),
    "vm-storage": ("store", "apps"),
    "laptop": ("external", "operator"),
}

FLOWS = [
    ("browser", "cloudflare-edge", "HTTPS request carrying the Kratos session cookie"),
    ("cloudflare-edge", "gateway", "the same request, through the tunnel"),
    ("gateway", "pep", "authorization check: method, path, cookie"),
    ("pep", "kratos-public", "GET /sessions/whoami with the cookie"),
    ("kratos-public", "kratos-db", "session lookup"),
    ("pep", "vmui", "allowed request plus an X-User header"),
    ("vmui", "vm-storage", "metrics query"),
    ("browser", "kratos-public", "login: password, TOTP code, CSRF token (via the edge)"),
    ("kratos-public", "github", "OAuth 2.0 code exchange, then GET /user"),
    ("laptop", "kratos-admin", "admin API calls through kubectl port-forward"),
]

# STRIDE per element: which categories apply to the thing receiving the flow, and to the flow itself
PER_KIND = {"external": "SR", "process": "STRIDE", "store": "TID"}
PER_FLOW = "TID"

QUESTIONS = {
    ("flow", "T"): "Can anyone on the path alter '{data}'?",
    ("flow", "I"): "Who can read '{data}': on the wire, in logs, at intermediaries?",
    ("flow", "D"): "What breaks if this flow is flooded, slowed or cut?",
    ("process", "S"): "How does {dst} know the request really comes from {src}, and not from anyone who can reach it?",
    ("process", "T"): "Does {dst} validate everything in '{data}' rather than trusting it?",
    ("process", "R"): "Will {dst}'s logs show who did what, with enough detail to settle a dispute?",
    ("process", "I"): "Can {dst} leak secrets or personal data in errors, logs or responses?",
    ("process", "D"): "Can traffic arriving from {src} exhaust {dst}: CPU, memory, connections, lockouts?",
    ("process", "E"): "Can whoever sends through {src} make {dst} do something they are not allowed to do?",
    ("store", "T"): "Who apart from {src} can write to {dst}?",
    ("store", "I"): "Who can read {dst}, including backups and snapshots?",
    ("store", "D"): "What happens when {dst} is full, slow or down?",
    ("external", "S"): "How does {src} know it is talking to the real {dst}?",
    ("external", "R"): "Could {dst} later deny what it sent or received, and would we notice?",
}


def crossings():
    for i, (src, dst, data) in enumerate(FLOWS, 1):
        sz, dz = ELEMENTS[src][1], ELEMENTS[dst][1]
        yield i, src, dst, data, sz, dz, sz != dz


def summary():
    print("Flows (* = crosses a trust boundary)")
    n = 0
    for i, src, dst, data, sz, dz, crosses in crossings():
        kind = ELEMENTS[dst][0]
        letters = "".join(sorted(set(PER_FLOW + PER_KIND[kind]), key="STRIDE".index)) if crosses else "-"
        n += crosses
        print(f" {'*' if crosses else ' '}{i:>2} {src:>15} -> {dst:<15} {sz:>10} -> {dz:<10} {letters}")
    print(f"{n} of {len(FLOWS)} flows cross a boundary")


def detail(i):
    src, dst, data = FLOWS[i - 1]
    kind, dz = ELEMENTS[dst]
    sz = ELEMENTS[src][1]
    print(f"Flow {i}: {src} ({ZONES[sz]})")
    print(f"     -> {dst} ({ZONES[dz]})")
    print(f"     carrying: {data}")
    for letter in PER_FLOW:
        print(f"  [{letter}] flow: " + QUESTIONS[("flow", letter)].format(src=src, dst=dst, data=data))
    for letter in PER_KIND[kind]:
        print(f"  [{letter}] {kind} {dst}: " + QUESTIONS[(kind, letter)].format(src=src, dst=dst, data=data))


if len(sys.argv) > 1:
    for arg in sys.argv[1:]:
        detail(int(arg))
else:
    summary()
```

Run `python3 stride.py` for the summary, and `python3 stride.py 6 10` for the questions on two of the crossings.

> [!example] Captured: Python 3.13.5, 2026-11-28
> ```text
> Flows (* = crosses a trust boundary)
>  * 1         browser -> cloudflare-edge   internet -> cloudflare STRID
>  * 2 cloudflare-edge -> gateway         cloudflare -> edge       STRIDE
>    3         gateway -> pep                   edge -> edge       -
>  * 4             pep -> kratos-public         edge -> identity   STRIDE
>    5   kratos-public -> kratos-db         identity -> identity   -
>  * 6             pep -> vmui                  edge -> apps       STRIDE
>    7            vmui -> vm-storage            apps -> apps       -
>  * 8         browser -> kratos-public     internet -> identity   STRIDE
>  * 9   kratos-public -> github            identity -> internet   STRID
>  *10          laptop -> kratos-admin      operator -> identity   STRIDE
> 7 of 10 flows cross a boundary
> ```
> ```text
> Flow 6: pep (cluster edge: gateway and policy enforcement point)
>      -> vmui (applications: vmui and VictoriaMetrics)
>      carrying: allowed request plus an X-User header
>   [T] flow: Can anyone on the path alter 'allowed request plus an X-User header'?
>   [I] flow: Who can read 'allowed request plus an X-User header': on the wire, in logs, at intermediaries?
>   [D] flow: What breaks if this flow is flooded, slowed or cut?
>   [S] process vmui: How does vmui know the request really comes from pep, and not from anyone who can reach it?
>   [T] process vmui: Does vmui validate everything in 'allowed request plus an X-User header' rather than trusting it?
>   [R] process vmui: Will vmui's logs show who did what, with enough detail to settle a dispute?
>   [I] process vmui: Can vmui leak secrets or personal data in errors, logs or responses?
>   [D] process vmui: Can traffic arriving from pep exhaust vmui: CPU, memory, connections, lockouts?
>   [E] process vmui: Can whoever sends through pep make vmui do something they are not allowed to do?
> Flow 10: laptop (your laptop, holding cluster credentials)
>      -> kratos-admin (identity: Kratos and its database)
>      carrying: admin API calls through kubectl port-forward
>   [T] flow: Can anyone on the path alter 'admin API calls through kubectl port-forward'?
>   [I] flow: Who can read 'admin API calls through kubectl port-forward': on the wire, in logs, at intermediaries?
>   [D] flow: What breaks if this flow is flooded, slowed or cut?
>   [S] process kratos-admin: How does kratos-admin know the request really comes from laptop, and not from anyone who can reach it?
>   [T] process kratos-admin: Does kratos-admin validate everything in 'admin API calls through kubectl port-forward' rather than trusting it?
>   [R] process kratos-admin: Will kratos-admin's logs show who did what, with enough detail to settle a dispute?
>   [I] process kratos-admin: Can kratos-admin leak secrets or personal data in errors, logs or responses?
>   [D] process kratos-admin: Can traffic arriving from laptop exhaust kratos-admin: CPU, memory, connections, lockouts?
>   [E] process kratos-admin: Can whoever sends through laptop make kratos-admin do something they are not allowed to do?
> ```

Reading the output:

- **Seven of ten flows cross a boundary.** The three that do not (gateway to PEP, Kratos to its database, vmui to its storage) are inside a zone *only if the zone is enforced*. If any pod in the cluster can open a connection to the Kratos database, flow 5 is not internal at all, and the real diagram has an extra arrow from "anything in the cluster" to the database.
- **Flow 6's spoofing question is the most important line in the output:** "How does vmui know the request really comes from pep, and not from anyone who can reach it?" vmui has no authentication of its own, so the honest answer is "it doesn't". The control must make the PEP the *only* thing that can reach vmui. That is the `X-User-Id` red-team exercise from chapter 2, found mechanically.
- **Flow 10's spoofing question** has the same shape. Kratos's admin API cannot tell who is calling. Your laptop reaches it only through `kubectl port-forward`, so the real control is Kubernetes RBAC on your kubeconfig, and the threat is "anyone who can reach the admin Service by another route".
- The generated questions are prompts, not answers. Some do not apply ("Can traffic arriving from laptop exhaust kratos-admin?" is a low risk), and that is fine. The point is that every crossing gets asked every question once, so the important ones are not skipped because nobody thought of them.

## Reading the threat models in Module 08

Every threat model in Module 08 follows the same eight-part format, which the plan in the [[IAM and Ory/_landing|table of contents]] records. Knowing what each part should contain lets you read one quickly and spot when a section is weak.

| Part | What it contains | What good looks like |
|---|---|---|
| **1. Assets** | What is worth protecting | Specific items ("the Hydra signing key", "refresh tokens in the database"), not "data" |
| **2. Actors** | Legitimate actors and threat actors, with their position and capability | "A logged-in user of another tenant", not "a hacker" |
| **3. Trust boundaries** | The DFD, with every boundary named | Every flow that crosses a boundary is numbered so threats can refer to it |
| **4. Attack vectors** | Concrete ways a threat actor harms an asset, tagged with STRIDE and the boundary they cross | A sequence of steps an attacker could actually perform |
| **5. Impact** | What happens if the attack succeeds | Stated in terms of assets and people: "every tool opens as the victim" |
| **6. Controls** | What prevents or limits each attack, and on which side of which boundary it is enforced | Testable statements, each tied to a vector |
| **7. Detection signals** | What you would see in logs or metrics if the attack were attempted or succeeded | Specific events and thresholds, ideally ones you already collect |
| **8. Residual risks** | What remains after the controls, and who accepted it | Honest and specific; an empty section is a red flag |

How to read one: start with the diagram and its boundaries; read the attack vectors with the diagram open; for each control, ask on which side of which boundary it runs and what happens if it fails; then read the residual risks and decide whether they are acceptable *for your system*, which may differ from the system in the model. [[00 - How These Threat Models Work]] repeats this guide at the start of Module 08.

## Worked example: a threat model for the vmui login wall

Here is the vmui design written up in that format. It is deliberately short; the full capstone model is [[11 - Capstone Security Review and Threat Model]].

**1. Assets.** A1: Kratos session cookies (each one is a login). A2: the Kratos admin API (it can create identities and recovery links). A3: the Kratos database (identities, password hashes, sessions). A4: the metrics in VictoriaMetrics (they reveal hostnames, versions and activity patterns of your infrastructure). A5: the ability to log in at all.

**2. Actors.** An anonymous internet attacker, reaching the tunnel. A device on your LAN: a guest's phone, an IoT gadget, anything compromised on the home network. A compromised pod in the cluster. Cloudflare, a trusted third party that sees decrypted traffic. You, the operator, who can make mistakes. Later, invited users who should see some tools but not others.

**3. Trust boundaries.** B1: internet to Cloudflare. B2: Cloudflare to the cluster. B3: LAN to the cluster, through MetalLB addresses. B4: edge zone to apps zone. B5: edge zone to identity zone. B6: Kratos to GitHub. B7: operator to cluster.

**4 to 8. Attack vectors, impact, controls, detection and residual risk:**

| ID | Boundary, STRIDE | Attack vector | Impact | Controls | Detection signals | Residual risk |
|---|---|---|---|---|---|---|
| T1 | B3, B4; S, E | Send requests straight to vmui's Service from the LAN or another pod, skipping the PEP, optionally adding a forged `X-User` header | All metrics readable through vmui and the VictoriaMetrics API routed with it, plus any write or admin endpoints that route exposes, with no login | vmui's Service is ClusterIP only, never a LAN LoadBalancer; a NetworkPolicy admits only gateway pods; the PEP removes any client-supplied `X-User` before adding its own; the auth check is on every listener, LAN and tunnel alike | Requests in vmui's logs from any source other than gateway pods; denied connections in NetworkPolicy logs, if your network plugin records them | A compromised gateway pod can still reach vmui |
| T2 | B1, B2; I | Read session cookies from decrypted traffic at Cloudflare, or from any access log that records `Cookie` headers | Session hijacking: the attacker is you, until the session expires | Transfer and accept for Cloudflare's own access to traffic; never log `Cookie` or `Authorization` headers at the gateway or in apps; `HttpOnly` and `Secure` cookies; a shorter `session.lifespan` | Session cookie names found when searching logs; a session used from two networks at once | Cloudflare compromise or legal access to its systems |
| T3 | B2, B3, B5; S, E | Reach the Kratos admin API through a route, a LoadBalancer or another pod, and create a recovery link for your identity | Full account takeover of every identity | No HTTPRoute for the admin port; ClusterIP only; a NetworkPolicy admitting only what needs it; access only through `kubectl port-forward` | Admin API requests from unexpected sources in Kratos logs; any admin call outside your own maintenance work | Anyone with your kubeconfig |
| T4 | B1, B3; S, D | Credential stuffing or password guessing against the public login through the tunnel | Account takeover if a password is weak or reused; lockout of the real user | A rate limit at Cloudflare or the gateway, because OSS Kratos has none ([[05 - Passwords Done Right]]); a required second factor; Kratos's breached-password check | Login failure rate; many identifiers tried from one address | Slow, distributed guessing against a weak password |
| T5 | B6; S | Take over your GitHub account and use "Sign in with GitHub" | Access to every tool behind the wall | A local second factor in Kratos so GitHub alone is not enough; registration restricted to known GitHub account IDs ([[07 - Federating GitHub]]) | Logins from new devices or networks; GitHub's own security log | An attacker with both your GitHub account and your second factor |
| T6 | B5; D, E | Make Kratos slow or unavailable and see whether the PEP lets requests through | If the PEP fails open, the wall disappears exactly when something is already wrong | The PEP must deny on errors and timeouts. Check this explicitly: Envoy's external authorization filter, for example, has a `failure_mode_allow` setting that must stay off | A synthetic check, run every few minutes, that an unauthenticated request to vmui is refused | None, once tested. High, if never tested. |
| T7 | B4; R | Do something harmful through vmui or the API routed with it, and leave no trace of who did it | Nobody can attribute the change | The PEP logs subject, method, path and decision for every request | The PEP decision log itself | Attribution is only as detailed as the request log; vmui itself has no notion of users |

Notice how many controls are network rules rather than identity features. That is typical: the identity stack decides who someone is, but the trust boundaries around it are what force every request to ask.

> [!question] Verify against current documentation
> The controls above name mechanisms (NetworkPolicy logging, Envoy's `failure_mode_allow`, rate limiting at Cloudflare or the gateway) whose exact configuration depends on versions and on choices made in the capstone. Check each against the documentation for the versions you deploy when you implement it.

## How it looks in Ory

Every Ory service splits its API across ports so that you can put the boundary between them. The defaults below are from the v26.2.0 configuration schemas and source (`serve` sections of each service's configuration); Helm charts and your own configuration can change them.

| Service | Public or user-facing side | Privileged side | Treat the privileged side as |
|---|---|---|---|
| Kratos | Public API, port 4433: self-service flows, `/sessions/whoami` | Admin API, port 4434: identities, sessions, recovery links | Never routed from outside; reachable only from what needs it |
| Hydra | Public API, port 4444: authorize, token, discovery, JWKS, logout | Admin API, port 4445: clients, login and consent acceptance, introspection | Never routed from outside; the login and consent app needs it |
| Keto | Read API, port 4466: permission checks | Write API, port 4467: changing relationships (also 4468 metrics, 4469 for the permission language) | Write API as privileged as an admin API |
| Oathkeeper | Proxy, port 4455: the traffic it protects | API, port 4456: decisions and rules | Reachable from the gateway when used for external authorization; nothing else |

Ory's components also embody several boundary decisions that the threat models rely on:

- **Hydra never sees passwords.** It delegates login to the login and consent app across a boundary, so its threat model does not include credential handling ([[03 - The Login and Consent Challenge Flow]]).
- **Kratos traits are user-writable; metadata is not.** That is a boundary inside one record, as the trap callout above explains.
- **Oathkeeper sits exactly on the boundary** between the edge and the apps, and its mutators decide what identity information crosses it ([[02 - Oathkeeper Rules]]).
- **Keto trusts its caller** to name the right subject; the boundary is between the service that authenticated the user and Keto, so only trusted services should reach it.

## Debugging trust-boundary problems

Boundary problems often look like ordinary bugs. Some patterns:

1. **"It works through the tunnel but not on the LAN" (or the reverse).** The two entry paths cross different boundaries and may hit different listeners or routes. Draw both paths. If only one has the auth check, you have T1.
2. **Test the enforcement, not the configuration.** Start a temporary pod in another namespace with `kubectl run tmp --rm -it --image=curlimages/curl -- sh` and try to reach vmui's Service, the Kratos admin port and the database directly. Every attempt that succeeds is a missing boundary.
3. **Duplicated identity headers.** If a backend sees two `X-User` headers, or a value you did not expect, the PEP is appending instead of replacing, and clients can inject the header.
4. **Unexpected `401` or `403` after a "harmless" network change.** A new NetworkPolicy blocked a flow the diagram forgot, such as the PEP calling Kratos. Update the diagram as well as the policy.
5. **Search the logs for secrets.** Grep gateway and application logs for `ory_kratos_session`, `Authorization:` and `token=`. Any hit is an information disclosure across the boundary to whoever can read the logs.

## When to threat model, and how much

| Situation | Effort |
|---|---|
| A new system, or a major redesign | All four questions, with the team, written down |
| A change that adds a flow across a boundary (a new integration, a new route, a new admin tool) | Ten minutes of STRIDE on that flow, recorded in the change description |
| An incident | Use the diagram to find which boundary failed; update the model with what you learned |
| Every few months | Check the diagram against reality, especially routes, LoadBalancers and NetworkPolicies |

The Manifesto names the "Hero Threat Modeler" as an anti-pattern: "Threat modeling does not depend on one's innate ability or unique mindset; everyone can and should do it." The point of the method is that it does not require genius, only the discipline to ask the same questions at every border.

## Key takeaways

- A trust boundary is wherever the level of trust changes. Most identity vulnerabilities are a broken assumption at one, often a route that skips the check.
- A zone in a diagram is a claim. It must be enforced by network policy, authentication or credentials, or the diagram is fiction.
- Threat modeling answers four questions: what are we working on, what can go wrong, what will we do about it, and did we do a good enough job.
- Draw a data flow diagram with external entities, processes, data stores, flows and boundaries; then apply STRIDE to every flow that crosses a boundary.
- STRIDE maps to properties: spoofing to authentication, tampering to integrity, repudiation to accounting, information disclosure to confidentiality, denial of service to availability, elevation of privilege to authorization.
- Each threat gets a response (mitigate, eliminate, transfer or accept), and each mitigation becomes a testable requirement. Transfer does not reduce the harm.
- In Ory, admin and write APIs have no authentication of their own and must never be reachable from outside; Kratos traits are user-writable and must not hold roles.
- Module 08's threat models all use eight parts: assets, actors, trust boundaries, attack vectors, impact, controls, detection signals and residual risks.

## Common misconceptions

- **"Everything inside the cluster is trusted."** A cluster contains many zones. A compromised pod is inside the cluster too.
- **"Threat modeling is a document produced once by a security expert."** It is a habit applied at every boundary-crossing change, by the people who build the system.
- **"STRIDE is a checklist of vulnerabilities."** It is a set of prompts to ask about each element and flow. The answers are specific to your system.
- **"If we use a CDN or tunnel, its security is its problem."** Transfer moves responsibility, not harm. Cloudflare sees your session cookies, and that is in your threat model.
- **"An empty residual-risk section means the design is secure."** It means nobody wrote down what remains. Every real design has residual risk.
- **"Network controls are not identity's business."** In the worked example, most controls are network rules. Identity decides who someone is; boundaries make every request ask.

## Self-check questions

1. Define a trust boundary in one sentence, and give an example of one that is not a network boundary.
2. Which STRIDE category does each of these belong to: (a) a JWT's `role` claim edited by the user; (b) login errors that reveal whether an email is registered; (c) an admin who changes a user's MFA and cannot be identified afterwards; (d) recovery emails sent in a loop to flood a victim's inbox?
3. In the vmui model, why is "the PEP checks the Kratos session" not enough on its own to protect vmui?
4. What does the STRIDE-per-element convention ask about a data store, and why not elevation of privilege?
5. Name the four responses to a threat, and say which one you would use for the Kratos admin API being reachable through the tunnel.
6. A teammate stores `role: admin` in Kratos traits. What is the threat, and where should the role live instead?
7. What are the eight parts of a Module 08 threat model?

> [!success]- Answers
> 1. A line between parts of a system that are trusted to different degrees, so anything crossing it must be checked. Example: the boundary between untrusted input parsing and key handling inside one process, or between Kratos traits (user-writable) and metadata (admin-only) inside one identity record.
> 2. (a) Tampering leading to elevation of privilege (the edit is tampering; the effect is elevation). (b) Information disclosure. (c) Repudiation. (d) Denial of service.
> 3. Because the check only happens for requests that pass through the PEP. If anything can reach vmui's Service by another route (the LAN, another pod), it bypasses the check entirely. The PEP must also be the only route to vmui.
> 4. Tampering, information disclosure and denial of service (plus repudiation for audit logs). A data store does not execute anything, so it cannot itself be elevated; elevation happens in the processes that read from it.
> 5. Mitigate, eliminate, transfer, accept. Eliminate: do not route the admin API at all, which removes the threat rather than reducing it.
> 6. Elevation of privilege: users can edit their own traits through the settings flow, so any user can make themselves an admin. Put the role in `metadata_admin` or `metadata_public`, which only the admin API can change, or model it as a relationship in Keto.
> 7. Assets, actors, trust boundaries, attack vectors, impact, controls, detection signals, residual risks.

## Exercises

1. Add the LAN entry path to `stride.py` as a new external entity in a `lan` zone, with a flow to the gateway and a second flow straight to vmui (the misconfiguration in T1). Run it and read the questions for the new flows.
2. Draw a DFD for Grafana logging in through Hydra and Kratos ([[10 - SSO Concepts]] has the sequence). Mark every boundary, then list one threat per STRIDE category for the flow between Grafana and Hydra's token endpoint.
3. Build an attack tree for the goal "read another user's data in a multi-tenant app". Mark the one control that cuts the most branches.
4. In your homelab today, run the `kubectl run tmp` test from the debugging section against Grafana's and Airflow's Services from a namespace that has no business reaching them. Write down what succeeded.

## What changed in your mental model?

Before: security is a property of components, checked with a list of good practices. After: security is mostly about the borders between components. Each border carries assumptions, and the dangerous ones are the routes that avoid the check. You find them by drawing the system with its trust boundaries and asking the same six STRIDE questions at every crossing. Every threat then gets an explicit response, a testable control, a detection signal, and an honest residual risk.

## Can you explain this to a teammate?

Explain, using the vmui diagram, why putting a login check in front of vmui is only half of the protection, and what the other half is. Then explain the difference between a threat, a vulnerability and a residual risk, using T1 as the example.

## Red-team this design

> A team runs Kratos and Hydra in one namespace, with a single Service exposing ports 4433, 4434, 4444 and 4445. The ingress routes `auth.example.com` to that Service. Internal apps verify users by calling the Kratos admin API to look up identities, because "it returns more fields". User roles are stored in a `roles` trait. Gateway access logs include all request headers for debugging. The threat model lists "SQL injection" and "XSS" as threats and "use a WAF" as the control for both.

What is wrong?

> [!success]- Discussion
> - **One Service for public and admin ports:** if the ingress or anything else routes to that Service, the admin APIs (4434, 4445) may be reachable from outside. Even if the ingress only targets 4433, every pod that can reach the Service reaches the admin ports. Separate Services, and NetworkPolicies that admit only the callers that need admin access.
> - **Apps calling the admin API** gives every app the power to create identities and recovery links. A compromised app becomes a compromised identity system. Apps should use `/sessions/whoami` on the public API, or receive identity from a PEP.
> - **Roles in traits:** users can edit traits through the settings flow, so any user can grant themselves any role. Use metadata or Keto.
> - **Logging all headers** writes every session cookie and bearer token to the logs, so whoever can read logs can hijack sessions.
> - **The threat model is generic.** It lists vulnerability classes, not threats against this system's assets at its boundaries, and its single control ("use a WAF") is not tied to any boundary or test. It missed every problem above.

## Common interview and system-design question

*"Walk me through how you would threat model a new login system."* A strong answer follows the four questions: draw a data flow diagram with the browser, the edge, the login service, the session store, any upstream IdP and the admin tools, and mark the trust boundaries; apply STRIDE to each boundary crossing, naming concrete threats such as credential stuffing, session theft, account enumeration, recovery abuse, admin API exposure and IdP outage; give each a response and turn mitigations into testable requirements (rate limits, MFA, uniform errors, network isolation of admin APIs, audit events); list detection signals; state residual risks; and plan to revisit the model at every boundary-crossing change. Mentioning that the most dangerous threats are usually routes around a control, not attacks on it, shows real experience.

## What to build next

Extend `stride.py` with exercise 1, then keep it. When you write the capstone's threat model, describe the real homelab in the same format and let the script make sure every crossing has been asked every question. Module 08 starts with [[00 - How These Threat Models Work]], which builds on this chapter.

**Next:** [[01 - HTTP for Identity Engineers]], the first chapter of Module 02. Before moving on, check yourself against the "ready to move on" list on the [[01 IAM Foundations/_landing|Module 01 landing page]].
