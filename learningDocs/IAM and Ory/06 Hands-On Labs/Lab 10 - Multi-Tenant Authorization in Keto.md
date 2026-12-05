#iam-ory #labs #keto

# Lab 10 - Multi-tenant authorization in Keto

> [!abstract] What you will learn
> - How to build a multi-tenant documents API on Kratos v26.2.0 and Keto v26.2.0 in which two customer organizations can never see each other's data, even when someone makes a mistake.
> - Why every Keto object ID carries its tenant (`acme/q3-plan`), and why the tenant comes from the Kratos identity's admin-only `metadata_public`, never from the request.
> - How a tenant guard in the Ory Permission Language (every permission ANDed with "is a member of this object's tenant") turns a mistaken cross-tenant share into a harmless row.
> - What Keto's write API accepts without any credentials or model validation, and why the application, not Keto, must validate every relationship it writes.
> - How the read depth limit silently denies a document's owner at the default setting, and how to find the depth your model needs.
> - How to test the model in CI (continuous integration) and how to remove a whole tenant when Keto cannot delete by prefix.

## Objective

Acme and Globex are two customers of the same SaaS (software as a service) product. Asha and Ravi work at Acme (Ravi is Acme's administrator); Mallory works at Globex. All three use one documents API, `api.example.com`. Build it so that:

1. A user can only name documents of their own tenant, whatever they put in the URL.
2. A relationship that crosses tenants by mistake (a bug, a bad import) grants nothing.
3. Every relationship the API writes is validated by the API, because Keto validates almost nothing.
4. The model is tested before deployment, and its depth limit is set from measurements.

Then break it on purpose and watch which layer holds. The design follows [[07 - Fine-Grained Permissions with Keto]] and [[04 - Multi-Tenant B2B SaaS with Customer IdPs]]; the attacks come from [[11 - Threat Model - Multi-Tenant SaaS]].

> [!warning] Lab configuration
> Keto's read and write APIs and Kratos's admin API have no authentication; they listen on `127.0.0.1` only. Kratos runs over plain HTTP with session tokens (no browser) to keep the lab about authorization. Everything is in memory.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Kratos v26.2.0 binary from `demos/build-ory.sh` (or `ORY_BIN=/dir/with/kratos`), Docker or rootless Podman with `oryd/keto:v26.2.0`, Go 1.27 with the Ory Go SDK (software development kit) modules from [[09 - Integrating Keto into Apps and Gateways]] in the module cache (`GOPROXY=off`), Python 3 and curl. No browser, no Kubernetes.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock`. The Keto containers use host networking, which works with both.
- Reading: [[03 - Namespaces, Relations, Tuples and Subject Sets]], [[04 - The Ory Permission Language]], [[05 - Check, Expand, List and Graph Traversal]] and [[06 - Keto Modeling Cookbook]].
- Ports 23920 to 23930 free on `127.0.0.1`.

All files are in `demos/06-labs/lab-10-keto-tenants/`.

## Architecture

```mermaid
flowchart LR
    subgraph Callers
        A["Asha (acme)"]
        R["Ravi (acme admin)"]
        M["Mallory (globex)"]
    end
    API["tenantdocs: api.example.com, 127.0.0.1:23930 (Go)"]
    KP["Kratos public :23920"]
    KA["Kratos admin :23921"]
    KR["Keto read :23922"]
    KW["Keto write :23923"]
    KD["Keto with default depth :23926 (comparison only)"]
    Job["Ravi's provisioning script and a buggy import job"]
    Callers -->|"Authorization: Bearer session token"| API
    API -->|"whoami: identity ID and metadata_public.tenant"| KP
    API -->|"share: look up the target's tenant"| KA
    API -->|"check, batch check"| KR
    API -->|"relationships it has validated"| KW
    Job -->|"no credentials needed"| KW
```

The trust boundaries:

| Boundary | What crosses it | Who must check |
|---|---|---|
| Caller to API | A session token, a document name, a user ID to share with | The API: authenticate with Kratos, take the tenant from the identity, validate names |
| API to Kratos | The token; back comes the identity with `metadata_public.tenant` | Kratos; only an admin can change `metadata_public` |
| API to Keto read | `Doc:acme/q3-plan#view@User:<id>` | Keto evaluates the model; the API fails closed on errors |
| Anyone to Keto write | Any relationship at all | Nobody: the write port has no authentication and no model validation, so only trusted writers may reach it |

The request flow for `GET /docs/q3-plan` as Asha:

```mermaid
sequenceDiagram
    participant A as Asha
    participant API as tenantdocs
    participant K as Kratos
    participant KT as Keto read
    A->>API: GET /docs/q3-plan, Authorization: Bearer token
    API->>K: GET /sessions/whoami, X-Session-Token
    K-->>API: identity id, metadata_public.tenant = "acme"
    Note over API: object = "acme/" + "q3-plan" (name checked against ^[a-z0-9][a-z0-9-]{0,62}$)
    API->>KT: check Doc:acme/q3-plan#view@User:asha-id
    KT-->>API: allowed
    API-->>A: 200, content of acme/q3-plan
```

### Design decisions

| Decision | Why | Alternative and its problem |
|---|---|---|
| Tenant in Kratos `metadata_public`, set by Ravi's provisioning through the admin API | Users cannot change it: a settings flow ignores `metadata_public` but accepts trait changes ([[11 - Threat Model - Multi-Tenant SaaS]] captured this) | A `tenant` trait (user-editable), or the email domain (anyone can register `x@acme.example.com`) |
| Tenant-qualified object IDs (`acme/q3-plan`, `acme/finance`) | Keto object IDs are global per namespace; without a prefix, two tenants' `q3-plan` are the same object ([[11 - Threat Model - Multi-Tenant SaaS]] step 4) | UUIDs for every object: also unique, but cannot be scoped by the API from the URL |
| The API builds the object ID from the session's tenant and the URL name | A caller can only name objects in their own tenant | Taking a full object ID or a tenant from the request |
| Tenant guard ANDed into every permission | A mistaken cross-tenant relationship grants nothing | Relying on the API alone: one bug in any writer leaks data |
| Strict mode on (`experimental_strict_mode: true`) | Recommended by [[04 - The Ory Permission Language]] | Lenient mode also matches rows on permission names |
| `limit.max_read_depth: 10` | Measured in step 8: the default 5 denies owners in this model | Leaving the default |
| API validates every write (tenant of the share target, names) | Keto's write API checks the namespace only (step 7) | Trusting Keto to reject nonsense |

## Step 1: read the model and the configuration

`namespaces.ts`:

```typescript
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

// One object per customer organization. Every Folder and Doc names its tenant.
class Tenant implements Namespace {
  related: {
    admins: User[]
    members: User[]
  }
  permits = {
    member: (ctx: Context): boolean =>
      this.related.members.includes(ctx.subject) || this.related.admins.includes(ctx.subject),
    administer: (ctx: Context): boolean => this.related.admins.includes(ctx.subject),
  }
}

class Group implements Namespace {
  related: {
    members: (User | SubjectSet<Group, "members">)[]
  }
}

class Folder implements Namespace {
  related: {
    tenant: Tenant[]
    parents: Folder[]
    editors: (User | SubjectSet<Group, "members">)[]
    viewers: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    edit: (ctx: Context): boolean =>
      (this.related.editors.includes(ctx.subject) ||
        this.related.parents.traverse((p) => p.permits.edit(ctx))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
    view: (ctx: Context): boolean =>
      (this.related.viewers.includes(ctx.subject) ||
        this.permits.edit(ctx) ||
        this.related.parents.traverse((p) => p.permits.view(ctx))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
  }
}

// Every permission is "granted by a relationship AND the subject belongs to the document's tenant",
// so a relationship that crosses tenants by mistake grants nothing.
class Doc implements Namespace {
  related: {
    tenant: Tenant[]
    parents: Folder[]
    owners: User[]
    editors: (User | SubjectSet<Group, "members">)[]
    viewers: (User | SubjectSet<Group, "members">)[]
  }
  permits = {
    edit: (ctx: Context): boolean =>
      (this.related.owners.includes(ctx.subject) ||
        this.related.editors.includes(ctx.subject) ||
        this.related.parents.traverse((p) => p.permits.edit(ctx))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
    view: (ctx: Context): boolean =>
      (this.related.viewers.includes(ctx.subject) ||
        this.permits.edit(ctx) ||
        this.related.parents.traverse((p) => p.permits.view(ctx)) ||
        this.related.tenant.traverse((t) => t.permits.administer(ctx))) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
    share: (ctx: Context): boolean =>
      this.related.owners.includes(ctx.subject) &&
      this.related.tenant.traverse((t) => t.permits.member(ctx)),
  }
}
```

Read the guard: `Doc.view` is "(a viewer, or an editor, or a viewer of a parent folder, or a tenant admin) AND a member of the document's tenant". Removing a relationship can only take access away; adding a relationship to someone outside the tenant cannot give it. `Tenant.member` includes admins, so Ravi passes the guard.

`namespaces.broken.ts` is the same file with one typo (`this.related.owner` in `Doc.edit`); step 1 of the run shows the CI gate catching it.

`keto.yml` (the instance the API uses):

```yaml
dsn: memory
serve:
  read: {host: 127.0.0.1, port: 23922}
  write: {host: 127.0.0.1, port: 23923}
  metrics: {host: 127.0.0.1, port: 23924}
  opl: {host: 127.0.0.1, port: 23925}
namespaces:
  location: file:///config/namespaces.ts
  experimental_strict_mode: true
limit:
  max_read_depth: 10
log:
  level: warn
  format: json
```

`keto-default-depth.yml` is the same with other ports and without the `limit` block; it receives the same relationships and is used only in step 8 for comparison.

`kratos.yml`:

```yaml
version: v26.2.0
dsn: memory
serve:
  public:
    base_url: http://127.0.0.1:23920/
    host: 127.0.0.1
    port: 23920
  admin:
    base_url: http://127.0.0.1:23921/
    host: 127.0.0.1
    port: 23921
identity:
  default_schema_id: person
  schemas:
    - id: person
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: http://127.0.0.1:23930/
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
  flows:
    login:
      ui_url: http://127.0.0.1:23930/login
secrets:
  cookie: ["lab10-cookie-secret-change-me-0123"]
  cipher: ["lab10-cipher-secret-32-chars-xyz"]
log:
  level: warning
  format: json
```

## Step 2: read the API

`docsapi/main.go` (Go standard library plus `github.com/ory/keto-client-go/v26` and `github.com/ory/kratos-client-go/v26` v26.2.0) is [[09 - Integrating Keto into Apps and Gateways]]'s documents API made tenant-aware. The parts that carry the tenancy:

```go
// authenticate resolves the Kratos session and the caller's tenant. The tenant never comes from the request.
func (s *server) authenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "no session"})
			return
		}
		sess, res, err := s.kratos.FrontendAPI.ToSession(r.Context()).XSessionToken(tok).Execute()
		if err != nil || !sess.GetActive() {
			if res != nil && res.StatusCode == http.StatusUnauthorized {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid session"})
				return
			}
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "authentication unavailable"})
			return
		}
		t := tenantOf(sess.Identity.MetadataPublic)
		if !validID.MatchString(t) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "identity has no tenant"})
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), callerKey{}, caller{sess.Identity.Id, t})))
	})
}

// object turns the {id} in the URL into the tenant-qualified Keto object ID. Callers can only name their own tenant's objects.
func object(r *http.Request, id string) (string, bool) {
	if !validID.MatchString(id) {
		return "", false
	}
	return who(r).tenant + "/" + id, true
}
```

`createDoc` checks `Tenant:<tenant>#member` and, when a folder is given, `Folder:<tenant>/<folder>#edit`, then writes three relationships: `tenant`, `owners` and (optionally) `parents`. `share` refuses a target from another tenant before writing anything:

```go
// share adds a viewer, but only someone from the caller's own tenant: Keto would accept any subject.
func (s *server) share(w http.ResponseWriter, r *http.Request) {
	var in struct {
		UserID string `json:"user_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.UserID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "user_id required"})
		return
	}
	ident, res, err := s.kratosAdmin.IdentityAPI.GetIdentity(r.Context(), in.UserID).Execute()
	if err != nil {
		if res != nil && res.StatusCode == http.StatusNotFound {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": "no such user"})
			return
		}
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "identity lookup unavailable"})
		return
	}
	if tenantOf(ident.MetadataPublic) != who(r).tenant {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": "user is not in your tenant"})
		return
	}
	obj, _ := object(r, r.PathValue("id"))
	if err := s.relate(r.Context(), "Doc", obj, "viewers", "User", in.UserID); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "could not share"})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
