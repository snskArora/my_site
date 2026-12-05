#iam-ory #ory-stack #keto

# Integrating Keto into apps and gateways

> [!abstract] What you will learn
> - The two places to enforce Keto decisions: inside the application (a middleware that calls Keto per request) and at a gateway (Oathkeeper's `remote_json` authorizer), and what each can and cannot see.
> - A complete Go service, tested on 2026-11-29: Kratos session in, Keto check per route, ownership written on create, sharing guarded by a `share` permission, and a document list filtered with batch checks.
> - The Oathkeeper configuration that works with Kratos v26.2.0 and Keto v26.2.0, including the `preserve_path` setting without which every request is rejected.
> - Three gateway mistakes, each reproduced: pointing `remote_json` at the always-200 check endpoint, building the JSON payload with plain templating (a privilege escalation by JSON injection), and loose path regexes.
> - Failing closed when Keto is down, what Keto logs about forwarded credentials, and why decisions should not be cached.

## The problem

A permission model protects nothing until something asks it before acting. That "something" is the policy enforcement point (PEP, [[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]), and getting it wrong is easy: a check on the read endpoint but not the share endpoint, a gateway that treats "the check answered" as "the check allowed", a template that lets a user rewrite the question, or an error handler that lets requests through when Keto is unreachable. Each of these turns a correct model into an open door.

## Where to enforce

```mermaid
sequenceDiagram
    participant B as "Browser or client (Asha)"
    participant G as "Oathkeeper (gateway)"
    participant K as "Kratos"
    participant A as "docsapi (api.example.com)"
    participant P as "Keto"
    B->>G: GET /docs/q3-plan with session token
    G->>K: GET /sessions/whoami
    K-->>G: identity id
    G->>P: POST /relation-tuples/check (Doc q3-plan view User id)
    P-->>G: 200 allowed or 403 denied
    G->>A: forward request (if allowed)
    A->>K: toSession (verify again)
    A->>P: check per route, write tuples on create and share
    A-->>B: response
```

| | In the application | At the gateway |
|---|---|---|
| Knows the object | Yes: path, body, database row, parent IDs | Only what is in the URL (regex capture groups) |
| Knows the action precisely | Yes: "share" versus "view" versus "delete" | Method and path only |
| Can write relationships (owner on create) | Yes | No |
| Filters lists | Yes, with batch checks | No |
| Protects services that forget to check | No | Yes |
| Covers non-HTTP paths (queues, jobs) | Yes | No |

The application check is mandatory, because only the application knows which object and action a request really concerns and only it can record ownership. The gateway check is defence in depth and a convenient place for coarse rules ([[08 - API Gateway Authorization]]). This chapter does both.

## The application: a Go service with Kratos and Keto

`docsapi` is a small document service for `api.example.com`, written with the Go standard library and Ory's generated SDKs (software development kits) `github.com/ory/kratos-client-go/v26` and `github.com/ory/keto-client-go/v26` (both v26.2.0). Note the `/v26` in the module path; Ory's self-hosted Go guide still shows `go get github.com/ory/keto-client-go` without it (`docs/keto/self-hosted/05_go.mdx` in the ory/docs repository, read 2026-11-29), and the module at v26.2.0 declares `module github.com/ory/keto-client-go/v26`.

The model, `namespaces.ts`:

```ts
import { Namespace, Context } from "@ory/keto-namespace-types"

class User implements Namespace {}

class Doc implements Namespace {
  related: {
    owners: User[]
    viewers: User[]
  }
  permits = {
    view: (ctx: Context): boolean =>
      this.related.viewers.includes(ctx.subject) || this.related.owners.includes(ctx.subject),
    share: (ctx: Context): boolean => this.related.owners.includes(ctx.subject),
  }
}
```

> [!warning] Toy code
> `docsapi` keeps documents in memory, does not check that a shared `user_id` is a real identity, has no rate limiting and no audit log. Its purpose is to show the enforcement pattern, not to be deployed.

`docsapi/main.go`:

```go
// docsapi is api.example.com: it authenticates requests with Ory Kratos and authorizes them with Ory Keto.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"

	keto "github.com/ory/keto-client-go/v26"
	kratos "github.com/ory/kratos-client-go/v26"
)

type identityKey struct{}

type server struct {
	kratos    *kratos.APIClient
	ketoRead  *keto.APIClient
	ketoWrite *keto.APIClient
	mu        sync.Mutex
	docs      map[string]string
}

func client(url string) *keto.APIClient {
	c := keto.NewConfiguration()
	c.Servers = keto.ServerConfigurations{{URL: url}}
	return keto.NewAPIClient(c)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

// authenticate resolves the caller's Kratos session from a session token or a session cookie.
func (s *server) authenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req := s.kratos.FrontendAPI.ToSession(r.Context())
		if tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
			req = req.XSessionToken(tok)
		} else if c := r.Header.Get("Cookie"); c != "" {
			req = req.Cookie(c)
		} else {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "no session"})
			return
		}
		sess, res, err := req.Execute()
		if err != nil || !sess.GetActive() {
			if res != nil && res.StatusCode == http.StatusUnauthorized {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid session"})
				return
			}
			log.Printf("kratos unavailable: %v", err)
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "authentication unavailable"})
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), identityKey{}, sess.Identity.Id)))
	})
}

func caller(r *http.Request) string { return r.Context().Value(identityKey{}).(string) }

// allowed asks Keto whether the caller has relation on Doc:object. Errors are returned, never treated as "allowed".
func (s *server) allowed(ctx context.Context, object, relation, identity string) (bool, error) {
	res, _, err := s.ketoRead.PermissionAPI.CheckPermission(ctx).
		Namespace("Doc").Object(object).Relation(relation).
		SubjectSetNamespace("User").SubjectSetObject(identity).SubjectSetRelation("").
		Execute()
	if err != nil {
		return false, err
	}
	return res.Allowed, nil
}

// require wraps a handler with a Keto check on the {id} path value.
func (s *server) require(relation string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ok, err := s.allowed(r.Context(), r.PathValue("id"), relation, caller(r))
		switch {
		case err != nil:
			log.Printf("keto check failed: %v", err)
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "authorization unavailable"})
		case !ok:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden"})
		default:
			next(w, r)
		}
	}
}

func (s *server) relate(ctx context.Context, object, relation, identity string) error {
	body := keto.NewCreateRelationshipBody()
	body.SetNamespace("Doc")
	body.SetObject(object)
	body.SetRelation(relation)
	body.SetSubjectSet(*keto.NewSubjectSet("User", identity, ""))
	_, _, err := s.ketoWrite.RelationshipAPI.CreateRelationship(ctx).CreateRelationshipBody(*body).Execute()
	return err
}

func (s *server) createDoc(w http.ResponseWriter, r *http.Request) {
	var in struct{ ID, Content string }
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.ID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "id required"})
		return
	}
	s.mu.Lock()
	_, exists := s.docs[in.ID]
	if !exists {
		s.docs[in.ID] = in.Content
	}
	s.mu.Unlock()
	if exists {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "exists"})
		return
	}
	if err := s.relate(r.Context(), in.ID, "owners", caller(r)); err != nil {
		s.mu.Lock()
		delete(s.docs, in.ID)
		s.mu.Unlock()
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "could not record owner"})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"id": in.ID, "owner": caller(r)})
}

func (s *server) getDoc(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	content, ok := s.docs[r.PathValue("id")]
	s.mu.Unlock()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"id": r.PathValue("id"), "content": content})
}

func (s *server) share(w http.ResponseWriter, r *http.Request) {
	var in struct {
		UserID string `json:"user_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.UserID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "user_id required"})
		return
	}
	if err := s.relate(r.Context(), r.PathValue("id"), "viewers", in.UserID); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "could not share"})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// listDocs filters the application's own list of documents with Keto batch checks, ten at a time.
