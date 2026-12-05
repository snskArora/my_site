#iam-ory #protocols #kratos

# Provisioning strategies

> [!abstract] What you will learn
> - The four ways user records reach an application: just-in-time (JIT) at login, push from the directory (SCIM), scheduled pull and sync, and event-driven webhooks, and what each one cannot do.
> - Why every event-driven design needs a reconciliation job, and how to write one.
> - How Ory Polis Directory Sync turns a customer's SCIM pushes into signed webhooks, and how a small receiver turns those into Kratos admin API calls.
> - What happens when the receiver is down: a captured run where Polis held the SCIM request for 9 seconds, then dropped the event.
> - How to verify Polis's `Ory-Polis-Signature` header, and how to scope `external_id` per directory so two tenants cannot collide.
> - A decision table for picking (and combining) strategies.

## The problem

[[01 - Joiner, Mover, Leaver]] said lifecycle events come from a source of truth. [[02 - SCIM Resources, Schemas and Endpoints]] and [[03 - SCIM Operations, Filtering and Pagination]] showed one wire format for them. This chapter is about the plumbing: *when* and *how* a user record actually arrives in your application, and what happens when a piece of that plumbing is down for ten minutes. The honest answer for every strategy is that some events will be late or lost, so the design question is not "which strategy never fails?" but "which strategy fails in a way I can detect and repair?"

## The four strategies

```mermaid
flowchart LR
    subgraph JIT["Just-in-time"]
        L["User logs in via SSO"] --> C1["App creates or updates the account from token claims"]
    end
    subgraph PUSH["Push (SCIM)"]
        D1["Directory"] -->|"POST, PATCH, DELETE /Users"| A1["App's SCIM endpoint"]
    end
    subgraph PULL["Scheduled pull"]
        J["Sync job every N minutes"] -->|"list users"| D2["Directory API or LDAP"]
        J --> A2["App database"]
    end
    subgraph EVT["Event-driven"]
        D3["Directory or SCIM receiver"] -->|"signed webhook"| R["Receiver"] --> A3["App or Kratos admin API"]
    end
```

| Strategy | How it works | Learns about joiners | Learns about leavers | Typical lag |
|---|---|---|---|---|
| **JIT** | Account created or updated from SAML assertions or OIDC claims at login ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]) | At first login only | **Never**: leavers stop logging in | None at login; infinite for leavers |
| **Push (SCIM)** | The directory calls your SCIM endpoint on each change | Before first login | Yes (`active: false` or `DELETE`) | Seconds to the directory's cycle (Entra ID runs back-to-back incremental cycles at an interval set per application, [Microsoft Learn: how provisioning works](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/how-provisioning-works), read 2026-12-04) |
| **Scheduled pull** | Your job lists users from the directory's API or LDAP and diffs ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) | Next run | Next run | The schedule |
| **Event-driven** | A webhook per change, often from a SCIM receiver such as Ory Polis | Seconds | Seconds | Seconds, *if delivered* |

Notes on each:

- **JIT** is the cheapest and the most common, and it is enough for consumer apps. For workforce or B2B apps it fails the leaver case completely: the account and any API keys stay until something else removes them. Pair it with short sessions and a pull or push for removals.
- **Push** puts the directory in charge of timing and retries. Your endpoint must be internet-reachable and must speak each directory's SCIM dialect. Missed pushes are the directory's problem to retry, but you cannot see what it never sent.
- **Pull** is simple and self-healing: each run computes the full diff, so a missed run is repaired by the next one. It needs read access to the directory, scales poorly to very large directories, and has lag equal to the interval.
- **Event-driven** is fast and cheap per change, and fragile: an event lost in transit is lost for good unless something reconciles.

### Reconciliation is not optional

Any design built on deltas (push or events) drifts. A webhook times out, a deploy restarts the receiver, a bug drops one event type, an administrator edits a user by hand. The fix is a periodic **full reconciliation**: list the source, list the target, compare by a stable key, and repair. RFC 7642's "Change Notification" use case describes a related pattern, where the directory notifies the relying party "that there are changes potentially of interest, such that B can at an appropriate time subsequently contact directory service A and retrieve just the subset of changes of interest to B" ([RFC 7642 §3.5](https://www.rfc-editor.org/rfc/rfc7642#section-3.5)): a notification as a hint, with the read as the source of truth. In practice the best designs are **events for speed plus reconciliation for correctness**.