```

Routes: `POST /docs`, `GET /docs` (the tenant's documents, filtered with a Keto batch check), `GET /docs/{id}` (`view`), `PUT /docs/{id}` (`edit`), `POST /docs/{id}/viewers` (`share`). Every Keto error becomes `503`, never an allow.

## Step 3: read the driver and the run script

`lab.py` (Python standard library) plays Ravi's provisioning, the three users and the attacker. It creates the identities through Kratos's admin API with `metadata_public.tenant`, logs them in through the API login flow to get session tokens, writes the tenant, group and folder relationships to both Keto instances, and replaces identity IDs with `<asha>`, `<ravi>` and `<mallory>` when printing. Its two helpers that talk to Keto directly:

```python
def check(t, inst="tuned", depth=None):
    q = f"?max-depth={depth}" if depth else ""
    status, _ = http("POST", f"http://127.0.0.1:{KETO[inst]}/relation-tuples/check{q}", parse(t))
    return {200: "allow", 403: "deny"}.get(status, f"error {status}")


def needs_depth(t):
    for d in range(1, 11):
        if check(t, depth=d) == "allow":
            return f"needs {d}"
    return "never allowed"
```

`needs_depth` asks the tuned instance the same question with `max-depth` 1, 2, 3 and so on, and reports the smallest value that allows. A request can lower the configured limit but never raise it ([[05 - Check, Expand, List and Graph Traversal]]).

`run.sh`:

```bash
#!/usr/bin/env bash
# Lab 10: multi-tenant authorization with Keto v26.2.0 behind a Go documents API that authenticates with Kratos v26.2.0.
# Kratos native; two Keto containers with the same model (max_read_depth 10, and the default) on host networking.
# Podman users: export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock first.
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
export SQA_OPT_OUT=true PYTHONDONTWRITEBYTECODE=1
PIDS=()
cleanup() {
  kill "${PIDS[@]}" 2>/dev/null; wait 2>/dev/null
  docker rm -f u34-lab10-keto u34-lab10-keto-default >/dev/null 2>&1
  rm -rf bin
}
trap cleanup EXIT
wait_http() { for _ in $(seq 1 120); do curl -sf -o /dev/null "$1" && return; sleep 0.5; done; echo "timeout waiting for $1"; exit 1; }