func (s *server) listDocs(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	ids := make([]string, 0, len(s.docs))
	for id := range s.docs {
		ids = append(ids, id)
	}
	s.mu.Unlock()
	slices.Sort(ids)
	visible := []string{}
	for chunk := range slices.Chunk(ids, 10) {
		var tuples []keto.Relationship
		for _, id := range chunk {
			t := keto.NewRelationship("Doc", id, "view")
			t.SetSubjectSet(*keto.NewSubjectSet("User", caller(r), ""))
			tuples = append(tuples, *t)
		}
		body := keto.NewBatchCheckPermissionBody()
		body.SetTuples(tuples)
		res, _, err := s.ketoRead.PermissionAPI.BatchCheckPermission(r.Context()).BatchCheckPermissionBody(*body).Execute()
		if err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "authorization unavailable"})
			return
		}
		for i, result := range res.Results {
			if result.Allowed && result.GetError() == "" {
				visible = append(visible, chunk[i])
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"docs": visible})
}

func main() {
	kc := kratos.NewConfiguration()
	kc.Servers = kratos.ServerConfigurations{{URL: os.Getenv("KRATOS_PUBLIC_URL")}}
	s := &server{
		kratos:    kratos.NewAPIClient(kc),
		ketoRead:  client(os.Getenv("KETO_READ_URL")),
		ketoWrite: client(os.Getenv("KETO_WRITE_URL")),
		docs:      map[string]string{},
	}
	mux := http.NewServeMux()
	mux.Handle("POST /docs", s.authenticate(http.HandlerFunc(s.createDoc)))
	mux.Handle("GET /docs", s.authenticate(http.HandlerFunc(s.listDocs)))
	mux.Handle("GET /docs/{id}", s.authenticate(s.require("view", s.getDoc)))
	mux.Handle("POST /docs/{id}/viewers", s.authenticate(s.require("share", s.share)))
	addr := os.Getenv("LISTEN")
	log.Printf("docsapi listening on %s", addr)
	if err := http.ListenAndServe(addr, mux); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
```

The pattern to copy:

- **`authenticate`** resolves the caller with Kratos `toSession` (session token or cookie) and puts the identity ID into the request context. An invalid session is 401; Kratos being unreachable is 503, not "anonymous".
- **`require(relation, handler)`** wraps every object route with a check of `Doc:{id}#relation@User:{identity}`. Each route names its own permission: `GET /docs/{id}` needs `view`, `POST /docs/{id}/viewers` needs `share`.
- **Errors fail closed.** `allowed` returns the error to `require`, which answers 503. A Keto error is never treated as "allowed".
- **Ownership is written in the same request that creates the object**, and the document is rolled back if the write fails, so no object exists without an owner.
- **Lists are filtered**: the application knows its candidate documents, and batch-checks them ten at a time (the default `limit.max_batch_check_size`, [[05 - Check, Expand, List and Graph Traversal]]). A per-item error counts as "not visible".
- **Subjects are `User:<Kratos identity ID>`**, never emails ([[03 - Namespaces, Relations, Tuples and Subject Sets]]).

## The gateway: Oathkeeper with Kratos and Keto

Oathkeeper ([[01 - What Oathkeeper Is]]) authenticates with `bearer_token`, which forwards the token to Kratos's `/sessions/whoami`, and authorizes with `remote_json`, which POSTs a templated JSON body to Keto. `oathkeeper.yml`:

```yaml
serve:
  proxy: {host: 127.0.0.1, port: 21497}
  api: {host: 127.0.0.1, port: 21498}
access_rules:
  repositories: [file:///config/rules.json]
  matching_strategy: regexp
authenticators:
  bearer_token:
    enabled: true
    config:
      check_session_url: http://127.0.0.1:21490/sessions/whoami
      preserve_path: true
      subject_from: identity.id
authorizers:
  remote_json:
    enabled: true
    config:
      remote: http://127.0.0.1:21492/relation-tuples/check
      payload: "{}"
mutators:
  noop: {enabled: true}
errors:
  fallback: [json]
log:
  level: warn
```

`preserve_path: true` matters. Without it, Oathkeeper replaces the path of `check_session_url` with the path of the incoming request (`PrepareRequest` in `pipeline/authn/authenticator_cookie_session.go`, used by `bearer_token` too: `if !cf.GetPreservePath() { reqURL.Path = r.URL.Path }`). Kratos then received `/docs/q3-plan` instead of `/sessions/whoami`, and every request was rejected with 401 until the flag was set.

The access rules, `rules.json`. `docs-safe` is the correct rule. The other three reproduce mistakes:

```json
[
  {
    "id": "docs-safe",
    "match": {
      "url": "http://api.example.com/docs/<[a-zA-Z0-9-]+>",
      "methods": [
        "GET"
      ]
    },
    "authenticators": [
      {
        "handler": "bearer_token"
      }
    ],
    "authorizer": {
      "handler": "remote_json",
      "config": {
        "remote": "http://127.0.0.1:21492/relation-tuples/check",
        "payload": "{\"namespace\":\"Doc\",\"object\":{{ printIndex .MatchContext.RegexpCaptureGroups 0 | toJson }},\"relation\":\"view\",\"subject_set\":{\"namespace\":\"User\",\"object\":{{ .Subject | toJson }},\"relation\":\"\"}}"
      }
    },
    "mutators": [
      {
        "handler": "noop"
      }
    ]
  },
  {
    "id": "docs-naive",
    "match": {
      "url": "http://api.example.com/naive/docs/<.+>",
      "methods": [
        "GET"
      ]
    },
    "authenticators": [
      {
        "handler": "bearer_token"
      }
    ],
    "authorizer": {
      "handler": "remote_json",
      "config": {
        "remote": "http://127.0.0.1:21492/relation-tuples/check",
        "payload": "{\"namespace\":\"Doc\",\"relation\":\"view\",\"subject_set\":{\"namespace\":\"User\",\"object\":\"{{ print .Subject }}\",\"relation\":\"\"},\"object\":\"{{ printIndex .MatchContext.RegexpCaptureGroups 0 }}\"}"
      }
    },
    "mutators": [
      {
        "handler": "noop"
      }
    ]
  },
  {
    "id": "docs-tojson-permissive",
    "match": {
      "url": "http://api.example.com/tojson/docs/<.+>",
      "methods": [
        "GET"
      ]
    },
    "authenticators": [
      {
        "handler": "bearer_token"
      }
    ],
    "authorizer": {
      "handler": "remote_json",
      "config": {
        "remote": "http://127.0.0.1:21492/relation-tuples/check",
        "payload": "{\"namespace\":\"Doc\",\"relation\":\"view\",\"subject_set\":{\"namespace\":\"User\",\"object\":{{ .Subject | toJson }},\"relation\":\"\"},\"object\":{{ printIndex .MatchContext.RegexpCaptureGroups 0 | toJson }}}"
      }
    },
    "mutators": [
      {
        "handler": "noop"
      }
    ]
  },
  {
    "id": "docs-wrong-endpoint",
    "match": {
      "url": "http://api.example.com/wrong-endpoint/docs/<[a-zA-Z0-9-]+>",
      "methods": [
        "GET"
      ]
    },
    "authenticators": [
      {
        "handler": "bearer_token"
      }
    ],
    "authorizer": {
      "handler": "remote_json",
      "config": {
        "remote": "http://127.0.0.1:21492/relation-tuples/check/openapi",
        "payload": "{\"namespace\":\"Doc\",\"object\":{{ printIndex .MatchContext.RegexpCaptureGroups 0 | toJson }},\"relation\":\"view\",\"subject_set\":{\"namespace\":\"User\",\"object\":{{ .Subject | toJson }},\"relation\":\"\"}}"
      }
    },
    "mutators": [
      {
        "handler": "noop"
      }
    ]
  }
]
```

How `remote_json` decides (`pipeline/authz/remote_json.go` at v26.2.0): it renders `payload` with Go's `text/template` (plus the sprig function library, which provides `toJson`), copies the incoming `Authorization` header onto the request to Keto, and then: 403 means deny, 429 means "too many requests", **200 means allow**, anything else is an error. It never reads the response body.

## Seeing it: the application, the gateway, and Keto down

`run.sh` starts Kratos v26.2.0 (a binary built from the release tag, in-memory SQLite, `--dev`), Keto `oryd/keto:v26.2.0` and Oathkeeper `oryd/oathkeeper:v26.2.0` in containers on the host network (Podman users set `DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock` first), and `docsapi`. It creates Asha, Ravi and Mallory through the Kratos admin API, logs each in through the API login flow to get a session token, and then drives the application and the Oathkeeper decision API (`/decisions`, which answers what the proxy would do without an upstream):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}
KRATOS=${ORY_BIN:-../../bin}/kratos
KN=u14-keto-0309; ON=u14-oathkeeper-0309
API=http://127.0.0.1:21496; KP=http://127.0.0.1:21490; KA=http://127.0.0.1:21491; DEC=http://127.0.0.1:21498/decisions
PIDS=()
cleanup() { kill "${PIDS[@]}" 2>/dev/null; wait 2>/dev/null; $DOCKER rm -f $KN $ON >/dev/null 2>&1; }
trap cleanup EXIT
(cd docsapi && go build -o ../bin/docsapi .) || exit 1
$DOCKER rm -f $KN $ON >/dev/null 2>&1
$KRATOS serve --dev -c kratos.yml > kratos.log 2>&1 & PIDS+=($!)
$DOCKER run -d --name $KN --network host -e SQA_OPT_OUT=true -v "$PWD:/config:ro" docker.io/oryd/keto:v26.2.0 serve -c /config/keto.yml >/dev/null
$DOCKER run -d --name $ON --network host -v "$PWD:/config:ro" docker.io/oryd/oathkeeper:v26.2.0 serve --config /config/oathkeeper.yml >/dev/null
KRATOS_PUBLIC_URL=$KP KETO_READ_URL=http://127.0.0.1:21492 KETO_WRITE_URL=http://127.0.0.1:21493 LISTEN=127.0.0.1:21496 ./bin/docsapi > docsapi.log 2>&1 & PIDS+=($!)
for u in $KP/health/ready http://127.0.0.1:21492/health/ready http://127.0.0.1:21498/health/ready; do
  for i in $(seq 1 60); do curl -sf $u >/dev/null && break; sleep 0.5; done
