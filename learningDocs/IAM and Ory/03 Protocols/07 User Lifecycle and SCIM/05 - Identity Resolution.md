#iam-ory #protocols #kratos

# Identity resolution

> [!abstract] What you will learn
> - What identity resolution is: deciding whether two records (from HR, a directory, a social login, a SCIM push, an old database) describe the same person.
> - The difference between identifiers (stable keys you may match on) and attributes (descriptions you may only use as hints).
> - Why email is a weak key: case, Unicode look-alikes, dots and plus-addressing, recycling, unverified addresses, and domain changes.
> - Deterministic versus probabilistic matching, and why automated merges must use only deterministic, verified keys.
> - How Ory Kratos v26.2.0 matches people: lowercased identifiers (including a Unicode surprise), unique `external_id`, lookup endpoints, captured against a real instance.
> - A conservative HR-to-Kratos reconciliation that links, flags conflicts, finds leavers and orphans, and stays idempotent.

## The problem

Over five years, an organisation accumulates records about Asha in many places: an HR record with employee number `hr-1042`, a Kratos identity created when she self-registered before SSO existed, an alias account from an old migration, a SCIM-provisioned user in a SaaS tool, a GitHub login linked to her account. Some agree, some do not. When the lifecycle process ([[01 - Joiner, Mover, Leaver]]) says "Asha moved to Treasury", which of those records should change? When Ravi leaves, which accounts must be disabled?

Getting resolution wrong in one direction leaves duplicates: a second account that keeps access after the first is offboarded. Getting it wrong in the other direction merges two different people, and one of them inherits the other's access. The second error is a security incident: it is the core of account takeover through account linking ([[04 - JIT Provisioning, Account Linking and Domain Claiming]], [[07 - Social Sign-In and Account Linking]]).

## Identifiers and attributes

| | Identifier | Attribute |
|---|---|---|
| Purpose | Says *which* record | Describes the record |
| Properties | Stable, unique in a namespace, never reassigned | May change, may repeat, may be wrong |
| Examples | HR employee number, Kratos identity ID, OIDC `iss` plus `sub`, SCIM `id`, scoped `externalId` | Name, email, department, phone, title |
| Safe for automatic matching | Yes, within its namespace | Only when verified and exact, and even then with care |

The rule that follows: **match on identifiers, use attributes as hints for humans**. An identifier is only meaningful together with its namespace. `hr-1042` in your HR system and `hr-1042` in an acquired company's HR system are different people. SCIM says the same about `externalId`: the server "MUST always interpret the externalId as scoped to the provisioning domain" ([RFC 7643 §3.1](https://www.rfc-editor.org/rfc/rfc7643#section-3.1)). That is why the receiver in [[04 - Provisioning Strategies]] stores `directory_id:user_id`.

### Why email is a weak key

Email is the attribute everyone wants to match on, because every system has it. It fails in many ways:

| Problem | Example | Consequence |
|---|---|---|
| Case | `Asha@Example.com` versus `asha@example.com` | Two accounts, unless both sides normalise |
| Unicode look-alikes and case mapping | `K` (U+212A KELVIN SIGN) lowercases to `k` | Different strings collide after normalisation, or look identical and do not |
| Provider-specific equivalence | Some providers ignore dots or `+tag` in the local part | `a.sha@` and `asha@` may or may not be one mailbox; you cannot know in general |
| Recycling | A leaver's address is given to a new hire with the same name | The new hire inherits the old person's linked accounts |
| Unverified addresses | Mallory registers `asha@example.com` before Asha does | Linking by email hands Mallory Asha's account later (pre-account takeover) |
| Domain changes | The company renames `example.com` to `example.org` | Every key changes at once |
| Shared mailboxes | `finance@example.com` | One email, several people |

Email can still be useful: an exact match on an address that *both* sides have verified is strong evidence. It is not proof, and it must never override an identifier that says otherwise.

## Matching strategies

```mermaid
flowchart TD
    A["Incoming record"] --> B{"Has a scoped identifier we already store?"}
    B -->|"yes, matches"| L["LINKED: update attributes"]
    B -->|"yes, but attributes disagree strongly"| C["CONFLICT: human review"]
    B -->|"no"| D{"Exact match on a verified email, and the target is not linked elsewhere?"}
    D -->|"yes"| AL["AUTO-LINK: store the identifier"]
    D -->|"no"| E{"Weak signals: same name, similar email?"}
    E -->|"yes"| R["REVIEW: queue for a human"]
    E -->|"no"| N["New record, or ORPHAN if it exists only on our side"]
```