(cd docsapi && GOPROXY=off go build -o ../bin/tenantdocs .) || exit 1
docker rm -f u34-lab10-keto u34-lab10-keto-default >/dev/null 2>&1
docker run -d --name u34-lab10-keto --network host -v "$PWD:/config:ro" -e SQA_OPT_OUT=true \
  docker.io/oryd/keto:v26.2.0 serve -c /config/keto.yml >/dev/null
docker run -d --name u34-lab10-keto-default --network host -v "$PWD:/config:ro" -e SQA_OPT_OUT=true \
  docker.io/oryd/keto:v26.2.0 serve -c /config/keto-default-depth.yml >/dev/null
"$KRATOS" serve -c kratos.yml > kratos.log 2>&1 & PIDS+=($!)
wait_http http://127.0.0.1:23921/health/ready; wait_http http://127.0.0.1:23922/health/ready; wait_http http://127.0.0.1:23926/health/ready
KRATOS_PUBLIC_URL=http://127.0.0.1:23920 KRATOS_ADMIN_URL=http://127.0.0.1:23921 \
  KETO_READ_URL=http://127.0.0.1:23922 KETO_WRITE_URL=http://127.0.0.1:23923 LISTEN=127.0.0.1:23930 \
  ./bin/tenantdocs > tenantdocs.log 2>&1 & PIDS+=($!)