done
sleep 0.5

declare -A ID TOKEN
for who in asha ravi mallory; do
  ID[$who]=$(curl -s -X POST $KA/admin/identities -H 'Content-Type: application/json' -d "{\"schema_id\":\"default\",\"traits\":{\"email\":\"$who@example.com\"},\"credentials\":{\"password\":{\"config\":{\"password\":\"correct-horse-$who-battery\"}}}}" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["id"])')
  flow=$(curl -s $KP/self-service/login/api | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["id"])')
  TOKEN[$who]=$(curl -s -X POST "$KP/self-service/login?flow=$flow" -H 'Content-Type: application/json' -d "{\"method\":\"password\",\"identifier\":\"$who@example.com\",\"password\":\"correct-horse-$who-battery\"}" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["session_token"])')
done
echo "identities created and logged in (identity IDs and session tokens are random per run)"
call() { local who=$1; shift; curl -s -w ' [%{http_code}]' -H "Authorization: Bearer ${TOKEN[$who]}" "$@"; echo; }

echo "== 1. The application: authenticate with Kratos, authorize with Keto"
printf 'asha    POST /docs q3-plan          -> '; call asha -X POST $API/docs -d '{"id":"q3-plan","content":"Q3 numbers"}' | sed "s/${ID[asha]}/<asha-id>/"
printf 'ravi    POST /docs budget           -> '; call ravi -X POST $API/docs -d '{"id":"budget","content":"FY27"}' | sed "s/${ID[ravi]}/<ravi-id>/"
printf 'asha    GET  /docs/q3-plan          -> '; call asha $API/docs/q3-plan
printf 'mallory GET  /docs/q3-plan          -> '; call mallory $API/docs/q3-plan
printf 'nobody  GET  /docs/q3-plan          -> '; curl -s -w ' [%{http_code}]\n' $API/docs/q3-plan
printf 'mallory POST /docs/q3-plan/viewers  -> '; call mallory -X POST $API/docs/q3-plan/viewers -d "{\"user_id\":\"${ID[mallory]}\"}"
printf 'asha    POST /docs/q3-plan/viewers  -> '; call asha -X POST $API/docs/q3-plan/viewers -d "{\"user_id\":\"${ID[ravi]}\"}"
for who in asha ravi mallory; do printf '%-7s GET  /docs                  -> ' $who; call $who $API/docs; done

