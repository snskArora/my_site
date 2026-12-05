#iam-ory #ory-stack #polis

# Polis Directory Sync

> [!abstract] What you will learn
> - Why single sign-on alone cannot remove a departed employee, and what directory sync adds.
> - How Polis Directory Sync gives each customer a SCIM 2.0 endpoint and turns their IdP's SCIM calls into signed webhook events for your app.
> - The event types, the payload, and how to verify the signature correctly, including replay protection Polis does not do for you.
> - A captured run in which a scripted SCIM client plays Okta or Entra ID: provisioning, group membership, deactivation, deletion, forged requests, and an outage of the receiving app.
> - Where the events must land in an open-source Ory deployment, since SCIM in Kratos is an Ory Network and OEL feature.
> - The delivery guarantees Polis 26.2.0 does and does not give, and how to reconcile.

## The problem

With SSO through Polis ([[01 - Ory Polis - Enterprise SSO as OAuth]]), Acme's employees sign in with Acme's IdP. When Ravi leaves Acme, Acme disables him in its IdP. He can no longer start a new SSO login. But your product may still hold an active Kratos session for him, an account with his data, API keys he created, and seats Acme is paying for. Nothing tells your product he left. [[01 - Joiner, Mover, Leaver]] and [[06 - Offboarding Done Completely]] explain why that gap is one of the most common findings in B2B security reviews.

SCIM (System for Cross-domain Identity Management, RFC 7643 for the schema and RFC 7644 for the protocol) closes it: the customer's IdP pushes user and group changes to an endpoint you provide ([[02 - SCIM Resources, Schemas and Endpoints]], [[03 - SCIM Operations, Filtering and Pagination]]). Implementing a SCIM server that copes with every IdP's quirks is real work. Kratos's own SCIM support is an Ory Network and OEL feature (root [[IAM and Ory/_landing|landing page]], editions table). Polis Directory Sync is the open-source route: Polis implements the SCIM server, stores the directory, and calls your webhook for every change.

## Concepts