for _ in $(seq 1 60); do curl -s -o /dev/null http://127.0.0.1:23930/docs && break; sleep 0.2; done
echo "Keto $(curl -s http://127.0.0.1:23922/version | python3 -c 'import sys,json; print(json.load(sys.stdin)["version"])') (oryd/keto:v26.2.0, two instances), Kratos built from the v26.2.0 tag (reports $(curl -s http://127.0.0.1:23921/version | python3 -c 'import sys,json; print(json.load(sys.stdin)["version"])')), $(go version | cut -d' ' -f3), Python $(python3 -c 'import platform; print(platform.python_version())')"
python3 -I lab.py
echo
echo "== 10. What Keto and the API logged"
docker logs u34-lab10-keto 2>&1 | python3 -I logs.py
sed 's/^[0-9/]* [0-9:]* /  tenantdocs     /' tenantdocs.log
rm -f kratos.log tenantdocs.log
```

## Step 4: run it

```bash
cd demos/06-labs/lab-10-keto-tenants
./run.sh
```

Output (Keto v26.2.0 image, Kratos built from the v26.2.0 tag, Go 1.27.4, Python 3.13.5, Podman 5.4.2, captured 2026-12-03):

```text
Keto v26.2.0 (oryd/keto:v26.2.0, two instances), Kratos built from the v26.2.0 tag (reports master), go1.27.4, Python 3.13.5
== 1. CI gate: Keto's OPL syntax endpoint, and the namespaces Keto loaded
  syntax check namespaces.ts          -> 0 error(s)
  syntax check namespaces.broken.ts   -> 1 error(s): namespace "Doc" did not declare relation "owner"
  GET /namespaces -> ['Doc', 'Folder', 'Group', 'Tenant', 'User']

== 2. Ravi onboards two tenants: Kratos identities with metadata_public.tenant, then Keto relationships
  asha     email=asha@acme.example.com      metadata_public={'tenant': 'acme'}
  ravi     email=ravi@acme.example.com      metadata_public={'tenant': 'acme'}
  mallory  email=mallory@globex.example.com metadata_public={'tenant': 'globex'}
  PUT Tenant:acme#admins@User:<ravi>                             -> 201
  PUT Tenant:acme#members@User:<asha>                            -> 201
  PUT Tenant:globex#members@User:<mallory>                       -> 201
  PUT Group:acme/finance#members@User:<ravi>                     -> 201
  PUT Folder:acme/finance#tenant@Tenant:acme                     -> 201
  PUT Folder:acme/finance#editors@Group:acme/finance#members     -> 201
  PUT Folder:acme/finance-2026#tenant@Tenant:acme                -> 201
  PUT Folder:acme/finance-2026#parents@Folder:acme/finance       -> 201

== 3. Documents through the API (api.example.com): the tenant comes from the Kratos session, never from the request
  asha    POST /docs q3-plan                         -> 201 {"object": "Doc:acme/q3-plan"}
  asha    POST /docs memo (in folder finance-2026)    -> 403 {"error": "cannot create documents in that folder"}
  ravi    POST /docs budget (in folder finance-2026)  -> 201 {"object": "Doc:acme/budget"}
  mallory POST /docs q3-plan                         -> 201 {"object": "Doc:globex/q3-plan"}
  mallory POST /docs plan (in folder finance-2026)   -> 403 {"error": "cannot create documents in that folder"}
  stored: Doc:acme/budget#owners@User:<ravi>
  stored: Doc:acme/budget#parents@Folder:acme/finance-2026
  stored: Doc:acme/budget#tenant@Tenant:acme
  stored: Doc:acme/q3-plan#owners@User:<asha>
  stored: Doc:acme/q3-plan#tenant@Tenant:acme
  stored: Doc:globex/q3-plan#owners@User:<mallory>
  stored: Doc:globex/q3-plan#tenant@Tenant:globex