echo "== 2. The gateway: Oathkeeper decision API, bearer_token (Kratos) + remote_json (Keto)"
dec() { curl -s -o /dev/null -w '%{http_code}' -H 'Host: api.example.com' -H "Authorization: Bearer ${TOKEN[$1]}" "$DEC$2"; }
for who in asha ravi mallory; do echo "$who   /docs/q3-plan -> $(dec $who /docs/q3-plan)"; done
echo "-- remote_json pointed at /relation-tuples/check/openapi (always HTTP 200)"
echo "mallory /wrong-endpoint/docs/q3-plan -> $(dec mallory /wrong-endpoint/docs/q3-plan)"
echo "-- Mallory appends a JSON fragment naming Asha's identity to the document ID"
INJ="q3-plan%22,%22subject_set%22:%7B%22namespace%22:%22User%22,%22object%22:%22${ID[asha]}%22,%22relation%22:%22%22%7D,%22x%22:%22"
echo "naive template, permissive regex:  $(dec mallory /naive/docs/$INJ)"
echo "toJson template, permissive regex: $(dec mallory /tojson/docs/$INJ)"
echo "toJson template, strict regex:     $(dec mallory /docs/$INJ)"
echo "-- what reached Keto from the gateway (from Keto's JSON request log)"
$DOCKER logs $KN 2>&1 | python3 -I keto_log.py "${TOKEN[mallory]}"

