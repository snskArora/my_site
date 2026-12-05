#iam-ory #foundations

# Authentication, authorization and auditing

> [!abstract] What you will learn
> - The three questions every access-controlled system answers: *who are you*, *what may you do*, and *what did you do*, and why they must stay separate.
> - Where each decision is made, how often, and what state it relies on.
> - The difference between `401 Unauthorized` and `403 Forbidden`, which is exactly the difference between failed authentication and failed authorization.
> - The most common authorization bugs (broken object-level and function-level authorization, stale decisions, confused deputies) and why authentication cannot prevent them.
> - What a useful audit event contains.
> - Which Ory component owns which question.

## The problem

Here is a bug that ships every week somewhere. An API has `GET /invoices/{id}`. The handler checks that the request has a valid session (the user is logged in) and returns the invoice with that ID. Asha, logged in, requests `/invoices/1001`, sees her invoice, changes the URL to `/invoices/1002`, and sees Ravi's.

The developer did "auth". They checked authentication. They never checked authorization: whether *this* principal may read *this* invoice. The two are often shortened to the same four letters, which is half the reason they get confused. This chapter separates them, adds the third question that incident responders care about, and shows where each one lives in a running system.

## The mental model: an office building

- **At the front desk** (authentication), a guard checks your ID card against your face and gives you a visitor badge. This happens once per visit. After that, the badge stands in for the check: nobody re-examines your ID at every door.
- **At each door** (authorization), a reader decides whether *your badge* may open *this door* at *this time*. This happens at every door, every time. Having a badge does not open every door.
- **The building log** (auditing) records who entered, which doors they tried, which opened and which refused, and when. Nobody uses it to let people in. It is for working out afterwards what happened.

Map that onto software:

| Building | Software | Frequency | Output |
|---|---|---|---|
| Guard checks ID | **Authentication**: the claimant proves control of a credential | Once per login, plus re-authentication for sensitive actions | A session, or a token, that identifies a principal |
| Badge | **Session** or **token** | Carried on every request | Lets each request be attributed to a principal without re-checking the credential |
| Door reader | **Authorization**: may this principal perform this action on this resource, in this context? | Every request, often several times per request | Allow or deny |
| Building log | **Auditing** (also called *accounting*) | Every security-relevant event | An immutable record |

The term **AAA** (authentication, authorization and accounting) comes from network access control, where protocols such as RADIUS were designed around those three functions. In application security, "accounting" is usually called auditing.

## Definitions