== 4. Same document name, two tenants, every caller sees only their own
  asha     GET /docs/q3-plan -> 200 {"content": "Acme Q3 numbers", "object": "Doc:acme/q3-plan"}
  ravi     GET /docs/q3-plan -> 200 {"content": "Acme Q3 numbers", "object": "Doc:acme/q3-plan"}
  mallory  GET /docs/q3-plan -> 200 {"content": "Globex Q3 numbers", "object": "Doc:globex/q3-plan"}
  asha     GET /docs         -> 200 {"docs": ["q3-plan"], "tenant": "acme"}
  ravi     GET /docs         -> 200 {"docs": ["budget", "q3-plan"], "tenant": "acme"}
  mallory  GET /docs         -> 200 {"docs": ["q3-plan"], "tenant": "globex"}
  asha     GET /docs/budget  -> 403 {"error": "forbidden"} (not in Group acme/finance, not shared)
  ravi     PUT /docs/q3-plan -> 403 {"error": "forbidden"} (admin may view, not edit)
  mallory  GET /docs/..%2Facme%2Fq3-plan -> 400 {"error": "invalid id"}
  nobody   GET /docs/q3-plan -> 401 {"error": "no session"}

== 5. A cross-tenant share: refused by the API, accepted by Keto's write API, neutralised by the tenant guard
  asha     POST /docs/q3-plan/viewers {mallory} -> 422 {"error": "user is not in your tenant"}
  asha     POST /docs/q3-plan/viewers {ravi}    -> 204
  a buggy import job: PUT Doc:acme/q3-plan#viewers@User:<mallory> straight to Keto's write port -> 201
  Keto check Doc:acme/q3-plan#view@<mallory>       -> deny (tenant guard: Mallory is not an acme member)

== 6. Keto's write API authenticates nobody
  PUT Tenant:acme#members@User:<mallory> with a made-up bearer token -> 201
  Keto check Doc:acme/q3-plan#view@<mallory>       -> allow (guard passes, and the buggy share grants)
  mallory  GET /docs/q3-plan through the API      -> 200 {"content": "Globex Q3 numbers", "object": "Doc:globex/q3-plan"} (the API still scopes her to globex)
  (both rows deleted again)

== 7. Keto validates writes against the namespace only, not against the model
  PUT Doc:acme/q3-plan#viewer@User:<ravi>                      -> 201
  PUT Doc:acme/q3-plan#tenant@User:<mallory>                   -> 201
  PUT Nope:acme/q3-plan#viewers@User:<ravi>                    -> 404
  Keto check Doc:acme/q3-plan#view@<ravi>    -> allow (via the real share from step 5, not the typo)
  rows stored for Doc:acme/q3-plan: ['owners', 'tenant', 'tenant', 'viewer', 'viewers']

== 8. Depth: the same relationships on Keto with max_read_depth 10 and with the default (5)
  case                                                   want   depth 10  default  smallest max-depth
  asha views q3-plan (direct owner, no folder)           allow  allow     deny (!) needs 8
  ravi views q3-plan (tenant admin, and shared)          allow  allow     deny (!) needs 3
  ravi edits q3-plan                                     deny   deny      deny     never allowed
  ravi edits Folder acme/finance-2026 (group, parent)    allow  allow     deny (!) needs 7
  ravi edits budget (direct owner, in that folder)       allow  allow     deny (!) needs 4
  ravi views budget (direct owner, in that folder)       allow  allow     deny (!) needs 3
  asha views budget                                      deny   deny      deny     never allowed
  mallory views acme/q3-plan                             deny   deny      deny     never allowed
  asha views globex/q3-plan                              deny   deny      deny     never allowed

== 9. Offboarding tenant globex: Keto cannot delete by object prefix, so list, filter and delete
  Doc      8 row(s), 2 belong to globex, deleted
  Folder   4 row(s), 0 belong to globex, deleted
  Group    1 row(s), 0 belong to globex, deleted
  Tenant   3 row(s), 1 belong to globex, deleted
  Doc rows left: ['acme/budget', 'acme/q3-plan']
  mallory  GET /docs/q3-plan -> 403 {"error": "forbidden"}

== 10. What Keto and the API logged
  keto        1x level=error msg='could not map relation tuple to UUIDs'
  tenantdocs     tenantdocs listening on 127.0.0.1:23930
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

A second run (`output.2.txt`) was byte-for-byte identical: identity IDs and session tokens are random, and the driver replaces the IDs before printing and never prints the tokens.

## Reading the output

### Step 1: the CI gate

Keto's OPL (Ory Permission Language) syntax endpoint on the OPL port (`POST /opl/syntax/check`) found no error in the model and one in the broken copy: `namespace "Doc" did not declare relation "owner"`. Run this in CI before every deployment; a model Keto cannot parse would otherwise reach production ([[08 - Keto APIs, Deployment and Testing]]). `GET /namespaces` confirms the loaded model has the five namespaces you expect, which is a useful readiness check after a rollout.

### Step 2: provisioning

Each identity carries its tenant in `metadata_public`, which only the admin API can write. The relationships are all tenant-qualified, groups and folders included: `Group:acme/finance`, `Folder:acme/finance-2026`. Ravi is Acme's admin and the only member of the finance group, which edits the finance folder.

### Step 3: creating documents

- Asha created `q3-plan`; the API stored it as `Doc:acme/q3-plan`. Mallory created a document with the same name; it became `Doc:globex/q3-plan`. The two never meet in Keto.
- Asha could not create `memo` in `finance-2026`: she is not in the finance group, so `Folder:acme/finance-2026#edit` was denied. Ravi could, through the group on the parent folder.
- Mallory tried the same folder name; the API looked up `Folder:globex/finance-2026`, which does not exist, so she was refused. She cannot even name Acme's folder.
- The stored rows show exactly what the API wrote: `tenant`, `owners` and, for `budget`, `parents`.