echo "== 3. Keto unavailable"
$DOCKER stop -t 1 $KN >/dev/null
printf 'asha    GET  /docs/q3-plan          -> '; call asha $API/docs/q3-plan
echo "asha    gateway /docs/q3-plan       -> $(dec asha /docs/q3-plan)"
```

`keto_log.py` reads Keto's JSON request log and reports which headers arrived on the gateway's check calls and whether Mallory's raw token appears anywhere.

Output (Ory Kratos v26.2.0, Ory Keto v26.2.0, Ory Oathkeeper v26.2.0, Go SDKs v26.2.0, captured 2026-11-29; a second run was identical):

```text
identities created and logged in (identity IDs and session tokens are random per run)
== 1. The application: authenticate with Kratos, authorize with Keto
asha    POST /docs q3-plan          -> {"id":"q3-plan","owner":"<asha-id>"}
 [201]
ravi    POST /docs budget           -> {"id":"budget","owner":"<ravi-id>"}
 [201]
asha    GET  /docs/q3-plan          -> {"content":"Q3 numbers","id":"q3-plan"}
 [200]
mallory GET  /docs/q3-plan          -> {"error":"forbidden"}
 [403]
nobody  GET  /docs/q3-plan          -> {"error":"no session"}
 [401]
mallory POST /docs/q3-plan/viewers  -> {"error":"forbidden"}
 [403]