**Authentication** is the process by which a claimant proves possession and control of one or more authenticators bound to a subscriber account, to show that they are the subscriber associated with that account ([NIST SP 800-63-4 glossary](https://pages.nist.gov/800-63-4/sp800-63.html)). In plain terms: proving you are the same party that the credential was issued to. It establishes a principal. It says nothing about what that principal may do.

**Authorization** is deciding whether a principal may perform an action on a resource. Its inputs are:

- **Subject**: who is asking (the principal, plus attributes such as roles, groups and department).
- **Action**: what they want to do (`read`, `delete`, `approve`).
- **Resource**: what they want to do it to (`invoice:1002`, `dashboard:infra`).
- **Context**: everything else that matters, such as time, network location, how strongly the user authenticated, whether the account is suspended, and the tenant.

Its output is a decision: allow or deny, sometimes with conditions such as "allow, but only after re-authentication".

**Auditing** is recording security-relevant events so that you can later answer *who did what, to what, when, from where, and was it allowed*.

## The request pipeline

```mermaid
flowchart LR
    R["Incoming request<br/>Cookie: session=s-7f3a"] --> AN{"Authenticate<br/>Is the session valid?<br/>Who is this?"}
    AN -- "no" --> E401["401 Unauthorized"]
    AN -- "yes: principal user:asha" --> AZ{"Authorize<br/>May user:asha DELETE report:42?"}
    AZ -- "deny" --> E403["403 Forbidden<br/>(or 404 to hide existence)"]
    AZ -- "allow" --> H["Handler runs"]
    AN -. "audit: authn failure" .-> L[("Audit log")]
    AZ -. "audit: decision" .-> L
    H -. "audit: action performed" .-> L
```

In architecture language, the place that enforces a decision is a **policy enforcement point** (PEP) and the place that computes it is a **policy decision point** (PDP). The terms come from access-control standards such as XACML and NIST's attribute-based access control guide ([NIST SP 800-162](https://csrc.nist.gov/pubs/sp/800/162/upd2/final)). In a small app, both are the same function. In a larger system, the PEP may be middleware or an API gateway, and the PDP a separate service such as Ory Keto. Separating them is what lets many services ask one authority the same question and get a consistent answer.

### 401 versus 403: HTTP already encodes the difference

HTTP's status codes map exactly onto the two failures:

- **`401 Unauthorized`** means the request lacks valid *authentication* credentials. Despite its name, it is about authentication. The server must send a `WWW-Authenticate` header with at least one challenge saying how to authenticate ([RFC 9110, section 15.5.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.2)).
- **`403 Forbidden`** means the server understood the request and refuses it. If credentials were provided, the server considers them insufficient. The client should not retry with the same credentials ([RFC 9110, section 15.5.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.4)).
- **`404 Not Found`** may be used instead of 403 when the server wants to hide that the resource exists at all (same section). Returning 404 for "exists but not yours" prevents Mallory from learning which invoice IDs are real.

> [!warning] Trap
> Returning `401` for an authorization failure causes clients to discard a perfectly valid session and send the user to log in again, often in a loop, because logging in again will not change the answer. Returning `403` for an expired session stops clients from refreshing it. Getting these two codes right is one of the cheapest ways to make identity bugs easier to debug.

## Hands-on: the three questions in sixty lines of Go

This server uses a hard-coded session table to keep the focus on the pipeline. Authentication is middleware that turns a cookie into a principal. Authorization is a per-route check of the principal's roles. Every decision is written to a JSON audit log with Go's standard `log/slog`.

```go
package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
)

type principal struct {
	ID    string
	Roles map[string]bool
}

type ctxKey struct{}

var sessions = map[string]principal{
	"s-7f3a": {ID: "user:asha", Roles: map[string]bool{"viewer": true}},
	"s-91bc": {ID: "user:ravi", Roles: map[string]bool{"viewer": true, "admin": true}},
}

var audit = slog.New(slog.NewJSONHandler(os.Stdout, nil))

func authenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie("session")
		p, ok := principal{}, false
		if err == nil {
			p, ok = sessions[c.Value]
		}
		if !ok {
			audit.Info("authn", "outcome", "fail", "path", r.URL.Path)
			http.Error(w, "who are you?", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, p)))
	})
}

func authorize(role string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p := r.Context().Value(ctxKey{}).(principal)
		allowed := p.Roles[role]
		audit.Info("authz", "subject", p.ID, "action", r.Method, "resource", r.URL.Path,
			"required_role", role, "decision", map[bool]string{true: "allow", false: "deny"}[allowed])
		if !allowed {
			http.Error(w, "you may not do that", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /reports", authorize("viewer", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("report list\n"))
	}))
	mux.HandleFunc("DELETE /reports/{id}", authorize("admin", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("deleted " + r.PathValue("id") + "\n"))
	}))
	http.ListenAndServe("127.0.0.1:8081", authenticate(mux))
}
```

> [!example] Captured: Go 1.27.4, 2026-11-28 (response headers other than the status line removed; the times in the audit log differ on every run)
> ```text
> $ curl -i http://127.0.0.1:8081/reports
> HTTP/1.1 401 Unauthorized
> who are you?
> $ curl -i -b session=s-7f3a http://127.0.0.1:8081/reports
> HTTP/1.1 200 OK
> report list
> $ curl -i -X DELETE -b session=s-7f3a http://127.0.0.1:8081/reports/42
> HTTP/1.1 403 Forbidden
> you may not do that
> $ curl -i -X DELETE -b session=s-91bc http://127.0.0.1:8081/reports/42
> HTTP/1.1 200 OK
> deleted 42
> ```
> The audit log the server wrote during those four requests:
> ```json
> {"time":"2026-11-28T19:32:52.124414982+05:30","level":"INFO","msg":"authn","outcome":"fail","path":"/reports"}
> {"time":"2026-11-28T19:32:52.132744973+05:30","level":"INFO","msg":"authz","subject":"user:asha","action":"GET","resource":"/reports","required_role":"viewer","decision":"allow"}
> {"time":"2026-11-28T19:32:52.140323741+05:30","level":"INFO","msg":"authz","subject":"user:asha","action":"DELETE","resource":"/reports/42","required_role":"admin","decision":"deny"}
> {"time":"2026-11-28T19:32:52.1468732+05:30","level":"INFO","msg":"authz","subject":"user:ravi","action":"DELETE","resource":"/reports/42","required_role":"admin","decision":"allow"}
> ```

What to notice:

- Asha's DELETE was **authenticated** (her session is valid; the server knows exactly who she is) and **not authorized** (she lacks `admin`). The response is 403, and her session remains valid.
- The demo's 401 omits the `WWW-Authenticate` header that RFC 9110 requires. Real cookie-based web apps usually redirect to a login page instead of returning 401. APIs that use bearer tokens send `WWW-Authenticate: Bearer` ([RFC 6750, section 3](https://www.rfc-editor.org/rfc/rfc6750#section-3)), which Module 03 covers.
- Role checks are the simplest authorization model, and they already fall short here: nothing stops a `viewer` from reading every report, including other teams'. Object-level checks fix that, and they are where the next section starts.

## The authorization bugs authentication cannot prevent

The [OWASP API Security Top 10 (2023)](https://owasp.org/API-Security/editions/2023/en/0x11-t10/) puts authorization failures at positions 1, 3 and 5. All three happen to fully authenticated users.

| Bug | What happens | Example | Fix |
|---|---|---|---|
| **Broken object-level authorization** (BOLA, also called insecure direct object reference or IDOR) | The code checks that the user is logged in, not that the object belongs to them | `GET /invoices/1002` returns Ravi's invoice to Asha | Check the relationship between principal and object on every access: `WHERE id = ? AND tenant_id = ?`, or ask a permission service |
| **Broken object property-level authorization** | The user may access the object but not every field of it | A `PATCH /users/me` that accepts `{"role":"admin"}` (mass assignment) | Allow-list the fields each role may read or write |
| **Broken function-level authorization** | Admin endpoints are hidden from the UI but not protected on the server | `POST /admin/users/7/disable` works for any logged-in user | Enforce on the server, per route, deny by default |
| **Stale authorization** | Permissions are decided at login and frozen into a long-lived session or token | Ravi is demoted, but his 30-day token still says `admin` | Short token lifetimes, check live permissions for sensitive actions, revoke on change |
| **Confused deputy** | A privileged service performs an action on behalf of a caller without checking that the *caller* is allowed | A file-conversion service with read access to every bucket converts whatever path the user sends | Pass the caller's identity through and authorize against it, not against the service's own rights |

> [!danger] Production-critical
> Every request that touches a specific object must be authorized against that object. A valid session or token tells you *who*; it never tells you *whether*. Deny by default, and make allowing something the code path that needs an explicit decision.

### Authorization can depend on how someone authenticated

Authentication and authorization are separate decisions, but authorization often takes the *result* of authentication as input. "Ravi may delete a backup, but only if he authenticated with two factors in the last ten minutes" is an authorization rule whose context includes the session's assurance level and age. This is called **step-up authentication**, and Module 03 covers it in [[05 - Session Lifetimes, Reauthentication and Step-Up]]. The separation still holds: the authentication system reports *how* Ravi logged in, and the authorization system decides whether that is enough.

## Auditing: what a useful event contains

An audit log exists to answer questions after the fact, often months later, often during an incident, often in front of someone who is not an engineer. Design the events for those questions:

| Field | Why | Example |
|---|---|---|
| Timestamp with time zone, from a synchronised clock | Ordering across systems | `2026-11-28T19:32:52.140+05:30` |
| Event type | Filtering | `authz.decision`, `session.created`, `credential.removed` |
| Subject *and* actor | Delegation and impersonation make them differ | `subject=user:asha`, `actor=user:ravi (impersonating)` |
| Action and resource | What was attempted | `DELETE report:42` |
| Outcome and reason | Allowed or denied, and which rule decided | `deny: requires role admin` |
| Authentication context | How strongly the subject was authenticated | `session=sess-laptop aal=aal2 methods=password,totp` |
| Source | Where the request came from | client IP (as seen after your trusted proxies), user agent |
| Correlation ID | Joining this event to application logs and traces | `trace_id=4bf92f35...` |

Rules that make audit logs trustworthy, drawn from the [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html):

- **Never log secrets.** No passwords, no session IDs, no access or refresh tokens, no TOTP codes, no full authorization headers. A log of session IDs is a list of logins waiting to be stolen.
- **Ship events off the machine that produced them**, to a store the producing service cannot modify. An attacker who compromises a server should not be able to erase their tracks.
- **Log denials as well as successes.** A burst of denied requests against sequential IDs is what a BOLA probe looks like.
- **Agree on retention.** Retention is often set by contracts and regulation. India's CERT-In directions of 2022 include log-retention requirements, covered in [[09 - India Context for Identity Systems]].

## How it looks in Ory

Each Ory component owns one of these questions, which is one reason the stack is split into several services:

| Question | Ory component | What it does |
|---|---|---|
| Who are you? (authentication, identity management) | **Kratos** | Registration, login, MFA, sessions, recovery. Answers "which identity is this session for?" through its `/sessions/whoami` endpoint. |
| May this app act on your behalf? (delegated authorization) | **Hydra** | OAuth 2.0 and OpenID Connect: issues tokens that let *applications* call APIs on a user's behalf, within granted scopes. It does not decide what the *user* may do inside your app. |
| May this principal do this to this object? (authorization) | **Keto** | A permission service (a PDP). Stores relationships such as "Asha is an editor of folder X" and answers check requests. |
| Enforce at the edge | **Oathkeeper** | An identity and access proxy (a PEP). For each request it can authenticate (for example by asking Kratos about a session cookie), authorize (for example by asking Keto), and pass identity headers upstream. |
| What happened? | All of them | Each component logs its own events. Kratos can call your code through web hooks at points in its flows, which is one way to produce your own audit events. Module 07 covers wiring this into an observability stack. |

> [!warning] Trap
> OAuth scopes issued by Hydra are not your application's permission model. A token with scope `invoices:read` means the user allowed *this client application* to read invoices on their behalf. It does not mean the user may read *every* invoice, or any particular one. Your API still has to authorize the object. Module 03 returns to this in [[04 - Scopes, Consent and Grants]].

## Security notes

- Put authentication in shared middleware so no route can forget it. Put authorization as close to the data as practical, because only the code that loads invoice 1002 knows that it belongs to Ravi.
- Gateways (Oathkeeper, Envoy Gateway) are good at coarse authorization: "only authenticated users from this tenant may reach this API". They cannot do object-level checks unless they understand your data model. Do not let a gateway become the only authorization layer.
- Prefer 404 over 403 for objects the principal should not know exist.
- Make the authorization decision observable: log the rule that decided, not just the outcome.

## Debugging

| Symptom | First question | Usually |
|---|---|---|
| Login loop: log in, land, get sent back to login | Is the app returning 401 (or redirecting to login) for an authorization failure? | Wrong status code, or a missing permission that logging in again cannot fix |
| A user sees data they should not | Is there an object-level check on this code path? | BOLA |
| A demoted user still has access | Where was the permission decided, and when? | Roles frozen into a long-lived token or session cache |
| "It works for admins" | Is the endpoint checking a role or a relationship? | A role check standing in for an object check |
| An incident review cannot say who did it | Does the audit event have subject, actor and authentication context? | Only a user ID was logged, or nothing was |

## When to separate, and how far

In a single small app, authentication middleware plus authorization checks in handlers plus structured audit logging is enough. Separate the authorization *decision* into a service such as Keto when several services need the same answers, when permissions depend on relationships (folders, teams, organizations), or when you need to answer "who can access this?" across the system. Separate *enforcement* into a gateway when many upstream services should share the same coarse checks. Module 05 has patterns for each step.

## Key takeaways

- Authentication answers *who*, once per login. Authorization answers *may they*, on every request. Auditing records both, for later.
- A session or token is the result of authentication. It never implies authorization.
- `401` means "authenticate (again)"; `403` means "you are authenticated, and the answer is no". `404` can hide existence.
- The top API vulnerabilities are authorization bugs that happen to fully authenticated users: object-level, property-level and function-level.
- Authorization may consume authentication context (assurance level, session age), which is how step-up works.
- Audit events need subject and actor, action and resource, outcome and reason, authentication context, source and a correlation ID, and never secrets.
- In Ory: Kratos authenticates, Keto authorizes, Oathkeeper enforces at the edge, and Hydra handles delegated authorization for applications.

## Common misconceptions

- **"We have auth, so we are secure."** "Auth" usually means authentication. Authorization is the harder half and the one most often missing.
- **"401 means the user is not allowed."** 401 means not authenticated. Not allowed is 403.
- **"Hiding a button is access control."** The server must enforce every rule; the UI only reflects it.
- **"The API gateway handles authorization."** It can handle coarse rules. Object-level authorization needs knowledge only your service has.
- **"OAuth scopes are permissions."** Scopes limit what a client application may do on a user's behalf. They do not replace your app's own authorization.
- **"Audit logs are just application logs."** Audit logs need different fields, integrity guarantees and retention, and must never contain secrets.

## Self-check questions

1. Asha's token is valid, but she gets a 403 on `DELETE /reports/42`. Should the client send her to log in again? Why?
2. Why is BOLA not prevented by stronger authentication such as passkeys?
3. What is the difference between a policy decision point and a policy enforcement point? Give one Ory component for each.
4. A teammate wants to put every role a user has into a token that lasts 30 days. What goes wrong when roles change, and what are two mitigations?
5. Name four fields an audit event must have that an ordinary application log line usually lacks.
6. When would you return 404 instead of 403?

> [!success]- Answers
> 1. No. 403 means she is authenticated and refused. Logging in again yields the same principal and the same refusal, so the user gets a loop. Show an access-denied message instead.
> 2. BOLA happens to correctly authenticated users. The server knows exactly who Asha is; it simply never checks whether invoice 1002 is hers.
> 3. The PDP computes the allow/deny decision (Keto). The PEP enforces it on the request path (Oathkeeper, or your own middleware).
> 4. Permissions stay frozen for up to 30 days after a demotion, so the token keeps working with the old rights. Mitigations: short-lived access tokens with refresh; check live permissions for sensitive actions instead of trusting token claims; revoke the user's sessions and tokens when roles change.
> 5. Any four of: actor as distinct from subject, the resource acted on, the decision and the rule that made it, the authentication context (assurance level and methods), a correlation ID, a source address as seen after trusted proxies.
> 6. When the existence of the resource is itself sensitive, for example invoice or user IDs, so that Mallory cannot enumerate which IDs exist.

## Exercises

1. Extend the Go demo so each report has an owner. Make `GET /reports/{id}` return 404 unless the principal owns the report or has `admin`. Log the rule that decided.
2. Add `WWW-Authenticate: Bearer realm="reports"` to the 401 response and look at how `curl -v` shows it.
3. Take an API you work on. List every route and mark which ones have an object-level authorization check. Any unmarked route that takes an ID is a BOLA candidate.

## What changed in your mental model?

Before: "auth" is one thing that happens at login. After: authentication happens once and produces a principal; authorization happens on every request and consumes the principal, the action, the resource and the context; auditing records both, with the actor as well as the subject. HTTP has distinct status codes for each failure, and most real vulnerabilities live in authorization, after a perfectly good login.

## Can you explain this to a teammate?

Explain, using the office-building analogy and then the Go demo, why a valid session is not enough to serve `GET /invoices/1002`. Your explanation must name BOLA, say what check is missing, and say which status code to return when the check fails.

## Red-team this design

> An internal API sits behind a gateway that validates the user's session cookie and adds an `X-User-Id` header. Services trust that header. The admin UI hides the "Export all customers" button from non-admins; the export endpoint is `POST /api/customers/export`. The audit log records `user_id`, `path` and `status`.

What can Mallory, a logged-in non-admin employee, do? What else could go wrong with the header? What will the incident responders be unable to answer?

> [!success]- Discussion
> Mallory can call `POST /api/customers/export` directly, because only the button is hidden (broken function-level authorization). If any route to the services bypasses the gateway, for example a misconfigured internal load balancer or a service reachable from another pod, anyone can send `X-User-Id: <admin id>`; services must only accept that header from the gateway (network policy, mTLS or a signed token instead of a plain header). The audit log lacks the decision and its reason, the actor, the authentication context and a correlation ID, so responders cannot tell whether an admin exported the data or a non-admin was wrongly allowed to.

## Common interview and system-design question

*"Where should authorization logic live in a microservices architecture?"* A strong answer layers it: coarse checks at the gateway (authenticated, right tenant, right audience), object-level checks in each service because only the service knows object ownership, a shared PDP (such as Keto, OpenFGA or OPA) when rules are relational or cross-service, identity propagated as a verifiable token rather than a trusted header, and decisions logged with their reason.

## What to build next

Add per-object ownership to the Go demo (exercise 1), then replace the in-memory role map with a function `allowed(subject, action, object) bool`. That function signature is the shape of every permission service you will meet, Keto included. You will replace its body with a Keto call in [[Lab 10 - Multi-Tenant Authorization in Keto]].

**Next:** [[03 - Users, Identities, Accounts and Sessions]]