- **Deterministic matching** uses exact equality on keys: identifiers first, then verified exact email. It is explainable and repeatable, and it is the only kind that should write automatically.
- **Probabilistic matching** scores similarity across attributes (name, phone, address, fuzzy email). It is common in customer data platforms and fraud tooling. In identity and access management its output should be a review queue, never an automatic merge, because a false positive grants one person another person's access.
- **Linking beats merging.** Store the association (an `external_id`, a linked OIDC credential) and keep both histories, rather than collapsing two records into one. Links can be undone; merges usually cannot.

## Seeing it: how Kratos matches, and a reconciliation against HR

The demo runs Kratos v26.2.0 in memory. The identity schema marks `traits.email` as both the password identifier and the verification address. Part 1 probes Kratos's own matching rules. Part 2 seeds a realistic mess. Part 3 reconciles an HR export against it.

`hr.csv`:

```text
employee_id,email,name,department,status
hr-1042,asha@example.com,Asha Rao,Treasury,active
hr-1001,ravi@example.com,Ravi Menon,IT,active
hr-1077,meera@example.com,Meera Iyer,Finance,terminated
hr-1103,kabir@example.com,Kabir Shah,Sales,active
hr-1120,dev.patel@example.com,Dev Patel,Engineering,active
```

The reconciliation in `resolve.py` (Python 3.13, standard library) has two passes. Pass 1 uses only deterministic keys; pass 2 only produces work for a human (its two loop bodies are summarised as comments here; the full file is in the demo folder):

```python
def reconcile():
    _, idents = call("GET", "/admin/identities?page_size=100")
    claimed, actions, writes, done = {}, [], 0, set()
    # Pass 1: deterministic keys only (external_id, then verified exact email).
    for i in idents:
        email, ext = i["traits"]["email"].lower(), i.get("external_id")
        if ext and ext in hr:
            rec = hr[ext]
            done.add(i["id"])
            if rec["email"].lower() != email:
                actions.append(("CONFLICT", email, f"external_id {ext} belongs to {rec['email']} in HR; human review"))
            elif rec["status"] == "terminated" and i["state"] == "active":
                claimed[ext] = i
                actions.append(("LEAVER", email, "HR status terminated, Kratos state active; run offboarding"))
            else:
                claimed[ext] = i
                actions.append(("LINKED", email, f"external_id {ext} matches"))
    for i in idents:
        email = i["traits"]["email"].lower()
        if i["id"] in done or i.get("external_id"):
            continue
        rec = next((r for r in hr.values() if r["email"].lower() == email), None)
        if rec and verified(i) and rec["employee_id"] not in claimed:
            st, _ = call("PATCH", f"/admin/identities/{i['id']}",
                         [{"op": "add", "path": "/external_id", "value": rec["employee_id"]}])
            writes += 1
            claimed[rec["employee_id"]] = i
            done.add(i["id"])
            actions.append(("AUTO-LINK", email, f"verified exact email match to {rec['employee_id']}; PATCH external_id -> {st}"))
    # Pass 2: weak signals only produce work for a human.
    for i in idents:
        if i["id"] in done:
            continue
        # same name as an HR record -> REVIEW, otherwise ORPHAN
    for eid, rec in hr.items():
        if eid in claimed or rec["status"] != "active":
            continue
        # active in HR with no linked identity -> MISSING (provision, or explain why it is blocked)
    return actions, writes
```

`run.sh` starts Kratos on 127.0.0.1:20830 and 20831, runs `resolve.py` and stops Kratos.

Output (Kratos built from the v26.2.0 tag, Python 3.13.5, captured 2026-11-29; a second run was identical):