asha    POST /docs/q3-plan/viewers  ->  [204]
asha    GET  /docs                  -> {"docs":["q3-plan"]}
 [200]
ravi    GET  /docs                  -> {"docs":["budget","q3-plan"]}
 [200]
mallory GET  /docs                  -> {"docs":[]}
 [200]
== 2. The gateway: Oathkeeper decision API, bearer_token (Kratos) + remote_json (Keto)
asha   /docs/q3-plan -> 200
ravi   /docs/q3-plan -> 200
mallory   /docs/q3-plan -> 403
-- remote_json pointed at /relation-tuples/check/openapi (always HTTP 200)
mallory /wrong-endpoint/docs/q3-plan -> 200
-- Mallory appends a JSON fragment naming Asha's identity to the document ID
naive template, permissive regex:  200
toJson template, permissive regex: 403
toJson template, strict regex:     404
-- what reached Keto from the gateway (from Keto's JSON request log)
check requests from the gateway: 5; headers Keto logged: ['accept-encoding', 'authorization', 'content-length', 'content-type', 'user-agent']
authorization header as logged: 'Value is sensitive and has been redacted. To see the value set config key "log.leak_sensitive_values = true" or environment variable "LOG_LEAK_SENSITIVE_VALUES=true".'
log lines containing Mallory's raw session token: 0
== 3. Keto unavailable
asha    GET  /docs/q3-plan          -> {"error":"authorization unavailable"}
 [503]
asha    gateway /docs/q3-plan       -> 500
```

### Reading the output

**1. The application.** Creating a document made the creator its owner. Asha read her document; Mallory got 403; a request without a session got 401 before any Keto call. Mallory could not share Asha's document (`share` is owners only), and Asha could (204, adding Ravi as viewer). The list endpoint showed each user exactly what they may view: Ravi sees his own `budget` and the shared `q3-plan`, Mallory sees nothing.

**2. The gateway, correct rule.** Through Oathkeeper with `docs-safe`, Asha and Ravi are allowed and Mallory is denied, matching the application.

**The always-200 endpoint.** The `docs-wrong-endpoint` rule posts to `/relation-tuples/check/openapi`, which answers 200 with `{"allowed": false}` for a denial ([[08 - Keto APIs, Deployment and Testing]]). `remote_json` only looks at the status code, so Mallory was allowed. Always point `remote_json` at `/relation-tuples/check`, which answers 403 for a denial.

**JSON injection.** Mallory requested `/naive/docs/` followed by a percent-encoded fragment: `q3-plan","subject_set":{"namespace":"User","object":"<Asha's identity ID>","relation":""},"x":"`. Oathkeeper matches rules against the decoded path (`ExtractRegexGroups` in `rule/rule.go` uses `u.Path`), so the capture group contained real quotes. The naive template pasted it between quotes in the JSON payload, producing a body with a second `subject_set` key naming Asha. Keto's JSON decoder kept the last value of the duplicated key, checked whether *Asha* may view `q3-plan`, and the gateway let Mallory through: **a privilege escalation to any user whose identity ID she knows**. With `toJson`, the same input became one JSON string and the check was about Mallory (403). With the strict regex `<[a-zA-Z0-9-]+>`, the rule did not match at all (404).

> [!danger] Production-critical: build `remote_json` payloads with `toJson` and strict regexes
> Oathkeeper's `remote_json` payload is plain `text/template` output; nothing escapes values for JSON, and capture groups come from the percent-decoded path. Write every interpolated value as `{{ ... | toJson }}` without surrounding quotes, including `.Subject`, restrict capture groups to the characters an ID can contain, and point the authorizer at `/relation-tuples/check` (403 on deny), never `/check/openapi`.

**What Keto saw.** The gateway's check calls carried the end user's `Authorization` header, because `remote_json` copies it onto the request to Keto. Keto does not use it (it authenticates nothing), and its request log redacts it: "Value is sensitive and has been redacted. To see the value set config key "log.leak_sensitive_values = true" ...". No log line contained Mallory's raw token. Keep it that way: never enable `log.leak_sensitive_values` on Keto behind Oathkeeper, because every user's session token would land in Keto's logs.

**3. Keto unavailable.** With Keto stopped, the application answered 503 "authorization unavailable" and the gateway 500. Both failed closed. An application that writes `if err != nil || allowed` instead of handling the error separately fails open here.

## Caching decisions

Neither Keto v26.2.0 nor this application caches decisions, and Keto offers no consistency tokens to make a cache safe (snaptokens are "not yet implemented", [[02 - Zanzibar in Plain English]]). A cache in front of Keto makes revocations take effect only when entries expire: the new enemy problem with a window you chose. If check latency becomes a problem, first reduce depth and per-request checks (batch, filter candidates), then cache only decisions whose staleness you can accept, with short time-to-live values, never for `share`, `delete` or admin actions.

## How it looks in Ory

- **SDKs**: Ory publishes generated clients per language; in Go, `keto-client-go/v26`'s `PermissionAPI.CheckPermission`, `PermissionAPI.BatchCheckPermission` and `RelationshipAPI.CreateRelationship` are the calls used above. The SDKs speak REST; Keto's gRPC (Google's remote procedure call protocol) API is available through `github.com/ory/keto/proto` for services that prefer it ([[02 - Zanzibar in Plain English]] uses it).
- **Oathkeeper** offers `keto_engine_acp_ory` (for Keto's removed legacy ACP, access control policy, engine) and `remote_json` as Keto-related authorizers; use `remote_json` with Keto v26 ([[02 - Oathkeeper Rules]]).
- **Kratos and Keto are not linked automatically.** Kratos does not write relationships when identities are created or deleted. Write memberships from your application or from a Kratos webhook, and delete them when an identity is deleted.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every gateway request 401 | `bearer_token` without `preserve_path: true`; Kratos receives the request path instead of `/sessions/whoami` |
| Gateway allows everyone | `remote_json` pointed at `/relation-tuples/check/openapi` |
| A user reaches another user's objects through the gateway | Payload built with quoted interpolation instead of `toJson`; permissive capture regex |
| Gateway allows, application denies (or the reverse) | Different relation or object derivation in the rule and the route |
| Objects without owners | Relationship write not tied to object creation, or not rolled back on failure |
| Access remains after a user is deleted in Kratos | Relationships never cleaned up |
| Everything allowed during a Keto outage | Application treats a check error as allowed |
| Session tokens in Keto logs | `log.leak_sensitive_values` enabled behind a gateway that forwards `Authorization` |

## Debugging

- **Call Oathkeeper's decision API** (`/decisions/...` on the API port with the same `Host` and `Authorization` headers) to see what the gateway decides without involving the upstream.
- **Read Keto's request log** at `info` level with JSON format: each check shows path, status and headers (redacted), so you can see exactly what the gateway asked.
- **Render the payload in your head with hostile input**: replace each capture group with `x","subject_set":{...},"y":"` and see whether the JSON changes shape.
- **Compare the gateway rule and the application route** for the same URL: same namespace, object, relation and subject form.

## When to enforce where

| Situation | Enforce |
|---|---|
| Any route that touches a specific object | In the application (always) |
| Coarse rule per API prefix ("must be signed in", "must be member of tenant X") | At the gateway, plus the application |
| Lists and search results | In the application with batch checks |
| Writes of relationships (create, share, delete) | In the application only, after its own permission check |
| Legacy service you cannot change | At the gateway, with strict regexes, until the service can check itself |
| Background jobs and queue consumers | In the worker, with the identity carried in the job |

## Key takeaways

- The application must check: only it knows the real object and action, writes ownership, and filters lists. A gateway check is defence in depth.
- Fail closed: a Keto or Kratos error is 503, never "allowed".
- Oathkeeper `bearer_token` with Kratos needs `preserve_path: true`; `remote_json` must target `/relation-tuples/check` and treats any 200 as allow.
- Build `remote_json` payloads with `{{ ... | toJson }}` and strict capture regexes; plain templating allowed JSON injection and privilege escalation in Oathkeeper v26.2.0.
- Do not cache decisions casually; Keto v26.2.0 has no consistency tokens to make caches safe.

## Common misconceptions

- **"The gateway checks, so the service does not need to."** The gateway sees only URLs; anything reachable without the gateway, or any action not encoded in the path, is unprotected.
- **"`remote_json` reads Keto's `allowed` field."** It reads only the status code.
- **"Templates escape values."** Go's `text/template` escapes nothing; use `toJson`.
- **"Keto uses the forwarded Authorization header."** It ignores it; it is forwarded because `remote_json` always copies it.
- **"Kratos and Keto stay in sync automatically."** Nothing links them; your code writes and deletes relationships.

## Self-check questions

1. Why must the application check even when Oathkeeper checks every request?
2. What does `docsapi` do when Keto returns an error, and why?
3. Why did every gateway request fail with 401 before `preserve_path: true` was set?
4. Explain step by step how Mallory's injected request was allowed by the naive rule.
5. Which two changes each stopped the injection, and which response did each produce?
6. Why is pointing `remote_json` at `/relation-tuples/check/openapi` dangerous?

> [!success]- Answers
> 1. Only the application knows the real object and action (for example the difference between viewing and sharing), can write ownership on create, and can filter lists; and anything that bypasses the gateway would otherwise be unprotected.
> 2. It answers 503 "authorization unavailable", because treating an error as "allowed" would fail open during outages or misconfiguration.
> 3. Without it, Oathkeeper replaced the path of `check_session_url` with the incoming request path, so Kratos received `/docs/q3-plan` instead of `/sessions/whoami` and answered with an error.
> 4. Her path contained a percent-encoded JSON fragment; Oathkeeper matched against the decoded path, so the capture group held real quotes. The naive template inserted it inside quotes, adding a second `subject_set` key with Asha's identity. Keto's decoder kept the last value, checked Asha's permission, got allowed, and answered 200.
> 5. `toJson` around the capture group turned the whole fragment into one string, so the check was about Mallory and returned 403. A strict capture regex (`[a-zA-Z0-9-]+`) meant the rule did not match the path, giving 404.
> 6. That endpoint always answers 200 and reports the decision in the body; `remote_json` treats 200 as allow and never reads the body, so every authenticated user is allowed.

## Exercises

1. Add `DELETE /docs/{id}` to `docsapi`, guarded by a new `delete` permission for owners, and delete all of the document's relationships after removing it.
2. Write a Kratos webhook receiver that deletes all `User:<id>` relationships when an identity is deleted. Which Keto query finds them all?
3. Change `docs-safe` to also require tenant membership from a header that a trusted upstream sets, and explain why the header must be stripped from client requests.
4. Measure `GET /docs` with 45 documents, then rewrite it to run up to five batches concurrently and measure again.

## What changed in your mental model?

Before: wire Keto into the gateway and authorization is done. After: the application is the enforcement point that matters, with checks per route, ownership written on create, lists filtered with batch checks, and errors that fail closed. The gateway helps only if its templates are escaped, its regexes strict and its endpoint the one that answers 403. Small configuration details decide whether a correct model is enforced.

## Can you explain this to a teammate?

A teammate wrote a `remote_json` rule with `"object":"{{ printIndex .MatchContext.RegexpCaptureGroups 0 }}"` and a `<.+>` regex. Using the injection lines of the demo output, explain in two minutes what Mallory can do and the two-line fix.

## Red-team this design

> A team protects its API only with Oathkeeper. The rule matches `https://api.example.com/<.*>` and its `remote_json` payload is `{"namespace":"Doc","object":"{{ printIndex .MatchContext.RegexpCaptureGroups 0 }}","relation":"view","subject_id":"{{ print .Subject }}"}`, posted to `/relation-tuples/check/openapi`. Share requests (`POST /docs/{id}/share`) go through the same rule. The service caches "allowed" answers for one hour. Kratos identities are deleted on account closure; nothing else happens.

What can go wrong?

> [!success]- Discussion
> - **Always-200 endpoint**: every authenticated user is allowed everything.
> - **Even with the right endpoint**, `<.*>` plus quoted interpolation allows JSON injection, and the whole path (including `/share`) becomes the "object", so the check does not even ask the intended question.
> - **Share checked as view**: anyone who can view can share (and re-share), because the rule asks only `view`.
> - **Subject as bare `subject_id`** while other relationships use `User:` sets: checks silently miss them ([[03 - Namespaces, Relations, Tuples and Subject Sets]]).
> - **One-hour cache**: revocations take up to an hour.
> - **Closed accounts** keep relationships; a recycled or restored identity ID would inherit them, and audits show ghosts.

## Common interview and system-design question

*"Where should authorization be enforced in a microservice architecture with an API gateway?"* A strong answer places object-level checks in each service (the only place that knows the object and action), uses the gateway for authentication and coarse rules, and explains the risks of gateway-only enforcement: services reachable without the gateway, actions not visible in URLs, and template or regex mistakes. It covers failing closed, propagating identity to background jobs, writing relationships transactionally with object creation, list filtering, and the trade-off of caching decisions against revocation latency.

## What to build next

Continue with Oathkeeper itself in [[01 - What Oathkeeper Is]] and [[02 - Oathkeeper Rules]], then build [[Lab 11 - Protecting an API with Oathkeeper]]. When choosing whether a gateway layer is worth it, read [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]].

**Next:** [[01 - What Oathkeeper Is]]