| Term | Meaning |
|---|---|
| **Directory** | One customer's SCIM connection for one product: tenant, product, type, SCIM endpoint and bearer token, webhook URL and secret |
| **Directory type** | Which IdP dialect to expect: `azure-scim-v2` (Entra ID), `okta-scim-v2`, `onelogin-scim-v2`, `jumpcloud-scim-v2`, `generic-scim-v2`, or `google` (Google Workspace, polled through Google's API instead of SCIM) (`npm/src/directory-sync/types.ts`) |
| **SCIM endpoint** | `EXTERNAL_URL/api/scim/v2.0/<directory id>`; the IdP appends `/Users` and `/Groups` |
| **SCIM token** | A random bearer token per directory (`createRandomSecret(16)` in `DirectoryConfig.ts`), given to the customer's IT team |
| **Event** | `user.created`, `user.updated`, `user.deleted`, `group.created`, `group.updated`, `group.deleted`, `group.user_added`, `group.user_removed` |
| **Webhook** | Your HTTPS endpoint; Polis `POST`s each event as JSON, signed with the directory's webhook secret |

```mermaid
sequenceDiagram
    participant I as Acme's IdP (Okta, Entra ID)
    participant P as Polis Directory Sync
    participant A as Your app's webhook
    participant K as Kratos admin API
    I->>P: PATCH /api/scim/v2.0/{dir}/Users/{id} (Bearer SCIM token) active=false
    P->>P: update its own copy of the user
    P->>A: POST user.updated (Ory-Polis-Signature)
    A->>A: verify HMAC and timestamp
    A->>K: deactivate identity, delete sessions
    A-->>P: 200
    P-->>I: 200 updated user
```

The webhook call happens **inside** the SCIM request: Polis sends the event and waits before answering the IdP (`handleEventCallback` in `npm/src/directory-sync/utils.ts`, "Send the event to the webhook (synchronously)"), unless batching is enabled.

### The payload and its signature

The payload (`transformEventPayload` in `npm/src/directory-sync/scim/transform.ts`) is `{event, tenant, product, directory_id, data}`, where `data` for user events holds `id`, `first_name`, `last_name`, `email`, `active`, `roles` if present, and `raw` (the SCIM body as the IdP sent it); group events carry `id`, `name`, `raw`; membership events carry the user plus a `group` object.

The signature (`createSignatureString` in `npm/src/event/webhook.ts`): `t=<milliseconds since epoch>,s=<hex HMAC-SHA256 over "<t>.<JSON body>" with the webhook secret>`. Polis 26.2.0 sends it twice, in `BoxyHQ-Signature` and `Ory-Polis-Signature`. The Polis documentation names the header `Ory-Signature` ([Directory Sync webhooks](https://www.ory.com/docs/polis/directory-sync/webhooks), read 2026-11-29); the v26.2.0 code and the demo below show the other two names.

> [!warning] Trap
> Polis puts a timestamp into the signature but nothing on its side enforces freshness. If your receiver checks only the HMAC, an attacker who captures one webhook (from a log, a proxy, a misconfigured debug endpoint) can replay `user.created` or `group.user_added` forever. Reject signatures whose `t` is more than a few minutes old, and make event handling idempotent.

### Delivery guarantees

In the v26.2.0 code, the HTTP client retries a failed webhook 3 times, 3000 ms apart (`retry` and `retryDelay` in `npm/src/event/axios.ts`), all inside the SCIM request, and then drops the event ([[04 - Provisioning Strategies]] measured the resulting 9-second stall). The documentation read on 2026-11-29 said Polis "will not retry the webhook request"; read again on 2026-12-04 it matches the code: "Without batching, a webhook request that fails is retried up to 3 times, 3 seconds apart, and then dropped." Either way there is no durable delivery. With `DSYNC_WEBHOOK_BATCH_SIZE` set, events are queued in Polis's database and sent in batches by a background job instead (`npm/src/directory-sync/batch-events/queue.ts`); failed batches are marked `FAILED` with a retry counter. In both modes, Polis keeps its own copy of every user and group, readable through the admin API (`GET /api/v1/dsync/users`, `/groups`), which is what you reconcile against.

## Seeing it: a scripted IdP, Polis, and a webhook receiver

The demo runs Polis 26.2.0 (`boxyhq/jackson:26.2.0`, in-memory database). One Python standard-library script plays both sides: a SCIM client behaving like Okta or Entra ID, and the app's webhook receiver, which verifies signatures and applies events to an in-memory user table. Files: `demos/04-ory/05-02-polis-directory-sync/` (`run.sh`, `demo.py`).

The receiver's verification:

```python
def verify(header, raw, max_age_s=300):
    try:
        parts = dict(p.split("=", 1) for p in header.split(","))
        t, sig = int(parts["t"]), parts["s"]
    except Exception:
        return "malformed signature header"
    good = hmac.new(HOOK_SECRET.encode(), f"{t}.".encode() + raw, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(good, sig):
        return "bad signature"
    if abs(time.time() * 1000 - t) > max_age_s * 1000:
        return "too old (possible replay)"
    return ""
```

It verifies over the **raw request body**, never a re-serialised copy, and compares in constant time.

The SCIM client's calls, simplified for reading (placeholders such as `<ravi>` and `.../polis-events` stand for values the script tracks; the exact code is in `demo.py`):

```python
# the app registers a directory (Polis admin API)
call("POST", POLIS + "/api/v1/dsync", {"tenant": "acme.example.com", "product": "app", "name": "Acme Okta",
     "type": "generic-scim-v2", "webhook_url": ".../polis-events", "webhook_secret": HOOK_SECRET}, api_key=True)
# the IdP looks the user up, then creates users and a group (RFC 7644 §3.4.2.2 filter, §3.3 create)
call("GET", scim + '/Users?filter=userName eq "asha@example.com"', token=secret)
call("POST", scim + "/Users", {"schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"], "userName": email,
     "name": {"givenName": first, "familyName": last}, "emails": [{"value": email, "primary": True}], "active": True}, token=secret)
call("POST", scim + "/Groups", {"schemas": ["urn:ietf:params:scim:schemas:core:2.0:Group"], "displayName": "finance", "members": []}, token=secret)
call("PATCH", scim + "/Groups/<id>", {"schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
     "Operations": [{"op": "add", "path": "members", "value": [{"value": asha_id}]}]}, token=secret)
# Ravi leaves: deactivate (§3.5.2), then delete (§3.6)
call("PATCH", scim + "/Users/<ravi>", {"schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
     "Operations": [{"op": "replace", "value": {"active": False}}]}, token=secret)
call("DELETE", scim + "/Users/<ravi>", token=secret)
```

Then it tries a wrong SCIM token, uses the SCIM token against the admin API, replays a captured webhook with a ten-minute-old timestamp, tampers with a captured body, and finally shuts the receiver down and provisions one more user.

Output (Polis 26.2.0, Python 3.13, container under Podman 5.4.2, captured 2026-11-29). Two runs were identical except for the SCIM token and the signature timestamps, which are random or time-based; the script masks directory and user IDs as `{id}`:

```text
Polis {"version":"26.2.0"}
== 1. The app registers a directory for tenant acme.example.com (Polis admin API, Api-Key)
POST   /api/v1/dsync                                                            -> 201
   SCIM base URL for Acme's IdP: http://127.0.0.1:21560/api/scim/v2.0/<directory id>
   SCIM bearer token: COQFOa... (22 chars)

== 2. Acme's IdP (this script) provisions Asha and Ravi, the way Okta and Entra ID do it
GET    /api/scim/v2.0/{id}/Users?filter=userName%20eq%20%22asha%40example.com%2 -> 200
   app webhook: user.created      tenant=acme.example.com email=asha@example.com active=True
POST   /api/scim/v2.0/{id}/Users                                                -> 201
   app webhook: user.created      tenant=acme.example.com email=ravi@example.com active=True
POST   /api/scim/v2.0/{id}/Users                                                -> 201
   app webhook: group.created     tenant=acme.example.com name=finance
POST   /api/scim/v2.0/{id}/Groups                                               -> 201
   app webhook: group.user_added  tenant=acme.example.com email=asha@example.com active=True group=finance
PATCH  /api/scim/v2.0/{id}/Groups/{id}                                          -> 200
   app user table: {'asha@example.com': (True, ['finance']), 'ravi@example.com': (True, [])}

== 3. Ravi leaves Acme: the IdP deactivates him, later deletes him
   app webhook: user.updated      tenant=acme.example.com email=ravi@example.com active=False
PATCH  /api/scim/v2.0/{id}/Users/{id}                                           -> 200
   app webhook: user.deleted      tenant=acme.example.com email=ravi@example.com active=False
DELETE /api/scim/v2.0/{id}/Users/{id}                                           -> 200
   app user table: {'asha@example.com': (True, ['finance'])}

== 4. Credentials and signatures
GET    /api/scim/v2.0/{id}/Users                                                -> 401
GET    /api/v1/dsync/users?directoryId={id}                                     -> 401
   webhook headers Polis sent: {'BoxyHQ-Signature': 't=1795924054402,s=bc...', 'Ory-Polis-Signature': 't=1795924054402,s=bc...'}
   app webhook: REJECTED (too old (possible replay))
   replayed 10 min later: HTTP 401
   app webhook: REJECTED (bad signature)
   tampered body: HTTP 401

== 5. The app is down while the IdP provisions a new user
POST   /api/scim/v2.0/{id}/Users                                                -> 201
   the IdP sees success; the app saw nothing. app user table: ['asha@example.com']
GET    /api/v1/dsync/users?tenant=acme.example.com&product=app&directoryId={id} -> 200
   Polis's own copy (admin API), for reconciliation: [('asha@example.com', True), ('meera@example.com', True)]
```

### Reading the output

- **Ordering:** every webhook line is printed before the SCIM response line it belongs to. That is the synchronous delivery: the IdP waits while your webhook runs. A slow webhook makes the customer's provisioning slow, and some IdPs time out and retry, so handlers must be fast and idempotent.
- **Step 2:** the lookup by `userName` filter (RFC 7644 §3.4.2.2) came first, as real IdPs do before creating. Each create returned `201` and produced one `user.created` event; the group and its membership produced their own events.
- **Step 3:** deactivation arrived as `user.updated` with `active=False`. RFC 7643 defines `active` as "A Boolean value indicating the user's administrative status" and leaves "the definitive meaning" to the service provider, with suspension as the typical example (§4.1.1). Your app decides that `active=false` means "end every session now". Many IdPs deactivate and never delete, so handle `user.updated` with `active=false` as the main leaver signal. The `DELETE` returned `200`; RFC 7644 §3.6 says "In response to a successful DELETE, the server SHALL return a successful HTTP status code 204 (No Content)." Strict SCIM clients may complain.
- **Step 4:** the SCIM token is scoped to SCIM: it did not open the admin API, and a guessed token was refused. Both signature headers carried the same value. The receiver rejected the replayed event because of its timestamp (the HMAC was valid; Polis would never notice) and the tampered body because of its HMAC.
- **Step 5:** with the receiver down, the IdP still got `201`. Polis stored Meera, but the app never heard of her: Polis's three quick retries inside the request failed too, and nothing will resend the event. The admin API still lists her, which is how a nightly reconciliation finds the gap.

## What each party trusts

| Party | Trusts | Must make sure |
|---|---|---|
| Polis | The SCIM bearer token | It goes only to the customer's IT team, over TLS; rotate it if exposed |
| Your webhook | The HMAC with the webhook secret | Verify over raw bytes, check freshness, ignore duplicates |
| Your app | Events for tenant `acme.example.com` belong to Acme | Map `tenant` to your own tenant ID and never let one tenant's directory touch another's users |
| The customer | That deprovisioning in their IdP removes access in your product | Your handler actually ends sessions and revokes tokens, and reconciliation catches missed events |

## How it looks in Ory

Polis sends events; the identity changes happen in your app, through Kratos's admin API ([[10 - Admin APIs and Identity Management]]):

| Polis event | Kratos action |
|---|---|
| `user.created` | Optional pre-provisioning: `POST /admin/identities` with traits, no password, `metadata_admin` holding the Polis user ID and tenant; or do nothing and let SSO create the identity on first login ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]) |
| `user.updated`, `active=false` | `PATCH /admin/identities/{id}` setting `state` to `inactive` (Kratos identity states are `active` and `inactive`, `identity/identity.go`), then `DELETE /admin/identities/{id}/sessions` |
| `user.updated`, attribute changes | Update traits; watch for email changes that affect the SSO subject ([[05 - Identity Resolution]]) |
| `user.deleted` | Deactivate or delete the identity, per your retention rules |
| `group.user_added` / `removed` | Write or delete Keto tuples, for example `Team:finance#members@<identity id>` ([[06 - Keto Modeling Cookbook]]) |

Finding the Kratos identity for a Polis user needs a join key. The SSO subject from [[01 - Ory Polis - Enterprise SSO as OAuth]] is the SAML NameID, while SCIM gives a Polis user ID, an email and the IdP's own ID inside `raw`. Agree with the customer on one stable attribute that appears in both, and store it on the identity.

Both admin APIs involved, Kratos's and Polis's, have no authentication of their own (Kratos) or a static API key (Polis); keep both internal. Revoking Hydra tokens for a deactivated user is a separate step ([[06 - Offboarding Done Completely]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Departed employees keep access | Handler ignores `user.updated` with `active=false`; or webhook was down and nothing reconciles |
| Users appear twice | Pre-provisioned identity and SSO-created identity not linked (different join keys) |
| Every webhook rejected after a deploy | Signature verified over re-serialised JSON, or wrong header name (`Ory-Signature` from the docs instead of `Ory-Polis-Signature`) |
| Duplicate side effects (two welcome emails, two seats) | Handler not idempotent; IdP retried after a slow webhook |
| IdP shows provisioning errors or timeouts | Webhook slow or failing inside the synchronous SCIM call |
| Events from one customer change another's users | Handler trusts `email` alone without checking `tenant` |
| Replayed events accepted | No timestamp check |

## Debugging

- Enable webhook event logging on the directory (`log_webhook_events`) and look at the status Polis recorded for each event.
- `DSYNC_DEBUG_WEBHOOKS=true` makes Polis log every payload it sends (development only; it contains personal data).
- Compare Polis's copy (`GET /api/v1/dsync/users?tenant=...&product=...&directoryId=...`) with your own tables; differences are missed events.
- Replay a SCIM call by hand with the bearer token to see Polis's SCIM response ([[03 - SCIM Operations, Filtering and Pagination]]).

## When to use Polis Directory Sync

| Situation | Choice |
|---|---|
| B2B customers who require automatic deprovisioning, open-source Ory | Polis Directory Sync, webhook into your app, Kratos admin API |
| Ory Network or OEL with organizations | Kratos's own SCIM support ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]) |
| A handful of customers, deprovisioning by ticket is acceptable | Manual offboarding plus short sessions; add SCIM when a customer asks |
| Google Workspace customers | Polis `google` directory type (polling, not SCIM) |
| Events must never be lost | Batch mode plus periodic reconciliation against Polis's API |

## Key takeaways

- SSO lets people in; only provisioning tells you when they leave. Directory sync is the leaver signal.
- Polis gives each customer a SCIM endpoint and token, stores the directory, and posts signed events to your webhook.
- Verify `Ory-Polis-Signature` over the raw body and reject old timestamps; Polis does not prevent replays.
- Delivery is synchronous; in the default mode a failed webhook gets three retries 3 s apart inside the SCIM request and is then dropped. Reconcile against Polis's admin API.
- `user.updated` with `active=false` is the usual deprovisioning event; turn it into an inactive Kratos identity and deleted sessions.
- Polis 26.2.0 answers SCIM `DELETE` with `200` rather than RFC 7644's `204`.

## Common misconceptions

- **"Disabling the user in the IdP logs them out of our app."** Only if something tells your app; existing sessions keep working.
- **"The webhook signature stops replays."** Only if you check the timestamp.
- **"Polis retries failed webhooks."** In the default mode only three times, 3 s apart, inside the SCIM request; after that the event is gone.
- **"Directory sync replaces SSO."** It manages accounts; SSO still authenticates people.
- **"SCIM delete is how leavers arrive."** Most IdPs send a deactivation first, and some never delete.

## Self-check questions

1. What gap does directory sync close that SSO cannot?
2. Over which exact bytes is the Polis signature computed, and with which key?
3. Why did the replayed webhook in step 4 have a valid HMAC, and what rejected it?
4. Why are webhook lines printed before the SCIM responses?
5. What happened to Meera in step 5, and how would you notice?
6. Which Kratos admin calls turn a deactivation event into "no access", and what else must be revoked?

> [!success]- Answers
> 1. It tells your product when the customer deactivates or deletes someone, so existing sessions, accounts and tokens can be ended; SSO only controls new logins.
> 2. Over `"<t>."` followed by the JSON request body, HMAC-SHA256 with the directory's webhook secret; `t` is the millisecond timestamp in the header.
> 3. The script signed it with the real secret, as a captured webhook would have been. The receiver's freshness check rejected the ten-minute-old timestamp.
> 4. Polis calls the webhook synchronously while handling the SCIM request and answers the IdP only afterwards.
> 5. Polis stored her and answered `201`, but the webhook failed, Polis's three quick retries failed too, and the event was dropped. Reconciling the app's users against Polis's `GET /api/v1/dsync/users` shows the difference.
> 6. `PATCH /admin/identities/{id}` with `state: inactive` and `DELETE /admin/identities/{id}/sessions`. Hydra tokens and consents, API keys and any app-level credentials must also be revoked.

## Exercises

1. Extend the receiver so that `user.updated` with `active=false` calls a real Kratos admin API: set the identity inactive and delete its sessions. Verify with a session token that stops working.
2. Make the receiver idempotent: store processed event hashes and ignore duplicates. Then replay a fresh event twice.
3. Restart Polis with `DSYNC_WEBHOOK_BATCH_SIZE=10` and `DSYNC_WEBHOOK_BATCH_CRON_INTERVAL=5`, take the receiver down, provision a user, bring it back, and observe what is delivered.
4. Write a reconciliation job that compares Polis's users with Kratos identities for one tenant and prints additions, deactivations and deletions.
5. Do [[Lab 15 - SCIM Provisioning]], which wires this into a complete app.

## What changed in your mental model?

Before: user lifecycle meant SSO plus a manual offboarding ticket. After: the customer's IdP is the source of truth, and SCIM is how it pushes changes. Polis turns those pushes into events, but delivering an event is not the same as revoking access: your handler, its signature and freshness checks, its idempotency and a reconciliation loop decide whether a leaver really leaves.

## Can you explain this to a teammate?

A teammate says "we verify the webhook signature, so the events are trustworthy and complete". Using steps 4 and 5, explain in two minutes what the signature does not give you, and what to add.

## Red-team this design

> The webhook receiver verifies `Ory-Signature` by parsing the JSON body, re-serialising it and computing the HMAC; when the header is missing it logs a warning and processes the event anyway "to be lenient with header names". It handles only `user.deleted`. The SCIM token was sent to the customer by email and is also printed in the onboarding page. The receiver is a public endpoint without rate limiting.

What can go wrong?

> [!success]- Discussion
> - **Wrong header name and lenient fallback:** Polis 26.2.0 sends `Ory-Polis-Signature` and `BoxyHQ-Signature`, so every real event takes the "missing header" path; anyone can post forged `user.created` or `group.user_added` events to the public endpoint.
> - **Re-serialised JSON:** even with the right header, key order or whitespace differences break verification, which encourages more leniency.
> - **Only `user.deleted`:** deactivations, the common leaver signal, are ignored; departed users keep access.
> - **SCIM token in email and on a page:** anyone who sees it can provision users into the tenant through Polis, generating genuine, correctly signed events.
> - **No freshness, no idempotency, no rate limit:** replays and floods.
> - **Better design:** verify `Ory-Polis-Signature` over raw bytes, reject missing or stale signatures, handle `active=false`, make handlers idempotent, deliver the SCIM token through a setup link or the customer's admin portal, rotate it, and reconcile nightly.

## Common interview and system-design question

*"A B2B customer requires that when they remove an employee from Okta, that person loses access to your product within minutes. How do you build it?"* A strong answer uses SCIM provisioning, explains the SCIM endpoint and token per customer, and turns deactivation and deletion into ending sessions, revoking tokens and disabling the account. It covers webhook verification with replay protection, idempotency, synchronous versus queued delivery, and reconciliation for missed events. Strong candidates name the join key between SSO subject and SCIM user, tenant isolation, and the difference between deactivation and deletion.

## What to build next

Do exercise 1: closing the loop from a SCIM deactivation to a dead Kratos session is the point of this chapter. Then read [[03 - Ory Network vs Self-Hosted vs Enterprise License]] to see what the hosted and licensed editions do for you here.

**Next:** [[03 - Ory Network vs Self-Hosted vs Enterprise License]]