```text
== Part 1: how Kratos itself matches people
  create asha@example.com, external_id=hr-1042        -> 201
  create ASHA@Example.COM                             -> 409 This identity conflicts with another identity that already exists.
  create asha.rao@example.com with external_id=hr-1042 -> 409 This identity conflicts with another identity that already exists.
  create a.sha@example.com                            -> 201 (a different identifier; maybe the same mailbox, maybe not)
  GET /admin/identities/by/external/hr-1042           -> 200 asha@example.com
  GET /admin/identities?credentials_identifier=asha@example.com  -> 200 ['asha@example.com']
  GET /admin/identities?credentials_identifier=Asha@Example.com  -> 200 ['asha@example.com']
  create '\u212aabir@example.com' (KELVIN SIGN K) after kabir@example.com -> 409 This identity conflicts with another identity that already exists.

== Part 2: seed Kratos with five years of history
  201 asha@example.com         external_id=hr-1042  verified=True  (provisioned from HR)
  201 ravi@example.com         external_id=None     verified=True  (self-registered, verified email, never linked)
  201 r.menon@example.com      external_id=None     verified=False (an old alias account, unverified)
  201 meera@example.com        external_id=hr-1077  verified=True  (provisioned from HR)
  201 kabir@example.com        external_id=hr-1120  verified=True  (linked to the wrong HR record by a script bug)
  201 sam@partner.example.net  external_id=None     verified=True  (contractor added by hand)

== Part 3: reconcile hr.csv against Kratos
  LINKED    asha@example.com         external_id hr-1042 matches
  CONFLICT  kabir@example.com        external_id hr-1120 belongs to dev.patel@example.com in HR; human review
  LEAVER    meera@example.com        HR status terminated, Kratos state active; run offboarding
  AUTO-LINK ravi@example.com         verified exact email match to hr-1001; PATCH external_id -> 200
  REVIEW    r.menon@example.com      same name as hr-1001, already linked to ravi@example.com; possible duplicate, do not merge automatically
  ORPHAN    sam@partner.example.net  no HR record; find an owner or disable
  MISSING   kabir@example.com        hr-1103 is active in HR with no linked identity; blocked: kabir@example.com exists but is linked to hr-1120
  MISSING   dev.patel@example.com    hr-1120 is active in HR with no linked identity; blocked: external_id already held by kabir@example.com
  writes to Kratos: 1

== Part 4: run the reconciliation again (must be idempotent)
  writes to Kratos: 0; decisions: LINKED=2, AUTO-LINK=0, CONFLICT=1, LEAVER=1, REVIEW=1, ORPHAN=1, MISSING=2
```

### Reading the output

**Kratos normalises identifiers by lowercasing.** `ASHA@Example.COM` conflicted with `asha@example.com`, and a lookup by `credentials_identifier=Asha@Example.com` found her. Both schema extensions lowercase the value: the credentials extension with `strings.ToLower(fmt.Sprintf("%s", value))` (`identity/extension_credentials.go`) and the verification extension with `strings.ToLower(strings.TrimSpace(...))` (`identity/extension_verification.go`).

**The Kelvin sign.** `Kabir@example.com` starts with U+212A KELVIN SIGN, which looks like `K`. Go's `strings.ToLower` maps it to ASCII `k`, so it collided with `kabir@example.com`. Here that is the safe outcome (no look-alike account), but it shows that "lowercase" is a Unicode operation with surprising mappings. Compare identifiers only after the same normalisation on both sides, and prefer rejecting non-ASCII local parts unless you need them.

**`external_id` is unique.** A second identity with `hr-1042` was refused, and `GET /admin/identities/by/external/hr-1042` returned exactly one identity. That uniqueness is what makes `external_id` a deterministic key.

**Dots are not normalised.** `a.sha@example.com` was accepted as a separate identity. Kratos cannot know whether a provider treats dots as significant, and neither can you in general.

**The reconciliation.**

- `LINKED`: Asha's `external_id` matches HR and so does her email.
- `CONFLICT`: Kabir's identity holds `hr-1120`, which HR says is Dev Patel. The identifier and the email disagree. The script does not "fix" it, because either side could be the error, and acting on the wrong one gives Kabir Dev's access or the reverse.
- `LEAVER`: Meera is terminated in HR but active in Kratos; that is a job for [[06 - Offboarding Done Completely]], not for resolution.
- `AUTO-LINK`: Ravi's self-registered account has a *verified* email that exactly matches `hr-1001`, and no other identity holds that ID. This is the only write.
- `REVIEW`: `r.menon@example.com` has Ravi's name, but an unverified email. Same name is a hint, not a key.
- `ORPHAN`: the contractor has no HR record. Someone must own the account or it must be disabled ([[01 - Joiner, Mover, Leaver]]).
- `MISSING`: two active HR records cannot be provisioned because the conflict blocks them; fixing the conflict unblocks both.