### Step 4: same name, separate worlds

- `GET /docs/q3-plan` returned Acme's document to Asha and Ravi and Globex's to Mallory. Ravi may view `q3-plan` as tenant admin, but not edit it (`PUT` refused).
- `GET /docs` lists only the caller's tenant: the API filters its own store by the tenant prefix, then asks Keto with a batch check.
- `GET /docs/..%2Facme%2Fq3-plan`: Go's router decodes `%2F` inside the `{id}` segment, so the handler sees `../acme/q3-plan`. The name pattern refused it with `400`. Without the pattern, the object would have been `globex/../acme/q3-plan`, which is a different Keto object and harmless, but no one should have to reason about that.
- No token, `401`.

### Step 5: a mistaken share

- The API refused to share with Mallory: `422 user is not in your tenant`, from the identity lookup in `share`. Sharing with Ravi worked.
- A buggy import job then wrote `Doc:acme/q3-plan#viewers@User:<mallory>` straight to Keto's write port: `201`. Keto accepts any subject.
- The check still denied: Mallory is a viewer, but not a member of `Tenant:acme`, and the guard is ANDed into `view`.

### Step 6: the write port is the real perimeter

- Anyone who reaches the write port can add themselves to any tenant: `PUT Tenant:acme#members@User:<mallory>` with a made-up bearer token returned `201`. Keto v26.2.0 has no authentication settings for any listener ([[08 - Keto APIs, Deployment and Testing]]).
- With that row and the buggy share from step 5, the guard passed and Keto said `allow`. The guard defends against mistakes, not against someone who can write to Keto.
- The API still showed Mallory Globex's document: it derives the tenant from Kratos, not from Keto, so a forged membership does not let her name Acme's objects. Two independent layers had to fail for her to read Acme's data, and only the direct Keto check failed here.

> [!danger] Production-critical
> Keep Keto's write port (default 4467) reachable only from the services that write relationships, and its read port only from services that check. In Kubernetes, a NetworkPolicy like the one in [[08 - Keto APIs, Deployment and Testing]] does this; on a single host, bind to `127.0.0.1` or a private interface and firewall the rest. Never route either port through an ingress.

### Step 7: Keto does not validate writes against the model

- `Doc:acme/q3-plan#viewer@User:<ravi>` (a typo for `viewers`) was stored: `201`. It has no effect, because no permission reads `viewer`; Ravi's `allow` came from the real share in step 5. A writer with this typo would grant nothing and report success.
- `Doc:acme/q3-plan#tenant@User:<mallory>` (a `User` where the model declares `Tenant[]`) was stored too. The listing shows two `tenant` rows for the document.
- Only an unknown namespace was refused (`404`), and Keto logged `could not map relation tuple to UUIDs` once, for that request (it is the only failed write in the run, and a single `PUT` to an unknown namespace on a fresh Keto logs exactly that line).

The API's `relate` is the only writer that knows the model. Validate relation names and subject types there, or generate them from the model, and test with the expected-decision table of step 8.

### Step 8: depth, measured

- With the default `max_read_depth` of 5, **Asha could not view her own document**: a direct owner needs depth 8 in this model. `view` reaches `owners` only through `edit`, and every rewrite and traversal on the way, including both tenant guards, consumes depth; [[05 - Check, Expand, List and Graph Traversal]] explains Keto's accounting. Ravi as admin needs 3; editing a folder through a group on its parent needs 7.
- With the limit at 10, every expected decision holds.
- The denials at depth 5 are silent: Keto answers `{"allowed": false}` exactly as for a real denial, with no error and nothing in the log at `warn` level (Keto logs "reached max-depth" only at `debug`, `internal/check/engine.go`; [[05 - Check, Expand, List and Graph Traversal]]). Only an expected-decision table that includes allow cases catches it.

Set `max_read_depth` from such a table, with headroom for the deepest folder nesting you allow, and keep the table in CI ([[06 - Keto Modeling Cookbook]]).

### Step 9: offboarding a tenant

Keto's delete call needs a namespace and deletes by exact fields; it has no prefix match. Removing Globex therefore meant listing every namespace, filtering objects named `globex` or starting with `globex/`, and deleting each row (three rows here). Afterwards Mallory's request for her own document was denied: her identity still says `globex`, but `Tenant:globex` has no members and `Doc:globex/q3-plan` no longer exists in Keto. Tenant-qualified IDs are what make this filter possible at all. In production, also delete the identities in Kratos and the documents in the API's own store ([[06 - Offboarding Done Completely]]).

### Step 10: logs

Keto logged one error (the unknown namespace) and nothing for any check, allowed or denied, at `warn` level. Decisions are not audit events in Keto; if you need "who was allowed what, when", log it in the API.

## Expected behaviour

This lab has no browser. Run the stack and try requests by hand:

```bash
# in run.sh, replace "python3 -I lab.py" with "python3 -I lab.py; sleep 1800" and run it in one terminal, then:
curl -s "http://127.0.0.1:23922/relation-tuples?namespace=Tenant" | python3 -m json.tool
curl -s -X POST http://127.0.0.1:23922/relation-tuples/check -d '{"namespace":"Doc","object":"acme/q3-plan","relation":"view","subject_set":{"namespace":"User","object":"<asha-id>","relation":""}}'
curl -s "http://127.0.0.1:23922/relation-tuples/expand?namespace=Folder&object=acme/finance&relation=editors&max-depth=3" | python3 -m json.tool
```

The check answers `{"allowed":true}` with `200` or `{"allowed":false}` with `403`. The expand call shows the stored `editors` tree of the finance folder down to Ravi; expand reads stored rows only, so it does not show the tenant guard or anything else computed by `permits`.

## How to verify success

- [ ] `./run.sh` output matches the captured output line for line.
- [ ] Step 4 shows two different documents for the same URL depending on the caller.
- [ ] Step 5's buggy share is stored (`201`) and still denied.
- [ ] Step 6 shows `allow` after the forged membership, and you can explain why the API still did not leak.
- [ ] Step 8's default-depth column has five `(!)` marks and the depth 10 column none.
- [ ] You can name three things the API validates that Keto does not.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `go: ... module lookup disabled by GOPROXY=off` | Ory SDK modules not in the cache | Run `go mod download` in `docsapi/` once with network access |
| Keto starts and reports ready, but `GET /namespaces` returns `{}` and every write answers `404` "Unknown namespace" | `namespaces.ts` does not parse or refers to an undeclared relation; Keto logs `Failed to parse OPL config files` at `error` level and keeps running without a model | Run the syntax check (step 1) before deploying, and check `GET /namespaces` after every start |
| Every check denies, including owners | `max_read_depth` too low for the model | Measure with `max-depth` probing and raise the limit |
| `403 identity has no tenant` | The identity has no `metadata_public.tenant` | Set it with the admin API (`PATCH /admin/identities/{id}`) |
| Shares succeed but grant nothing | The share's subject is in another tenant, or the relation name is misspelt | Expected for cross-tenant; check names against the model |
| `404` on a relationship write | Unknown namespace | Check the namespace name and that Keto loaded the model |
| `bind: address already in use` | A previous run is still alive | `docker rm -f u34-lab10-keto u34-lab10-keto-default`; stop old `kratos` and `tenantdocs` |

## Cleanup

`run.sh` stops Kratos and the API, removes both Keto containers and deletes the built binary on exit. All state is in memory. After an interrupted run: `docker rm -f u34-lab10-keto u34-lab10-keto-default`.

## Extension exercises

1. **Remove the guard.** Delete the `&& this.related.tenant.traverse(...)` lines from `Doc.view` and rerun. Which step now leaks, and does the API still protect Mallory's path?
2. **Writer validation.** Change `relate` so it refuses relation names and subject namespaces that the model does not declare for that namespace (generate the allow-list from `namespaces.ts`). Rerun step 7 through a new admin endpoint.
3. **A NetworkPolicy.** Write a NetworkPolicy for a Keto deployment where only pods labelled `keto-writer: "true"` reach port 4467 and validate it with `kubectl apply --dry-run=client --kubeconfig <your own throwaway file>` ([[08 - Keto APIs, Deployment and Testing]]).
4. **Deep folders.** Add three more folder levels under `acme/finance-2026` and a document at the bottom. Measure the depth Ravi needs to edit it, and decide the limit you would set and the nesting you would allow.
5. **Audit log.** Log every allow and deny in the API with caller, tenant, object and permission, and show how you would answer "who viewed acme/q3-plan last week?".
6. **Customer IdPs.** Read [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] and design how `metadata_public.tenant` gets set when an Acme employee signs in through Acme's own identity provider for the first time.

## Key takeaways

- Put the tenant into every object ID and derive it from a server-controlled source (Kratos `metadata_public`), never from the request.
- AND a tenant guard into every permission. Then a relationship that crosses tenants by mistake is inert.
- Keto's write API authenticates nobody and checks only the namespace. Network isolation of the write port and validation in the writer are the controls; the guard does not stop someone who can write.
- Two independent layers (API scoping from Kratos, Keto guard) meant that one forged row was not enough to leak data.
- Measure the depth your model needs: at the default 5, owners were silently denied here. Keep an expected-decision table in CI.
- Removing a tenant means listing and filtering per namespace; plan for it from the first object ID.

## Common misconceptions

- **"Keto rejects relationships that do not match the model."** Step 7 stored a misspelt relation and a wrongly typed subject.
- **"The write API is internal, so it is safe."** It is as safe as the network that reaches it; it has no authentication.
- **"Unique document names per tenant are enough."** Keto object IDs are global; without the tenant prefix two tenants share an object.
- **"A denial from Keto means the user has no access."** At too low a depth it can mean "Keto stopped looking".
- **"The tenant guard stops attackers."** It stops mistakes; step 6 shows an attacker with write access passing it.
- **"Tenant admins should be able to do everything."** Here Ravi may view all Acme documents but not edit them; decide each permission explicitly.

## Self-check questions