A reconciliation must decide, for each key, one of: create, update, disable, or report. The stable key is the source's immutable ID (`externalId` in SCIM, `external_id` in Kratos), never email ([[05 - Identity Resolution]]).

## How it looks in Ory

Open-source Kratos v26.2.0 has no SCIM endpoint and no outbound "user changed" webhook of its own; Kratos webhooks are hooks on self-service flows (registration, login, settings), not on admin API changes ([[09 - Hooks, Webhooks and Customization]]). Provisioning *into* Kratos therefore goes through:

| Strategy | Ory building block |
|---|---|
| JIT | Kratos OIDC or SAML login with a Jsonnet claims mapper creates the identity at first login ([[07 - Social Sign-In and Account Linking]], [[01 - Ory Polis - Enterprise SSO as OAuth]]) |
| Push (SCIM) | Ory Polis Directory Sync receives SCIM per directory and emits webhooks; or SCIM into Kratos on Ory Network and the Ory Enterprise License ([Ory docs: SCIM](https://www.ory.com/docs/kratos/manage-identities/scim), read 2026-11-29) |
| Pull | Your job, writing through Kratos's admin API (`/admin/identities`, batch `PATCH /admin/identities`) |
| Event-driven | Polis webhooks to your receiver, which calls Kratos's admin API |

### Polis Directory Sync, from the source

From the Polis v26.2.0 source (the `boxyhq/jackson` repository at tag `26.2.0`):

- **Signature.** Each webhook carries `Ory-Polis-Signature` (and the older `BoxyHQ-Signature`) with value `t=<milliseconds>,s=<hex HMAC-SHA256 of "<t>.<JSON body>">`, keyed with the directory's webhook secret (`createSignatureString` in `npm/src/event/webhook.ts`).
- **Delivery is synchronous.** By default Polis sends the webhook *while handling the SCIM request* ("Send the event to the webhook (synchronously)", the `eventCallback` in `npm/src/directory-sync/utils.ts`). The SCIM response waits for it.
- **Retries.** The HTTP client retries 3 times with a 3000 ms delay (`retry = 3`, `retryDelay = 3000` in `npm/src/event/axios.ts`). After that the error is swallowed; the status is only recorded if the directory has `log_webhook_events` enabled.
- **Batch mode.** With `DSYNC_WEBHOOK_BATCH_SIZE` set, events are stored and sent later in batches (arrays) by a background worker; failed batches are marked `FAILED` with a `retry_count` and stay in the store (`npm/src/directory-sync/batch-events/queue.ts`). The demo below uses the default synchronous mode.
- **Polis keeps its own copy.** Users and groups are stored per directory and can be listed at `GET /api/v1/dsync/users` and `/groups` with the Polis API key. That copy is what makes reconciliation possible.

## Seeing it: SCIM into Polis, webhooks into Kratos, and a lost event

The demo has four processes on 127.0.0.1: Kratos v26.2.0 (in-memory), Polis `boxyhq/jackson:26.2.0` (in-memory, host network so its webhooks reach 127.0.0.1), the receiver, and a scripted SCIM client playing the customer's Entra ID.

`receiver.py` (standard library) verifies the signature, then maps each event to the admin API. The key decisions are in these lines:

```python
def verify(header, raw_body):
    parts = dict(p.split("=", 1) for p in header.split(",") if "=" in p)
    t, s = parts.get("t", ""), parts.get("s", "")
    if not t.isdigit() or abs(time.time() * 1000 - int(t)) > MAX_SKEW_MS:
        return False
    mac = hmac.new(SECRET, f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(mac, s)

def handle(ev):
    kind, u = ev["event"], ev.get("data", {})
    if kind in ("group.created", "group.updated", "group.deleted"):
        return "ignored (groups reach Kratos through membership events)"
    ext = f"{ev['directory_id']}:{u.get('id')}"  # external_id is scoped to the directory it came from
    if kind == "user.created":
        st, b = kratos("POST", "/admin/identities", {
            "schema_id": "employee", "external_id": ext, "state": "active" if u.get("active", True) else "inactive",
            "traits": {"email": u["email"], "name": f"{u.get('first_name', '')} {u.get('last_name', '')}".strip()}})
        ...
    st, ident = kratos("GET", f"/admin/identities/by/external/{ext}")
    if kind == "user.updated":
        # PATCH /state, and on inactive also DELETE /admin/identities/{id}/sessions
    if kind == "user.deleted":
        # DELETE /admin/identities/{id}
    if kind in ("group.user_added", "group.user_removed"):
        # add or remove the group name in metadata_admin.groups
```

> [!warning] Toy code
> The receiver has no persistence, no idempotency store, no queue and no retry of its own Kratos calls. A production receiver acknowledges quickly, queues the event, applies it idempotently and alerts on failures.

`provision.py` creates a directory for tenant `acme` through Polis's API (`POST /api/v1/dsync` with `type: generic-scim-v2` and the webhook URL and secret), then drives Polis's SCIM endpoint with the `scimclient.py` helper from [[02 - SCIM Resources, Schemas and Endpoints]]. In step 3 it stops the receiver before creating Kabir. Step 5 is the reconciliation:

```python
st, lst = http("GET", f"{POLIS}/api/v1/dsync/users?directoryId={dirx['id']}", headers={"Authorization": f"Api-Key {POLIS_KEY}"})
_, kids = http("GET", f"{KADMIN}/admin/identities?page_size=100")
by_ext = {i.get("external_id"): i for i in kids}
for u in lst["data"]:
    ext = f"{dirx['id']}:{u['id']}"
    i = by_ext.get(ext)
    if i is None:
        # missing in Kratos: create it
    elif (i["state"] == "active") != u["active"]:
        # state drift: reported only
polis_ext = {f"{dirx['id']}:{u['id']}" for u in lst["data"]}
for ext, i in by_ext.items():
    if ext not in polis_ext:
        # in Kratos but gone from the directory: reported for review
```

`run.sh` generates the Polis API key and the webhook secret, starts Kratos and the Polis container with the `docker` CLI (rootless Podman users set `DOCKER_HOST` to the Podman socket), runs `provision.py`, and removes the container on exit.

Output (Kratos built from the v26.2.0 tag, `docker.io/boxyhq/jackson:26.2.0`, Python 3.13.5, rootless Podman 5 through the docker CLI, captured 2026-11-29; a second run differed only in random IDs and Polis's random ETag strings):

```text
== 0. The SaaS admin creates a directory for tenant 'acme' in Polis
  POST /api/v1/dsync -> 201; SCIM endpoint http://127.0.0.1:20820/api/scim/v2.0/08322ff3-541f-4e73-a9b4-2a00abc4f674
  SCIM bearer secret: 22 characters (given to the customer's IdP admin)

== 1. The customer's IdP provisions Asha and Ravi, then puts Asha in Finance
[receiver] user.created     asha@example.com     -> POST /admin/identities -> 201 id=d74530d1-96a0-4b23-bdd9-691bcf84ddbc
> POST /Users
< 201 ETag: "c1smk0qozi7k"
  {"id": "1a0c1787-95e0-4c78-ac3b-d011a055dc9d", "userName": "asha@example.com"}
[receiver] user.created     ravi@example.com     -> POST /admin/identities -> 201 id=45db22cb-71e9-4753-ba73-3fe69392c9eb
> POST /Users
< 201 ETag: "hn0893mr1q7m"
  {"id": "e0f95375-83eb-4efb-b390-d432ab4411e3", "userName": "ravi@example.com"}
[receiver] group.created    Finance              -> ignored (groups reach Kratos through membership events)
> POST /Groups
< 201 ETag: "4d9ahanflr3w"
  {"schemas": ["urn:ietf:params:scim:schemas:core:2.0:Group"], "id": "753a679a-1aaa-4851-b24c-59fd77464b96", "displayName": "Finance", "members": []}
[receiver] group.user_added asha@example.com     -> PATCH metadata_admin.groups=['Finance'] -> 200
> PATCH /Groups/753a679a-1aaa-4851-b24c-59fd77464b96
< 200 ETag: "4d9ahanflr3w"
  {"schemas": ["urn:ietf:params:scim:schemas:core:2.0:Group"], "id": "753a679a-1aaa-4851-b24c-59fd77464b96", "displayName": "Finance", "members": []}
  Kratos now: [('asha@example.com', 'active', ['Finance']), ('ravi@example.com', 'active', None)]

== 2. Asha is suspended in the IdP; Ravi is deleted
[receiver] user.updated     asha@example.com     -> PATCH state=inactive -> 200; DELETE sessions -> 404 (none existed)
> PATCH /Users/1a0c1787-95e0-4c78-ac3b-d011a055dc9d
< 200 ETag: "qvex8s4iwx7l"
  {"active": false}
  SCIM PATCH to Kratos state change: 0.01 s (delivered before Polis answered)
[receiver] user.deleted     ravi@example.com     -> DELETE /admin/identities/{id} -> 204
> DELETE /Users/e0f95375-83eb-4efb-b390-d432ab4411e3
< 200 ETag: "hn0893mr1q7m"
  {"userName": "ravi@example.com"}
  Kratos now: [('asha@example.com', 'inactive', ['Finance'])]

== 3. The receiver is down for maintenance; the IdP provisions Kabir
> POST /Users
< 201 ETag: "v34c1qqi6u7p"
  {"id": "e3648ea1-3f30-4eb5-a746-39b1c2e1602e", "userName": "kabir@example.com"}
  the SCIM POST took 9.0 s (Polis retried the webhook before answering)
  receiver back up. Kratos now: [('asha@example.com', 'inactive', ['Finance'])]

== 4. Polis's own view of the directory is still right
  GET /api/v1/dsync/users -> 200: [('asha@example.com', False), ('kabir@example.com', True)]

== 5. Reconciliation: compare Polis with Kratos and repair the drift
  missing in Kratos: kabir@example.com -> POST /admin/identities 201
  Kratos now: [('asha@example.com', 'inactive', ['Finance']), ('kabir@example.com', 'active', None)]

== 6. What Polis's SCIM endpoint does with a filter other than 'eq'
> GET /Users?filter=userName%20eq%20%22asha%40example.com%22
< 200 ETag: "gz1nimjbd3b7"
  {"totalResults": 1}
> GET /Users?filter=userName%20sw%20%22a%22
< 500
  {"non-JSON body": "Internal Server Error"}
```

### Reading the output

**Order of lines.** Every `[receiver]` line prints *before* the SCIM response it belongs to. That is synchronous delivery: Polis called the webhook, the receiver called Kratos, and only then did Polis answer the directory. The suspension reached Kratos within the 0.01 s the whole SCIM call took.

**Groups.** The Group `POST` contained Asha as a member, but Polis returned `"members": []` and emitted only `group.created`; the membership arrived with the later `PATCH` as `group.user_added`. Polis does not store members from a Group create (`DirectoryGroups.create`). Entra ID and Okta add members with `PATCH`, so this rarely bites, but a hand-written client must do the same. The ETag after the `PATCH` is identical to the create's ETag, so it cannot be used for optimistic concurrency.

**Suspension.** `active: false` became `state=inactive` plus a session revocation. `DELETE /admin/identities/{id}/sessions` returned 404 because Asha had no sessions; the receiver treats that as success ([[01 - Joiner, Mover, Leaver]] explains why both calls are needed).

**Delete.** Polis answered the SCIM `DELETE` with `200` and the user's body rather than RFC 7644's `204`. Directories accept either.

**The outage.** With the receiver stopped, the SCIM `POST` for Kabir took 9.0 s: the first attempt plus three retries 3 s apart, all inside the SCIM request. Then Polis answered `201` anyway. The directory believes Kabir is provisioned; Kratos has never heard of him; nothing will resend the event. A directory with a short timeout would instead have seen a failure and retried the whole `POST`, which Polis would reject as a duplicate.

**Reconciliation.** Polis's own store had Kabir (step 4). Comparing it with Kratos by the scoped `external_id` found the gap and created him. This is the repair path every event-driven design needs.

**Filters.** `userName eq` works; `userName sw "a"` returns `500 Internal Server Error`. Polis only implements `eq` ([[03 - SCIM Operations, Filtering and Pagination]]).

> [!danger] Production-critical: webhook delivery is best effort
> In its default mode, Polis drops a webhook event after three retries over about nine seconds, and the directory still gets a success. Run a scheduled reconciliation against `GET /api/v1/dsync/users` (or enable batch mode and monitor failed events), and alert when it finds drift.

### Design choices in the receiver

- **Scoped `external_id`.** `directory_id:user_id` means two customers' directories can never claim the same Kratos identity, even if their user IDs collide. A bare `externalId` from SCIM is only unique within one provisioning client (RFC 7643 §3.1).
- **Signature check with a clock window.** The HMAC proves the body came from Polis with the shared secret; the five-minute timestamp window limits replay. Compare with `hmac.compare_digest`, never `==`.
- **Groups to `metadata_admin`.** Group names land in admin-only metadata, where an authorization layer can read them; users cannot edit them ([[01 - Joiner, Mover, Leaver]]).
- **Arrays accepted.** In batch mode Polis posts an array of events; the receiver handles both shapes.

## In the homelab

The homelab has no external directory, so none of this is needed for the capstone's core. If you build the optional B2B extension ([[14 - Extending to Multi-Tenant B2B]]), Polis plus a receiver like this one, plus a reconciliation CronJob, is the pattern. Whether to run it there is your decision.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Leavers keep accounts and API keys | JIT only, nothing removes accounts |
| Some users never appear | Lost webhook events and no reconciliation |
| Directory provisioning is slow or times out | Synchronous webhooks to a slow receiver hold every SCIM request |
| Receiver rejects every event with 401 | Wrong webhook secret, clock skew beyond the window, or the body re-serialised before verifying |
| One customer's user takes over another's account | `external_id` not scoped per directory, or matching by email across tenants |
| Duplicate identities after an outage | Retries applied twice without idempotency (create by `external_id` must be idempotent) |
| Group memberships missing | Client sent members in the Group create; Polis ignores them |

## Debugging

- **Compare the three views**: the customer's directory, Polis's store (`/api/v1/dsync/users`), and Kratos (`/admin/identities`). The first place they differ is where the bug is.
- **Enable `log_webhook_events`** on the directory to record each delivery's status in Polis.
- **Time the SCIM calls**: a SCIM request that takes about 9 s against Polis means the webhook is failing and being retried.
- **Recompute the signature** by hand from the raw body and the `t` value when 401s appear.

## When to use which strategy

| Situation | Strategy |
|---|---|
| Consumer app, self-registration | JIT only (nothing to deprovision from) |
| Workforce or B2B app, customers have Entra ID or Okta | Push (SCIM) via Polis or your own endpoint, plus reconciliation |
| Internal app, on-premises directory, no SCIM | Scheduled pull from LDAP or the directory API |
| Need seconds-level removal | Event-driven, with reconciliation and short sessions |
| A small number of users, rare changes | JIT for joiners plus a manual or scripted leaver checklist ([[06 - Offboarding Done Completely]]) |
| Any delta-based design | Add reconciliation |

## Key takeaways

- JIT creates accounts at login and never removes them; push, pull and events can handle leavers.
- Delta-based designs (push, events) drift; a full reconciliation by a stable, scoped key repairs them.
- Ory Polis receives SCIM and emits signed webhooks; by default delivery is synchronous, retried three times 3 s apart, then dropped.
- Verify `Ory-Polis-Signature` (HMAC-SHA256 over `"<t>.<body>"`) with a timestamp window and constant-time comparison.
- Scope `external_id` per directory to keep tenants apart.
- Polis's SCIM endpoint ignores members in a Group create, supports only `eq` filters, and returns 200 on `DELETE`.

## Common misconceptions

- **"JIT provisioning handles deprovisioning when the user is removed from the IdP."** The app never hears about it; the user just stops logging in.
- **"Webhooks are reliable because they retry."** Retries have limits; Polis gives up after three.
- **"A 201 from the SCIM endpoint means the app has the user."** With Polis in between, it means Polis has the user.
- **"Reconciliation is only for migrations."** It is a permanent part of any event-driven provisioning design.
- **"`externalId` is globally unique."** It is unique only within one provisioning client.

## Self-check questions

1. Why does JIT provisioning fail the leaver case, and what would you pair it with?
2. In the captured output, why does each `[receiver]` line appear before the matching SCIM response?
3. What happened to Kabir in step 3, and what would have happened without step 5?
4. Why is the Kratos `external_id` set to `directory_id:user_id` and not the SCIM user ID alone?
5. What exactly does the receiver compute to verify a Polis webhook, and why the timestamp check?
6. Name two Polis behaviours that a hand-written SCIM client must work around.

> [!success]- Answers
> 1. The app only learns about users when they log in; a leaver stops logging in, so nothing tells the app to remove them. Pair it with SCIM push, scheduled pull, or at least a leaver checklist and short sessions.
> 2. Polis delivers webhooks synchronously inside the SCIM request, so the receiver processes the event and calls Kratos before Polis answers the directory.
> 3. The webhook failed four times (one attempt plus three retries, 3 s apart), Polis dropped the event and still returned 201. Without reconciliation, Kabir would exist in the directory and Polis but never in Kratos, with no error anywhere.
> 4. SCIM `externalId` and Polis user IDs are only unique within one directory. Scoping by directory stops a user from one tenant matching an identity from another.
> 5. HMAC-SHA256 with the webhook secret over the string `"<t>."` followed by the raw body, compared in constant time with the `s` value. The timestamp window limits replay of a captured webhook.
> 6. Any two of: members in a Group create are ignored (use `PATCH`); filters other than `eq` return 500; `DELETE` returns 200 not 204; no Bulk or discovery endpoints; ETags do not change on update.

## Exercises

1. Extend the reconciliation to repair state drift (step 5 only reports it) and to disable identities that are gone from the directory. Make it safe to run twice.
2. Run Polis with `DSYNC_WEBHOOK_BATCH_SIZE=10` and a cron interval, repeat the outage, and observe whether the failed event is retried later.
3. Add idempotency to `user.created`: if an identity with the same `external_id` exists, update instead of failing with 409.
4. Change the receiver to acknowledge with 200 immediately and process from an in-process queue. What does that change in the 9-second outage scenario, and what new failure does it introduce?

## What changed in your mental model?

Before: pick SCIM or webhooks and provisioning is solved. After: every strategy has a gap (JIT misses leavers, push and events lose deltas, pull lags), so good designs combine a fast path with a full reconciliation keyed on a stable, tenant-scoped ID. In the Ory stack, Polis is the SCIM receiver and its webhooks are best effort, so the reconciliation is your responsibility.

## Can you explain this to a teammate?

A teammate says "Polis sends us a webhook for every change, so we don't need a sync job." Walk them through step 3 of the output in two minutes, and propose the smallest reconciliation job that would have caught it.

## Red-team this design

> A B2B SaaS uses Polis for directory sync. The webhook receiver trusts any request on its internal URL and does not check signatures. It matches users across all tenants by email. It processes events synchronously and calls three downstream services before answering. There is no reconciliation job, because "Polis retries".

What can go wrong?

> [!success]- Discussion
> - **No signature check:** anyone who can reach the receiver (an SSRF bug elsewhere, a compromised pod) can create, promote or delete users.
> - **Email matching across tenants:** Mallory's tenant can provision `asha@example.com` and take over or merge with Asha's identity in another tenant. Scope by directory.
> - **Slow synchronous processing:** each SCIM request waits for three downstream calls; when one is slow, Polis's retries pile up, directories time out, and events are lost.
> - **No reconciliation:** after Polis's three retries the event is gone; the drift is permanent and silent.
> - **Leavers:** a lost `user.updated` with `active: false` leaves a suspended user active in your app, with no alert.

## Common interview and system-design question

*"Design provisioning for a B2B product whose customers use different identity providers."* A strong answer uses SSO with JIT for convenience, SCIM push (directly or through a receiver such as Ory Polis) for pre-provisioning and leavers, per-tenant credentials and tenant-scoped external IDs, signed and idempotent event handling with a queue, and a scheduled reconciliation that compares the receiver's store with the application's and alerts on drift. Strong candidates discuss timing (directory provisioning cycles), what happens during outages, and why email is not a cross-tenant key.

## What to build next

Continue with [[05 - Identity Resolution]] to decide what "the same user" means when records disagree. Then [[Lab 15 - SCIM Provisioning]] builds the full Polis-to-Kratos path with reconciliation.

**Next:** [[05 - Identity Resolution]]