**Idempotency.** The second run made zero writes and reached the same decisions. A reconciliation that is not idempotent cannot be run on a schedule.

## How it looks in Ory

| Need | Kratos v26.2.0 |
|---|---|
| Deterministic link to a source system | `external_id`, unique when set; `GET /admin/identities/by/external/{externalID}` |
| Look up by login identifier | `GET /admin/identities?credentials_identifier=...` (matched after lowercasing) |
| Normalisation of identifiers and verifiable addresses | Lowercase (Go `strings.ToLower`), plus trimming for verification addresses; no Unicode normalisation form, no dot or `+tag` handling |
| Verified-email evidence | `verifiable_addresses[].verified`, set by the verification flow or by the admin API on import |
| Linking an upstream OIDC or SAML account | The `oidc` and `saml` credential types hold the provider and subject; linking rules are covered in [[07 - Social Sign-In and Account Linking]] |
| Merging two identities | No merge operation; you move credentials and data yourself and delete one identity |

> [!info] Standard versus implementation
> RFC 7643 says `externalId` is scoped to the provisioning client and its uniqueness is not enforced by the server. Kratos's `external_id` is a single unique field across the whole instance. When several sources feed one Kratos (several HR systems, several customer directories), encode the source in the value, as `directory_id:user_id` in [[04 - Provisioning Strategies]].

## In the homelab

A homelab with a handful of users rarely needs a reconciliation job, but it hits the same traps: a family member signs up with `Name@...` on one tool and `name@...` on another, or the same person has a GitHub login and a local account. When the capstone introduces Kratos, decide up front which identifier links each person across tools (the Kratos identity ID is the natural one) and record it.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Two accounts for one person, differing in case | One side compares emails case-sensitively |
| A new hire sees an old employee's data | Email recycled; linking keyed on email |
| Mallory gains Asha's account after Asha's first SSO login | Auto-link by an unverified email (pre-account takeover) |
| A person gets someone else's access after a sync | Probabilistic or name-based match applied automatically |
| Reconciliation keeps "fixing" the same records | Not idempotent, or two sources disagree and both are trusted |
| Two tenants fight over one identity | Unscoped external IDs |

## Debugging

- **Start with identifiers**: `GET /admin/identities/by/external/{id}`; if that disagrees with HR, you have a conflict, not a duplicate.
- **Look at raw bytes** for "identical" emails that do not match: print `repr()` or hex to reveal Unicode look-alikes and trailing spaces.
- **Check verification state** before trusting an email match.
- **Keep the reconciliation's decision log** (the lines above) per run, so you can see when a record changed category.

## When to use which matching rule

| Evidence | Automatic action | Otherwise |
|---|---|---|
| Same scoped identifier | Link and update attributes | |
| Same identifier, conflicting strong attributes | None | Human review |
| Exact verified email on both sides, target unlinked | Link (store the identifier) | |
| Exact email, unverified on either side | None | Review, or require the user to prove control (log in to both) |
| Same name, similar email, same phone | None | Review queue |
| No match on our side for an active source record | Provision | |
| Our record has no source | None | Find an owner or disable |

## Key takeaways

- Identity resolution decides which records are the same person; errors either leave duplicates or merge different people.
- Match on scoped identifiers; treat attributes, including email, as hints.
- Only deterministic, verified evidence may cause automatic links; everything else goes to a human.
- Prefer linking (storing the association) to merging.
- Kratos lowercases identifiers with Go's `strings.ToLower` (so the Kelvin sign collides with `k`), enforces a unique `external_id`, and has no merge operation.
- A reconciliation must be idempotent and must log its decisions.

## Common misconceptions

- **"Email is unique, so it is an identifier."** It is unique at one moment; it changes, gets recycled and can be unverified.
- **"Fuzzy matching is fine if the score is high enough."** In access management, one false positive is an account takeover.
- **"Lowercasing makes emails comparable."** Only if both sides lowercase the same way; Unicode adds surprises.
- **"A conflict means the newest data is right."** Either side may be wrong; conflicts need a person.
- **"Merging accounts is a cleanup task."** It moves access between records and is hard to undo.

## Self-check questions