1. Where does the API get the caller's tenant, and why not from a trait or the email domain?
2. Why did the buggy share in step 5 grant nothing, while the same share plus one more row in step 6 granted `view`?
3. Mallory could write to Keto in step 6, yet the API did not show her Acme's document. Why?
4. Why does a direct owner need depth 8 in this model, and what would users experience at the default limit?
5. Name three things the API validates before writing a relationship that Keto would have accepted.
6. How do you remove all of one tenant's relationships, and why do tenant-qualified IDs make it possible?

> [!success]- Answers
> 1. From the Kratos identity's `metadata_public.tenant`, which only the admin API can change. Traits can be edited by the user in a settings flow, and anyone can register an address under a customer's email domain ([[11 - Threat Model - Multi-Tenant SaaS]]).
> 2. Every permission requires membership of the document's tenant, and Mallory was not an Acme member. In step 6 she was added to `Tenant:acme#members`, so the guard passed and the stored `viewers` row granted access.
> 3. The API builds every object ID from the tenant in Mallory's Kratos identity (`globex`), so her requests can only name `globex/...` objects. Forging a Keto membership does not change her Kratos identity.
> 4. `view` reaches `owners` only through `edit`, and the rewrites and traversals on that path (including both tenant guards) each consume depth; the measured minimum was 8. At the default 5, owners are denied their own documents with no error: the app looks broken in a way that resembles a permission problem.
> 5. That the target user exists and belongs to the caller's tenant (via Kratos admin), that names match the allowed pattern, that the caller is a member of the tenant and may edit the folder before writing `parents`. Keto would also accept unknown relations and wrongly typed subjects.
> 6. List each namespace's relationships, keep those whose object is the tenant or starts with `tenant/`, and delete them one by one; Keto has no prefix delete. Without the prefix, nothing in the object ID says which tenant a row belongs to.

## Exercises

1. Draw the check tree Keto evaluates for `Doc:acme/budget#view@User:<ravi>` and count the levels.
2. Write five more rows for the expected-decision table that would catch a regression in the guard.
3. Replace tenant-qualified IDs with UUIDs for documents. What must the API change, and what becomes harder in step 9?
4. Add a `Tenant.auditors` relation that may view everything in the tenant but not edit. Write the OPL and the test rows.

## What changed in your mental model?

Before: Keto is the authorization layer, so once the model is right, tenants are isolated. After: Keto is a fast evaluator of whatever rows exist, with no idea which tenant a row belongs to unless the IDs say so, no authentication on writes and no validation against the model. Isolation comes from three things together: tenant-qualified IDs derived from a trusted identity attribute, a guard in every permission, and a writer that validates and is the only one that can reach the write port. The depth limit is a correctness setting, not a performance knob.

## Can you explain this to a teammate?

A teammate says: "We'll use the customer's document IDs as Keto objects and give customers' integration jobs access to Keto so they can manage sharing themselves." Using steps 4 to 7 of the output, explain in two minutes what goes wrong and what to build instead.

## Red-team this design

> A SaaS team stores `Doc:<uuid>` objects with no tenant relation and no guard, because UUIDs are unique. Tenant membership comes from a `company` trait users fill in at registration. Keto runs with default limits and strict mode off. Customer integration jobs get the Keto write URL through a shared secret header "checked by the ingress". The API's share endpoint writes whatever user ID it receives. To offboard a customer, support deletes the customer's identities in Kratos.

What can go wrong?

> [!success]- Discussion
> - **No guard:** any mistaken or malicious share across tenants grants access; step 5 is only safe because of the guard.
> - **`company` trait:** users choose their tenant in a settings flow; anything keyed on it is self-service privilege escalation. Use admin-only `metadata_public`.
> - **Default depth:** owners and group members may be silently denied (step 8); deep groups in any negation could turn into allows ([[05 - Check, Expand, List and Graph Traversal]]).
> - **Write access for customers:** Keto checks no credentials and no model; whoever writes can add themselves to any tenant or object (step 6). The ingress header is the only control, and one leaked secret undoes everything. Put an authenticated, validating service in front.
> - **Share endpoint without validation:** cross-tenant shares get written; with no guard they work.
> - **Offboarding through Kratos only:** relationships stay in Keto; a recycled identity ID or a re-created account could inherit them, and nothing lists which rows belonged to the customer because the IDs carry no tenant.

## Common interview and system-design question

*"Design authorization for a multi-tenant document product with folders, groups and sharing, on a Zanzibar-style engine."* A strong answer models tenants as objects, makes every resource point to its tenant, and ANDs tenant membership into every permission; uses tenant-qualified object IDs; takes the tenant from a server-controlled identity attribute and builds object IDs on the server; keeps the relationship write path behind one validating service with network isolation (the engine's write API has no authentication); tests the model with an expected-decision table that includes allow cases and sets the depth limit from it; fails closed when the engine is unavailable; and plans tenant offboarding and audit logging. Strong candidates mention global object IDs, silent denials at the depth limit, and that the guard protects against mistakes, not against someone with write access.

## What to build next

Do [[Lab 11 - Protecting an API with Oathkeeper]], which moves the authentication and a coarse Keto check to a gateway in front of an API, and shows where that helps and where the API must still decide. For the production checklist, read [[08 - Keto APIs, Deployment and Testing]].

**Next:** [[Lab 11 - Protecting an API with Oathkeeper]]