1. What makes something an identifier rather than an attribute?
2. Why did `Kabir@example.com` collide with `kabir@example.com` in Kratos?
3. Why did the script auto-link Ravi but only flag `r.menon@example.com` for review?
4. Why does the script not resolve the Kabir and Dev Patel conflict automatically?
5. Why must `external_id` values from customer directories be scoped before they go into Kratos?
6. What does "idempotent" mean for a reconciliation, and how does the output show it?

> [!success]- Answers
> 1. It is stable, unique within a defined namespace and never reassigned, so it says which record something is. An attribute describes a record and may change or repeat.
> 2. Kratos lowercases identifiers with Go's `strings.ToLower`, which maps U+212A KELVIN SIGN to ASCII `k`, so both normalise to `kabir@example.com`.
> 3. Ravi's account had a verified email exactly matching an unclaimed HR record, which is deterministic evidence. `r.menon@example.com` only shares a name, and its email is unverified, which is a weak signal.
> 4. The identifier (`hr-1120`) and the email point at different people. Either the link or the HR record could be wrong; picking one automatically could give Kabir Dev's access or the reverse.
> 5. Kratos's `external_id` is unique across the instance, but a customer's IDs are only unique within that customer's directory. Without scoping, two tenants' users could collide or one could claim the other's identity.
> 6. Running it again with no new changes produces no writes and the same decisions; Part 4 shows `writes to Kratos: 0` with the same categories.

## Exercises

1. Add NFKC normalisation and case folding (`unicodedata.normalize("NFKC", s).casefold()`) to the reconciliation and find an input where Python and Kratos disagree about whether two emails are equal.
2. Add a `hr-1042` rehire case: Asha left, was deleted, and returns. Make the reconciliation provision her with the same `external_id` and report that history is not linked.
3. Implement the review queue: write REVIEW and CONFLICT decisions to a JSON file, and accept a decisions file from a human that the next run applies.
4. Model an email domain rename (`example.com` to `example.org`) in `hr.csv` and show which decisions change. Which matching rule survives the rename?

## What changed in your mental model?

Before: users are matched by email, and duplicates are a data-quality nuisance. After: matching is a security decision. Identifiers in a namespace are the only safe automatic keys, verified exact email is supporting evidence, and everything weaker goes to a human. Normalisation is subtle even for lowercasing, and Kratos's single unique `external_id` needs source scoping.

## Can you explain this to a teammate?

A teammate wants to clean up duplicates by merging every pair of accounts with the same lowercased email and the same name. Explain in two minutes, using the CONFLICT and REVIEW lines of the output, why that is dangerous and what to do instead.

## Red-team this design

> When a user signs in with any OIDC provider, the app looks up a local account with the same email (as returned by the provider) and links the login to it. If none exists, it creates one. Duplicate accounts are merged weekly by a job that matches on lowercased email and fuzzy name.

What can go wrong?

> [!success]- Discussion
> - **Linking on unverified provider email:** Mallory configures or uses a provider that lets her claim `asha@example.com` without verification, signs in, and is linked to Asha's account. Only link on verified email from a provider you trust for that domain, and prefer requiring the user to log in to the existing account first ([[07 - Social Sign-In and Account Linking]]).
> - **Pre-account takeover:** Mallory registers `asha@example.com` locally before Asha arrives; Asha's later SSO login links to Mallory's account, which Mallory can still access.
> - **Weekly fuzzy merge:** two different people with similar names and a recycled email get merged; one inherits the other's access, and the merge cannot be undone cleanly.
> - **No identifiers:** without storing `iss` plus `sub`, a provider-side email change creates a new account or links to the wrong one.

## Common interview and system-design question

*"Your company acquired another one. Both have user databases, and you need one identity per person. How do you merge them?"* A strong answer refuses to merge on email alone, maps both HR systems to a common employee identifier (or a crosswalk table), scopes each source's IDs, auto-links only on deterministic and verified evidence, routes everything else to a review queue with clear decision categories, links rather than merges where possible, and runs the reconciliation idempotently until the queues are empty. Strong candidates mention email recycling, Unicode normalisation, account-takeover risks of auto-linking, and how to handle people present in only one system.

## What to build next

Continue with [[06 - Offboarding Done Completely]], which takes the LEAVER decision and turns it into a full, verified offboarding across Kratos and Hydra.

**Next:** [[06 - Offboarding Done Completely]]
