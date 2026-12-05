#iam-ory #labs #hydra

# Lab 18 - Workload identity

> [!abstract] What you will learn
> - How a Kubernetes ServiceAccount token becomes an Ory Hydra access token through the JWT bearer grant of RFC 7523, with no client secret anywhere.
> - How to write a Hydra trust record that pins one exact subject, and what each field of it (issuer, subject, scope, key, expiry) refuses when it does not match.
> - Why `allow_any_subject` turns "this cluster" into "every workload in this cluster", and why the API behind Hydra should still check the subject.
> - What Hydra cannot see: a token bound to a deleted pod still exchanges, a trust record past its `expires_at` keeps working until the janitor runs, and the cluster's key is copied in once and never refreshed.
> - How the same grant serves a CI job, with a trust record pinned to one repository and one branch, and why every other branch, pull request, environment job and sibling repository is refused.
> - How to do all of this on a machine where pods cannot run, by driving the Kubernetes API (TokenRequest, TokenReview, issuer discovery) directly.

## Objective

Replace two stored secrets with workload identity. A batch job, `billing-job`, runs in Kubernetes and needs to read reports from `api.example.com`; a GitHub Actions workflow in `octo-org/octo-repo` needs to deploy. Neither should hold a client secret. Each already has a token signed by its platform: the cluster signs ServiceAccount tokens, and the CI platform signs a token for each job. In this lab Hydra accepts those platform tokens as RFC 7523 authorization grants and issues its own short-lived access tokens, and a small reports API accepts only Hydra's tokens.

You will play Ravi, the platform administrator who registers the trust, and Mallory, who controls another workload in the same cluster and a fork of the repository. Every step is a request you can see and every refusal is captured.

The concepts are in [[01 - Machine Identity Basics]], [[02 - Kubernetes ServiceAccount Tokens]] and [[03 - CI and CD Workload Identity Federation]]; this lab joins them to Hydra end to end and probes the edges those chapters only mention.

> [!warning] Pods do not run on this lab machine
> The author's machine uses rootless Podman, which cannot start a kubelet until the `cpuset` cgroup controller is delegated to the user session ([[Lab 00 - Environment Setup]], step 2). This lab therefore runs only the Kubernetes control plane (a k3s API server with `--disable-agent`): every object is created, but the pod stays `Pending`. Everything that happens at the API level is real and captured: issuer discovery, the JWKS, TokenRequest, TokenReview and pod deletion. The two pod-level steps, the kubelet writing the projected token file and the container exchanging it, are replaced by `kubectl create token`, which calls the same TokenRequest API the kubelet calls. Those two steps are marked "not run here" below. If your machine passes Lab 00's cluster smoke test, run the pod-level exercise at the end.

## Prerequisites

- [[Lab 00 - Environment Setup]]: Docker or rootless Podman with the image `docker.io/rancher/k3s:v1.35.10-k3s1`, `kubectl`, Go 1.27, Python 3 and curl. The Hydra v26.2.0 binary from `demos/build-ory.sh` (or `ORY_BIN` pointing at one).
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` so the plain `docker` commands reach Podman. The k3s container runs with `--privileged`, which rootless Podman maps to your user's privileges only.
- Reading: [[02 - Kubernetes ServiceAccount Tokens]] and [[03 - CI and CD Workload Identity Federation]]. [[05 - Client Credentials, Refresh Tokens and Other Grants]] covers the other Hydra grants.
- Ports 24200 to 24203 free on `127.0.0.1`. No Kubernetes cluster of your own is touched: the script writes its own kubeconfig into a temporary folder and refuses to run `kubectl` against anything else.

All files are in `demos/06-labs/lab-18-workload-identity/`.

## Architecture

```mermaid
flowchart LR
    subgraph Cluster["Throwaway cluster: k3s API server 127.0.0.1:24200 (no kubelet)"]
        SA["ServiceAccounts demo/billing-job and demo/nosy"]
        TR["TokenRequest and TokenReview APIs"]
        Disc["issuer discovery and JWKS"]
    end
    CI["Stand-in CI issuer: lab18 mint (signs GitHub-shaped job tokens)"]
    subgraph Hydra["Hydra v26.2.0: public 24201, admin 24202"]
        Token["/oauth2/token (jwt-bearer grant)"]
        Trust["trust records: issuer + subject + scope + one JWK + expires_at"]
        Intro["/admin/oauth2/introspect"]
    end
    API["reports API 127.0.0.1:24203: GET /reports, POST /deploy"]
    Ravi["Ravi (curl to the admin API)"]
    Ravi -->|"copies the cluster JWK once"| Disc
    Ravi -->|"POST /admin/trust/grants/jwt-bearer/issuers"| Trust
    TR -->|"ServiceAccount token, aud = Hydra token URL"| Token
    CI -->|"job token, aud = Hydra token URL"| Token
    Token -->|"Hydra access token"| API
    API -->|"is it active, which sub and scope?"| Intro
```

There are three trust boundaries. The cluster trusts its own signing key and nothing else; Hydra trusts the cluster (and the CI issuer) only for the subjects and scopes in its trust records, and only through a public key that Ravi copied in; the reports API trusts only Hydra, which it asks about every token. The ServiceAccount token never reaches the API: it is spent at Hydra, once.

The exchange, as one sequence:

```mermaid
sequenceDiagram
    participant K as kube-apiserver
    participant W as billing-job
    participant H as Hydra
    participant R as reports API
    W->>K: TokenRequest (audience = Hydra token URL, bound to the pod)
    K-->>W: ServiceAccount JWT, 10 minutes, signed by the cluster key
    W->>H: POST /oauth2/token grant_type=jwt-bearer, client_id, scope, assertion
    Note over H: look up trust by iss + sub + kid, verify signature, aud, exp, iat, jti, scope
    H-->>W: access token ory_at_..., 1 hour, sub = system:serviceaccount:demo:billing-job
    W->>R: GET /reports, Authorization Bearer ory_at_...
    R->>H: POST /admin/oauth2/introspect
    H-->>R: active, sub, scope
    R-->>W: 200 only if scope and sub match the route
```

### Design decisions

| Decision | Choice here | Alternative | Why | Chapter |
|---|---|---|---|---|
| How Hydra trusts the cluster | One trust record per ServiceAccount, `subject` pinned | `allow_any_subject: true` | Every pod in the cluster can get a token from the same key; pinning limits the grant to one workload (step 7 shows the alternative) | [[02 - Kubernetes ServiceAccount Tokens]] |
| Audience of the ServiceAccount token | Hydra's token URL | The default API-server audience | RFC 7523 §3 item 3: the authorization server "MUST reject any JWT that does not contain its own identity as the intended audience"; a token for one audience cannot be replayed at another (step 5c) | [[03 - Resource Indicators and Audience]] |
| Client authentication | Public client, `token_endpoint_auth_method: none` | A client secret or `private_key_jwt` | The assertion is the credential; a secret would bring back the secret we are removing. Hydra v26.2.0 still requires a registered client on the request (step 5g shows what that means) | [[06 - Client Credentials]] |
| `oauth2.grant.jwt.max_ttl` | `1h` | `720h` (default) | Platform tokens live 10 minutes (Kubernetes minimum) to 5 minutes (CI); refusing anything longer limits a leaked long-lived token (step 10) | [[05 - Client Credentials, Refresh Tokens and Other Grants]] |
| `jti_optional`, `iat_optional` | `false` (the defaults, written out) | `true` | Replay protection needs `jti`; every assertion works once (step 5a) | [[05 - Client Credentials, Refresh Tokens and Other Grants]] |
| Resource server check | Introspection, then scope, then an exact subject list per route | Scope only | Hydra's trust record is not tied to a client, and a wide trust record (step 7) or a second record added later would silently widen access; the API keeps its own allow-list | [[05 - Service-to-Service Authentication Patterns]] |
| Hydra storage | SQLite file | `dsn: memory` | The janitor needs a database it can open from a second process (step 8) | [[10 - Hydra Configuration, Database and Deployment]] |
| CI trust subject | `repo:octo-org@65/octo-repo@74:ref:refs/heads/main` | The environment form `...:environment:prod` | The branch form pins repository and branch inside the subject Hydra matches; the environment form omits the branch ([[03 - CI and CD Workload Identity Federation]]) | [[03 - CI and CD Workload Identity Federation]] |

## Step 1: read the configuration

`hydra.yml` (the database comes from the `DSN` environment variable that `run.sh` sets):

```yaml
# Lab 18: Hydra v26.2.0 as the token service for workloads. The DSN comes from the environment (run.sh sets a SQLite file).
serve:
  public:
    host: 127.0.0.1
    port: 24201
  admin:
    host: 127.0.0.1
    port: 24202
urls:
  self:
    issuer: http://127.0.0.1:24201
  login: http://127.0.0.1:24209/login
  consent: http://127.0.0.1:24209/consent
oauth2:
  grant:
    jwt:
      jti_optional: false
      iat_optional: false
      max_ttl: 1h
secrets:
  system:
    - lab-18-system-secret-of-32-chars
log:
  level: error
```

`manifests.yaml` creates the namespace, two ServiceAccounts and the pod that would, on a cluster with a kubelet, receive a projected token for Hydra:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: demo
---
# The workload that Hydra will trust, by its exact subject system:serviceaccount:demo:billing-job.
apiVersion: v1
kind: ServiceAccount
metadata:
  name: billing-job
  namespace: demo
automountServiceAccountToken: false
---
# Another workload in the same namespace and the same cluster (same issuer, same signing key).
apiVersion: v1
kind: ServiceAccount
metadata:
  name: nosy
  namespace: demo
automountServiceAccountToken: false
---
# The pod-level version of step 3 and step 4: the kubelet writes a token for Hydra's token URL into the
# projected volume and refreshes it; the container exchanges it once for a Hydra access token.
# In this lab the cluster has no kubelet, so the pod stays Pending and run.sh calls TokenRequest itself.
apiVersion: v1
kind: Pod
metadata:
  name: billing-job
  namespace: demo
spec:
  serviceAccountName: billing-job
  containers:
    - name: job
      image: docker.io/curlimages/curl:8.14.1
      command:
        - sh
        - -c
        - >-
          curl -s http://127.0.0.1:24201/oauth2/token
          -d grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer
          -d client_id=billing-job -d scope=reports.read
          --data-urlencode assertion@/var/run/secrets/hydra/token;
          sleep 3600
      volumeMounts:
        - name: hydra-token
          mountPath: /var/run/secrets/hydra
          readOnly: true
  volumes:
    - name: hydra-token
      projected:
        sources:
          - serviceAccountToken:
              path: token
              audience: http://127.0.0.1:24201/oauth2/token
              expirationSeconds: 600
```

The projected volume is the pod-level form of step 3: the kubelet requests a token with `audience: http://127.0.0.1:24201/oauth2/token` and `expirationSeconds: 600` through TokenRequest and writes it to `/var/run/secrets/hydra/token`. The Kubernetes documentation says `expirationSeconds` "defaults to 1 hour and must be at least 10 minutes (600 seconds)" ([Kubernetes: Projected volumes](https://kubernetes.io/docs/concepts/storage/projected-volumes/#serviceaccounttoken), read 2026-11-29), and that "the kubelet proactively requests rotation for the token if it is older than 80% of its total time-to-live" ([Kubernetes: Configure Service Accounts for Pods](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/#launch-a-pod-using-service-account-token-projection), read 2026-11-29). `automountServiceAccountToken: false` keeps the default API-server token out of the pod, because this job never calls the Kubernetes API.

> [!warning] Not run here: the container's `curl`
> The pod's command is what the workload would do. It exchanges the token file once and then sleeps. If it ran the same `curl` again before the kubelet rotated the file, Hydra would answer `jti_known` (step 5a): a real workload caches the Hydra access token for its lifetime and exchanges again only when it needs a new one, reading the token file fresh each time.

## Step 2: read the reports API and the stand-in CI issuer

`main.go` builds one binary with two subcommands. `api` is the resource server: it introspects every token at Hydra's admin API, then checks the scope and an exact list of subjects per route. `mint` is the stand-in CI issuer, adapted from the demo of [[03 - CI and CD Workload Identity Federation]]: it signs tokens with GitHub Actions claim names and a fresh RSA key, prints the public key as a JWK, and can sign with a second key that has the same `kid` to play Mallory.

```go
// Lab 18 helper: two subcommands.
//
//	lab18 api             the reports API on 127.0.0.1:24203; it accepts only Hydra access tokens (checked by introspection)
//	lab18 mint JSON-ARRAY a stand-in CI issuer: prints one GitHub-Actions-shaped token per array element and its public JWK on stderr
//
// The stand-in issuer is adapted from demos/03-protocols/08-03-ci-workload-federation/main.go.
package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"
)

const (
	apiAddr     = "127.0.0.1:24203"
	introspect  = "http://127.0.0.1:24202/admin/oauth2/introspect"
	ciIssuerURL = "https://ci.example.com" // stands in for https://token.actions.githubusercontent.com
)

var b64 = base64.RawURLEncoding

// ---------- reports API (resource server) ----------

// Each route names the scope it needs and the exact subjects it serves. The subject check repeats
// the trust record's pin on purpose: Hydra's token says who the workload is, the API decides what it may do.
type route struct {
	scope    string
	subjects []string
}

var routes = map[string]route{
	"GET /reports": {"reports.read", []string{"system:serviceaccount:demo:billing-job"}},
	"POST /deploy": {"deploy", []string{"repo:octo-org@65/octo-repo@74:ref:refs/heads/main"}},
}

func api() {
	mux := http.NewServeMux()
	for pattern, rt := range routes {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			if !ok || tok == "" {
				w.Header().Set("WWW-Authenticate", `Bearer`)
				http.Error(w, "401 no bearer token", http.StatusUnauthorized)
				return
			}
			res, err := http.PostForm(introspect, url.Values{"token": {tok}})
			if err != nil {
				http.Error(w, "503 introspection failed", http.StatusServiceUnavailable)
				return
			}
			var in struct {
				Active bool   `json:"active"`
				Sub    string `json:"sub"`
				Scope  string `json:"scope"`
			}
			json.NewDecoder(res.Body).Decode(&in)
			res.Body.Close()
			switch {
			case !in.Active:
				w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
				http.Error(w, "401 token is not an active Hydra access token", http.StatusUnauthorized)
			case !slices.Contains(strings.Fields(in.Scope), rt.scope):
				w.Header().Set("WWW-Authenticate", `Bearer error="insufficient_scope", scope="`+rt.scope+`"`)
				http.Error(w, "403 scope "+rt.scope+" missing", http.StatusForbidden)
			case !slices.Contains(rt.subjects, in.Sub):
				http.Error(w, "403 subject "+in.Sub+" is not allowed here", http.StatusForbidden)
			default:
				fmt.Fprintf(w, "200 %s served to %s (scope %s)\n", pattern, in.Sub, in.Scope)
			}
		})
	}
	log.Fatal(http.ListenAndServe(apiAddr, mux))
}

// ---------- stand-in CI issuer ----------

type signer struct {
	key *rsa.PrivateKey
	kid string
}

func newSigner(kid string) *signer {
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		log.Fatal(err)
	}
	return &signer{k, kid}
}

func (s *signer) jwk() map[string]string {
	return map[string]string{"kty": "RSA", "alg": "RS256", "use": "sig", "kid": s.kid,
		"n": b64.EncodeToString(s.key.N.Bytes()), "e": b64.EncodeToString(big.NewInt(int64(s.key.E)).Bytes())}
}

func (s *signer) sign(claims map[string]any) string {
	h, _ := json.Marshal(map[string]string{"typ": "JWT", "alg": "RS256", "kid": s.kid})
	p, _ := json.Marshal(claims)
	in := b64.EncodeToString(h) + "." + b64.EncodeToString(p)
	d := sha256.Sum256([]byte(in))
	sig, err := rsa.SignPKCS1v15(rand.Reader, s.key, crypto.SHA256, d[:])
	if err != nil {
		log.Fatal(err)
	}
	return in + "." + b64.EncodeToString(sig)
}

// ciClaims is a push to main in octo-org/octo-repo, in GitHub's immutable subject format
// (claim names from GitHub's OIDC reference). Overrides replace claims; null deletes one.
func ciClaims(over map[string]any) map[string]any {
	now := time.Now().Unix()
	jti := make([]byte, 8)
	rand.Read(jti)
	c := map[string]any{
		"jti": fmt.Sprintf("%x", jti), "iss": ciIssuerURL, "aud": "https://github.com/octo-org",
		"sub":        "repo:octo-org@65/octo-repo@74:ref:refs/heads/main",
		"repository": "octo-org/octo-repo", "repository_id": "74", "repository_owner": "octo-org",
		"repository_owner_id": "65", "ref": "refs/heads/main", "ref_type": "branch", "event_name": "push",
		"workflow": "deploy", "job_workflow_ref": "octo-org/octo-repo/.github/workflows/deploy.yml@refs/heads/main",
		"actor": "asha", "run_id": "9001", "run_attempt": "1",
		"nbf": now - 60, "iat": now, "exp": now + 300,
	}
	for k, v := range over {
		if v == nil {
			delete(c, k)
		} else {
			c[k] = v
		}
	}
	return c
}

func mint(spec string) {
	var overs []map[string]any
	if err := json.Unmarshal([]byte(spec), &overs); err != nil {
		log.Fatal(err)
	}
	ci := newSigner("ci-key-1")
	mallory := newSigner("ci-key-1") // same kid, different private key
	for _, over := range overs {
		s := ci
		if over["_signer"] == "mallory" {
			s = mallory
			delete(over, "_signer")
		}
		fmt.Println(s.sign(ciClaims(over)))
	}
	j, _ := json.Marshal(ci.jwk())
	fmt.Fprintln(os.Stderr, string(j))
}

func main() {
	log.SetFlags(0)
	switch {
	case len(os.Args) == 2 && os.Args[1] == "api":
		api()
	case len(os.Args) == 3 && os.Args[1] == "mint":
		mint(os.Args[2])
	default:
		log.Fatal("usage: lab18 api | lab18 mint JSON-ARRAY")
	}
}
```

> [!warning] Toy code
> The reports API trusts Hydra's admin API over plain HTTP on `127.0.0.1` and does not cache introspection results; the issuer keeps its key in memory and the CI issuer URL `https://ci.example.com` is a label, not a server. Production APIs reach the admin API over a private network with TLS, cache results for a short time, and real CI tokens come from `https://token.actions.githubusercontent.com`.

## Step 3: read the run script

```bash
#!/usr/bin/env bash
# Lab 18: workload identity through Ory Hydra v26.2.0 and the RFC 7523 JWT bearer grant.
#   Part 1: a throwaway k3s API server (127.0.0.1:24200, no kubelet) issues ServiceAccount tokens; Hydra
#           (127.0.0.1:24201 public, 24202 admin) trusts exactly one ServiceAccount; the reports API (24203) accepts Hydra tokens.
#   Part 2: a stand-in CI issuer; Hydra trusts exactly one repository and branch.
# Podman users: export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock first.
# Every kubectl call goes through kc(), which pins --kubeconfig to this lab's own file and refuses any other API server.
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
K3S=docker.io/rancher/k3s:v1.35.10-k3s1
API=https://127.0.0.1:24200
PUB=http://127.0.0.1:24201
ADM=http://127.0.0.1:24202/admin
RAPI=http://127.0.0.1:24203
TOKURL=$PUB/oauth2/token
JB=urn:ietf:params:oauth:grant-type:jwt-bearer
TMP=$(mktemp -d -p . tmp.XXXX)
cleanup() {
  for p in ${HPID:-} ${APID:-}; do kill "$p" 2>/dev/null; done
  docker rm -f u37-lab18-k3s >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT
unset KUBECONFIG
KCFG=$TMP/kubeconfig
kc() { grep -q "server: $API" "$KCFG" 2>/dev/null || { echo "refusing: $KCFG does not point at $API" >&2; exit 1; }; kubectl --kubeconfig "$KCFG" "$@"; }
export DSN="sqlite://$PWD/$TMP/hydra.sqlite?_fk=true"

dec() { python3 -c '
import sys,json,base64,time
p=sys.argv[1].split(".")[1]; c=json.loads(base64.urlsafe_b64decode(p+"="*(-len(p)%4)))
now=int(time.time())
for k in ("iat","nbf","exp"):
    if k in c: c[k]="%d (now%+ds)" % (c[k], c[k]-now)
print("  claims: "+json.dumps(c, indent=2).replace("\n","\n  "))' "$1"; }
grant() { # assertion client scope -> one line
  curl -s $TOKURL -d grant_type=$JB -d client_id="$2" -d scope="$3" --data-urlencode "assertion=$1" | python3 -c '
import sys,json; d=json.load(sys.stdin)
if "access_token" in d: print("200 access_token=%s... token_type=%s expires_in=%s scope=%s" % (d["access_token"][:14], d["token_type"], d["expires_in"], d["scope"]))
else: print("400 %s: %s" % (d["error"], d.get("error_description","").replace("The request could not be authorized. ","").replace("The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. ","")))'; }
at() { curl -s $TOKURL -d grant_type=$JB -d client_id="$2" -d scope="$3" --data-urlencode "assertion=$1" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("access_token",""))'; }
callapi() { curl -s -X "$1" "$RAPI$2" ${3:+-H "Authorization: Bearer $3"}; }
review() { # token audience
  kc create -o json -f - <<EOF | python3 -c '
import sys,json; s=json.load(sys.stdin)["status"]
print("  TokenReview: " + json.dumps({k:s[k] for k in ("authenticated","error") if k in s} | ({"pod": s["user"]["extra"].get("authentication.kubernetes.io/pod-name")} if s.get("authenticated") else {})))'
{"apiVersion":"authentication.k8s.io/v1","kind":"TokenReview","spec":{"token":"$1","audiences":["$2"]}}
EOF
}
trust() { # json body -> prints id
  curl -s -X POST $ADM/trust/grants/jwt-bearer/issuers -H 'Content-Type: application/json' -d "$1" | python3 -c '
import sys,json; d=json.load(sys.stdin)
if "id" not in d: print("ERROR", d); sys.exit(1)
print(d["id"])'; }
showtrust() { curl -s $ADM/trust/grants/jwt-bearer/issuers | python3 -c '
import sys,json
for g in json.load(sys.stdin): print("  trust record:", json.dumps({"issuer":g["issuer"],"subject":g["subject"],"allow_any_subject":g["allow_any_subject"],"scope":g["scope"],"kid":g["public_key"]["kid"],"expires_at":g["expires_at"]}))'; }

echo "== 0. Versions and the throwaway cluster"
docker rm -f u37-lab18-k3s >/dev/null 2>&1
docker run -d --name u37-lab18-k3s --privileged -p 127.0.0.1:24200:6443 $K3S server --disable-agent \
  --disable=traefik,metrics-server,local-storage,servicelb,coredns --tls-san=127.0.0.1 \
  --kube-apiserver-arg=service-account-jwks-uri=$API/openid/v1/jwks >/dev/null
until docker exec u37-lab18-k3s test -s /etc/rancher/k3s/k3s.yaml 2>/dev/null; do sleep 1; done
docker exec u37-lab18-k3s cat /etc/rancher/k3s/k3s.yaml | sed 's#https://127.0.0.1:6443#'$API'#' > "$KCFG"
until kc get --raw /readyz >/dev/null 2>&1; do sleep 1; done
until kc get serviceaccount default -n default >/dev/null 2>&1; do sleep 1; done
echo "  $($HYDRA version | sed -n 's/^Version: *//p' | sed 's/^/hydra /'), $(go env GOVERSION), $(kc version -o json 2>/dev/null | python3 -c 'import sys,json; d=json.load(sys.stdin); print("k3s", d["serverVersion"]["gitVersion"], "kubectl", d["clientVersion"]["gitVersion"])')"
kc apply -f manifests.yaml | sed 's/^/  /'
sleep 2
echo "  pod billing-job phase: $(kc get pod billing-job -n demo -o jsonpath='{.status.phase}') (no kubelet here: the pod never runs)"
go build -o "$TMP/lab18" . || exit 1
$HYDRA migrate sql up -e --yes >/dev/null 2>&1 || { echo "migration failed"; exit 1; }
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > "$TMP/hydra.log" 2>&1 & HPID=$!
"$TMP/lab18" api & APID=$!
for _ in $(seq 100); do curl -sf http://127.0.0.1:24202/health/ready >/dev/null && break; sleep 0.3; done

echo; echo "== 1. The cluster as an issuer: discovery and JWKS, read through the API server"
kc get --raw /.well-known/openid-configuration | python3 -c 'import sys,json; d=json.load(sys.stdin); print("  " + json.dumps({k:d[k] for k in ("issuer","jwks_uri","id_token_signing_alg_values_supported")}))'
kc get --raw /openid/v1/jwks > "$TMP/jwks.json"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("  jwks:", [{k:(v if k!="n" else v[:12]+"...") for k,v in key.items()} for key in d["keys"]])' "$TMP/jwks.json"
ISS=$(kc get --raw /.well-known/openid-configuration | python3 -c 'import sys,json; print(json.load(sys.stdin)["issuer"])')
KEY=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["keys"][0]))' "$TMP/jwks.json")

echo; echo "== 2. Ravi registers one trust record (pinned subject) and one client at Hydra"
TID=$(trust '{"issuer":"'"$ISS"'","subject":"system:serviceaccount:demo:billing-job","scope":["reports.read"],
  "jwk":'"$KEY"',"expires_at":"'"$(date -u -d '+1 day' +%Y-%m-%dT%H:%M:%SZ)"'"}')
showtrust
curl -s -X POST $ADM/clients -H 'Content-Type: application/json' -d '{"client_id":"billing-job","token_endpoint_auth_method":"none",
  "scope":"reports.read","grant_types":["'$JB'"]}' | python3 -c 'import sys,json; d=json.load(sys.stdin); print("  client:", json.dumps({k:d[k] for k in ("client_id","token_endpoint_auth_method","grant_types","scope")}))'
curl -s -X POST $ADM/clients -H 'Content-Type: application/json' -d '{"client_id":"nosy","token_endpoint_auth_method":"none",
  "scope":"reports.read","grant_types":["'$JB'"]}' >/dev/null

echo; echo "== 3. The workload's token: TokenRequest for Hydra's token URL, bound to the pod (what the kubelet would mount)"
T1=$(kc create token billing-job -n demo --audience $TOKURL --duration 10m --bound-object-kind Pod --bound-object-name billing-job)
dec "$T1"

echo; echo "== 4. Exchange at Hydra, then call the reports API"
echo "  POST /oauth2/token grant_type=jwt-bearer client_id=billing-job scope=reports.read -> $(grant "$T1" billing-job reports.read)"
T1b=$(kc create token billing-job -n demo --audience $TOKURL --duration 10m --bound-object-kind Pod --bound-object-name billing-job)
HAT=$(at "$T1b" billing-job reports.read)
curl -s -d token=$HAT $ADM/oauth2/introspect | python3 -c 'import sys,json; d=json.load(sys.stdin); print("  introspection:", json.dumps({k:d.get(k) for k in ("active","sub","client_id","scope","aud","token_use")}))'
echo "  GET /reports with the Hydra token: $(callapi GET /reports "$HAT")"

echo; echo "== 5. What the pinned trust record refuses"
echo "  a. the same assertion again:                 $(grant "$T1" billing-job reports.read)"
NT=$(kc create token nosy -n demo --audience $TOKURL --duration 10m)
echo "  b. nosy's token (same cluster, same key):    $(grant "$NT" nosy reports.read)"
WA=$(kc create token billing-job -n demo --duration 10m)
echo "  c. billing-job, default API-server audience: $(grant "$WA" billing-job reports.read)"
T2=$(kc create token billing-job -n demo --audience $TOKURL --duration 10m)
echo "  d. billing-job asks for scope reports.write: $(grant "$T2" billing-job 'reports.read reports.write')"
echo "  e. the ServiceAccount token sent straight to the reports API: $(callapi GET /reports "$T2")"
echo "  f. the Hydra token on POST /deploy:          $(callapi POST /deploy "$HAT")"
T2c=$(kc create token billing-job -n demo --audience $TOKURL --duration 10m)
GAT=$(at "$T2c" nosy reports.read)
curl -s -d token=$GAT $ADM/oauth2/introspect | python3 -c 'import sys,json; d=json.load(sys.stdin); print("  g. billing-job'"'"'s token sent with client_id=nosy:", json.dumps({k:d.get(k) for k in ("active","sub","client_id","scope")}))'

echo; echo "== 6. A token bound to a deleted pod: TokenReview knows, Hydra does not"
T3=$(kc create token billing-job -n demo --audience $TOKURL --duration 10m --bound-object-kind Pod --bound-object-name billing-job)
kc delete pod billing-job -n demo --wait=true | sed 's/^/  /'
sleep 11
review "$T3" $TOKURL
echo "  Hydra, 11 s after the pod was deleted:        $(grant "$T3" billing-job reports.read)"
echo "  the Hydra token from step 4:                  $(callapi GET /reports "$HAT")"

echo; echo "== 7. Replace the pin with allow_any_subject (what not to do)"
curl -s -o /dev/null -w '  DELETE pinned trust record -> HTTP %{http_code}\n' -X DELETE $ADM/trust/grants/jwt-bearer/issuers/$TID
AID=$(trust '{"issuer":"'"$ISS"'","allow_any_subject":true,"scope":["reports.read"],"jwk":'"$KEY"',"expires_at":"'"$(date -u -d '+1 day' +%Y-%m-%dT%H:%M:%SZ)"'"}')
showtrust
NT2=$(kc create token nosy -n demo --audience $TOKURL --duration 10m)
NAT=$(at "$NT2" nosy reports.read)
curl -s -d token=$NAT $ADM/oauth2/introspect | python3 -c 'import sys,json; d=json.load(sys.stdin); print("  nosy now gets a Hydra token:", json.dumps({k:d.get(k) for k in ("active","sub","client_id","scope")}))'
echo "  nosy calls GET /reports: $(callapi GET /reports "$NAT")"
curl -s -o /dev/null -X DELETE $ADM/trust/grants/jwt-bearer/issuers/$AID

echo; echo "== 8. A trust record that expires, and the janitor"
EXP=$(date -u -d '+5 seconds' +%Y-%m-%dT%H:%M:%SZ)
trust '{"issuer":"'"$ISS"'","subject":"system:serviceaccount:demo:billing-job","scope":["reports.read"],"jwk":'"$KEY"',"expires_at":"'"$EXP"'"}' >/dev/null
showtrust
sleep 8
echo "  now: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
T4=$(kc create token billing-job -n demo --audience $TOKURL --duration 10m)
echo "  exchange after expires_at (assertion has a kid): $(grant "$T4" billing-job reports.read)"
echo "  hydra janitor --grants: $($HYDRA janitor --grants -e 2>&1 | grep -i -m1 'grants\|clean' || echo done)"
showtrust
T5=$(kc create token billing-job -n demo --audience $TOKURL --duration 10m)
echo "  exchange after the janitor ran:                  $(grant "$T5" billing-job reports.read)"

echo; echo "######## Part 2: a CI job's token, trust pinned to one repository and one branch"
echo; echo "== 9. Tokens from the stand-in CI issuer (GitHub Actions claim shapes, immutable subject format)"
A='"aud":"'$TOKURL'"'
"$TMP/lab18" mint '[
 {'"$A"'},
 {'"$A"'},
 {'"$A"',"sub":"repo:octo-org@65/octo-repo@74:ref:refs/heads/feature-x","ref":"refs/heads/feature-x"},
 {'"$A"',"sub":"repo:octo-org@65/octo-repo@74:pull_request","ref":"refs/pull/42/merge","event_name":"pull_request","actor":"mallory"},
 {'"$A"',"sub":"repo:octo-org@65/octo-repo@74:environment:prod","environment":"prod"},
 {'"$A"',"sub":"repo:octo-org/octo-repo:ref:refs/heads/main"},
 {'"$A"',"sub":"repo:octo-org@65/sandbox@4242:ref:refs/heads/main","repository":"octo-org/sandbox","repository_id":"4242","actor":"mallory"},
 {},
 {'"$A"',"_signer":"mallory"},
 {'"$A"',"exp":'$(( $(date +%s) + 7200 ))'}
]' > "$TMP/ci.tokens" 2> "$TMP/ci.jwk"
ci() { sed -n "${1}p" "$TMP/ci.tokens"; }
python3 -c '
import sys,json,base64
p=sys.argv[1].split(".")[1]; c=json.loads(base64.urlsafe_b64decode(p+"="*(-len(p)%4)))
print("  push to main, selected claims: " + json.dumps({k:c[k] for k in ("iss","aud","sub","repository_id","ref","event_name","job_workflow_ref")}))' "$(ci 1)"
trust '{"issuer":"https://ci.example.com","subject":"repo:octo-org@65/octo-repo@74:ref:refs/heads/main","scope":["deploy"],
  "jwk":'"$(cat "$TMP/ci.jwk")"',"expires_at":"'"$(date -u -d '+1 day' +%Y-%m-%dT%H:%M:%SZ)"'"}' >/dev/null
showtrust
curl -s -X POST $ADM/clients -H 'Content-Type: application/json' -d '{"client_id":"octo-repo-ci","token_endpoint_auth_method":"none",
  "scope":"deploy","grant_types":["'$JB'"]}' >/dev/null

echo; echo "== 10. Exchange each token at Hydra (client octo-repo-ci, scope deploy)"
row() { printf '  %-46s %s\n' "$1" "$2"; }
CAT=$(at "$(ci 1)" octo-repo-ci deploy)
row "push to main:" "200 access_token=${CAT:0:14}..."
echo "  POST /deploy with that Hydra token: $(callapi POST /deploy "$CAT")"
row "the same CI token again:" "$(grant "$(ci 1)" octo-repo-ci deploy)"
row "push to main, asking for scope reports.read:" "$(grant "$(ci 2)" octo-repo-ci reports.read)"
row "push to feature-x:" "$(grant "$(ci 3)" octo-repo-ci deploy)"
row "pull request (Mallory's fork):" "$(grant "$(ci 4)" octo-repo-ci deploy)"
row "job using environment prod on main:" "$(grant "$(ci 5)" octo-repo-ci deploy)"
row "old name-based subject format:" "$(grant "$(ci 6)" octo-repo-ci deploy)"
row "another repo in the same org:" "$(grant "$(ci 7)" octo-repo-ci deploy)"
row "default audience (https://github.com/octo-org):" "$(grant "$(ci 8)" octo-repo-ci deploy)"
row "Mallory's key, same kid, same claims:" "$(grant "$(ci 9)" octo-repo-ci deploy)"
row "valid for 2 hours (max_ttl is 1h):" "$(grant "$(ci 10)" octo-repo-ci deploy)"
```

What it does, in order: starts the k3s control plane in a container named `u37-lab18-k3s`, writes the cluster's kubeconfig into a temporary folder and wraps every `kubectl` call in `kc()`, which refuses to run unless that file points at `https://127.0.0.1:24200`; migrates a SQLite database and starts Hydra; starts the reports API; then runs steps 1 to 10. On exit it stops Hydra and the API, removes the container and deletes the temporary folder with the kubeconfig and the database.

## Step 4: run it

```bash
cd demos/06-labs/lab-18-workload-identity
export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock   # Podman only
./run.sh
```

Output (Hydra v26.2.0 built from source, k3s v1.35.10+k3s1, kubectl v1.37.0, Go 1.27.4, Podman 5.4.2, captured 2026-12-03):

```text
== 0. Versions and the throwaway cluster
  hydra v26.2.0, go1.27.4, k3s v1.35.10+k3s1 kubectl v1.37.0
  namespace/demo created
  serviceaccount/billing-job created
  serviceaccount/nosy created
  pod/billing-job created
  pod billing-job phase: Pending (no kubelet here: the pod never runs)

== 1. The cluster as an issuer: discovery and JWKS, read through the API server
  {"issuer": "https://kubernetes.default.svc.cluster.local", "jwks_uri": "https://127.0.0.1:24200/openid/v1/jwks", "id_token_signing_alg_values_supported": ["RS256"]}
  jwks: [{'use': 'sig', 'kty': 'RSA', 'kid': '20c0Lge0avDHqAYOrfJH9V8A48oAKd9VrZ64YbhL7w0', 'alg': 'RS256', 'n': 'wvot0-aJ4d7j...', 'e': 'AQAB'}]

== 2. Ravi registers one trust record (pinned subject) and one client at Hydra
  trust record: {"issuer": "https://kubernetes.default.svc.cluster.local", "subject": "system:serviceaccount:demo:billing-job", "allow_any_subject": false, "scope": ["reports.read"], "kid": "20c0Lge0avDHqAYOrfJH9V8A48oAKd9VrZ64YbhL7w0", "expires_at": "2026-12-04T16:06:07Z"}
  client: {"client_id": "billing-job", "token_endpoint_auth_method": "none", "grant_types": ["urn:ietf:params:oauth:grant-type:jwt-bearer"], "scope": "reports.read"}

== 3. The workload's token: TokenRequest for Hydra's token URL, bound to the pod (what the kubelet would mount)
  claims: {
    "aud": [
      "http://127.0.0.1:24201/oauth2/token"
    ],
    "exp": "1796314567 (now+600s)",
    "iat": "1796313967 (now+0s)",
    "iss": "https://kubernetes.default.svc.cluster.local",
    "jti": "30908ca5-4c70-4965-8675-3cacc5209d8b",
    "kubernetes.io": {
      "namespace": "demo",
      "pod": {
        "name": "billing-job",
        "uid": "66b0f70f-1449-4653-8655-186dde6d5c79"
      },
      "serviceaccount": {
        "name": "billing-job",
        "uid": "00aa77d1-def0-4b6e-9c50-6405dfac95a4"
      }
    },
    "nbf": "1796313967 (now+0s)",
    "sub": "system:serviceaccount:demo:billing-job"
  }

== 4. Exchange at Hydra, then call the reports API
  POST /oauth2/token grant_type=jwt-bearer client_id=billing-job scope=reports.read -> 200 access_token=ory_at_qZtyaIB... token_type=bearer expires_in=3600 scope=reports.read
  introspection: {"active": true, "sub": "system:serviceaccount:demo:billing-job", "client_id": "billing-job", "scope": "reports.read", "aud": ["http://127.0.0.1:24201/oauth2/token"], "token_use": "access_token"}
  GET /reports with the Hydra token: 200 GET /reports served to system:serviceaccount:demo:billing-job (scope reports.read)

== 5. What the pinned trust record refuses
  a. the same assertion again:                 400 jti_known: The jti was already used.
  b. nosy's token (same cluster, same key):    400 invalid_grant: No public JWK was registered for issuer 'https://kubernetes.default.svc.cluster.local' and subject 'system:serviceaccount:demo:nosy', and public key is required to check signature of JWT in 'assertion' request parameter.
  c. billing-job, default API-server audience: 400 invalid_grant: The JWT in 'assertion' request parameter MUST contain an 'aud' (audience) claim containing a value 'http://127.0.0.1:24201/oauth2/token' that identifies the authorization server as an intended audience.
  d. billing-job asks for scope reports.write: 400 invalid_scope: The requested scope is invalid, unknown, or malformed. The public key registered for issuer 'https://kubernetes.default.svc.cluster.local' and subject 'system:serviceaccount:demo:billing-job' is not allowed to request scope 'reports.write'.
  e. the ServiceAccount token sent straight to the reports API: 401 token is not an active Hydra access token
  f. the Hydra token on POST /deploy:          403 scope deploy missing
  g. billing-job's token sent with client_id=nosy: {"active": true, "sub": "system:serviceaccount:demo:billing-job", "client_id": "nosy", "scope": "reports.read"}

== 6. A token bound to a deleted pod: TokenReview knows, Hydra does not
  pod "billing-job" deleted from demo namespace
  TokenReview: {"error": "[invalid bearer token, service account token has been invalidated]"}
  Hydra, 11 s after the pod was deleted:        200 access_token=ory_at_sZj3pE9... token_type=bearer expires_in=3600 scope=reports.read
  the Hydra token from step 4:                  200 GET /reports served to system:serviceaccount:demo:billing-job (scope reports.read)

== 7. Replace the pin with allow_any_subject (what not to do)
  DELETE pinned trust record -> HTTP 204
  trust record: {"issuer": "https://kubernetes.default.svc.cluster.local", "subject": "", "allow_any_subject": true, "scope": ["reports.read"], "kid": "20c0Lge0avDHqAYOrfJH9V8A48oAKd9VrZ64YbhL7w0", "expires_at": "2026-12-04T16:06:19Z"}
  nosy now gets a Hydra token: {"active": true, "sub": "system:serviceaccount:demo:nosy", "client_id": "nosy", "scope": "reports.read"}
  nosy calls GET /reports: 403 subject system:serviceaccount:demo:nosy is not allowed here

== 8. A trust record that expires, and the janitor
  trust record: {"issuer": "https://kubernetes.default.svc.cluster.local", "subject": "system:serviceaccount:demo:billing-job", "allow_any_subject": false, "scope": ["reports.read"], "kid": "20c0Lge0avDHqAYOrfJH9V8A48oAKd9VrZ64YbhL7w0", "expires_at": "2026-12-03T16:06:24Z"}
  now: 2026-12-03T16:06:27Z
  exchange after expires_at (assertion has a kid): 200 access_token=ory_at_SwRxAhH... token_type=bearer expires_in=3600 scope=reports.read
  hydra janitor --grants: Successfully completed Janitor run on grants
  exchange after the janitor ran:                  400 invalid_grant: No public JWK was registered for issuer 'https://kubernetes.default.svc.cluster.local' and subject 'system:serviceaccount:demo:billing-job', and public key is required to check signature of JWT in 'assertion' request parameter.

######## Part 2: a CI job's token, trust pinned to one repository and one branch

== 9. Tokens from the stand-in CI issuer (GitHub Actions claim shapes, immutable subject format)
  push to main, selected claims: {"iss": "https://ci.example.com", "aud": "http://127.0.0.1:24201/oauth2/token", "sub": "repo:octo-org@65/octo-repo@74:ref:refs/heads/main", "repository_id": "74", "ref": "refs/heads/main", "event_name": "push", "job_workflow_ref": "octo-org/octo-repo/.github/workflows/deploy.yml@refs/heads/main"}
  trust record: {"issuer": "https://ci.example.com", "subject": "repo:octo-org@65/octo-repo@74:ref:refs/heads/main", "allow_any_subject": false, "scope": ["deploy"], "kid": "ci-key-1", "expires_at": "2026-12-04T16:06:28Z"}

== 10. Exchange each token at Hydra (client octo-repo-ci, scope deploy)
  push to main:                                  200 access_token=ory_at_eXyFUeM...
  POST /deploy with that Hydra token: 200 POST /deploy served to repo:octo-org@65/octo-repo@74:ref:refs/heads/main (scope deploy)
  the same CI token again:                       400 jti_known: The jti was already used.
  push to main, asking for scope reports.read:   400 invalid_scope: The requested scope is invalid, unknown, or malformed. The public key registered for issuer 'https://ci.example.com' and subject 'repo:octo-org@65/octo-repo@74:ref:refs/heads/main' is not allowed to request scope 'reports.read'.
  push to feature-x:                             400 invalid_grant: No public JWK was registered for issuer 'https://ci.example.com' and subject 'repo:octo-org@65/octo-repo@74:ref:refs/heads/feature-x', and public key is required to check signature of JWT in 'assertion' request parameter.
  pull request (Mallory's fork):                 400 invalid_grant: No public JWK was registered for issuer 'https://ci.example.com' and subject 'repo:octo-org@65/octo-repo@74:pull_request', and public key is required to check signature of JWT in 'assertion' request parameter.
  job using environment prod on main:            400 invalid_grant: No public JWK was registered for issuer 'https://ci.example.com' and subject 'repo:octo-org@65/octo-repo@74:environment:prod', and public key is required to check signature of JWT in 'assertion' request parameter.
  old name-based subject format:                 400 invalid_grant: No public JWK was registered for issuer 'https://ci.example.com' and subject 'repo:octo-org/octo-repo:ref:refs/heads/main', and public key is required to check signature of JWT in 'assertion' request parameter.
  another repo in the same org:                  400 invalid_grant: No public JWK was registered for issuer 'https://ci.example.com' and subject 'repo:octo-org@65/sandbox@4242:ref:refs/heads/main', and public key is required to check signature of JWT in 'assertion' request parameter.
  default audience (https://github.com/octo-org): 400 invalid_grant: The JWT in 'assertion' request parameter MUST contain an 'aud' (audience) claim containing a value 'http://127.0.0.1:24201/oauth2/token' that identifies the authorization server as an intended audience.
  Mallory's key, same kid, same claims:          400 invalid_grant: Unable to verify the integrity of the 'assertion' value.
  valid for 2 hours (max_ttl is 1h):             400 invalid_grant: The JWT in 'assertion' request parameter contains an 'exp' (expiration time) claim with value '2026-12-03T23:36:28+05:30' that is unreasonably far in the future, considering token issued at '2026-12-03T21:36:28+05:30'.
```

The run takes about 40 seconds, most of it waiting for the k3s API server and the two deliberate pauses in steps 6 and 8. A second run gave the same results line for line; the key ID, RSA modulus, UIDs, `jti` values, timestamps and access tokens are random per run, and `expires_in` is 3599 or 3600 depending on where the second boundary falls.

## Reading the output

### Step 0: a cluster with no kubelet

The pod is `Pending` and stays so. Every later step uses only the API server, which is the part of Kubernetes that issues and reviews ServiceAccount tokens.

### Step 1: the issuer Hydra must trust

The cluster calls itself `https://kubernetes.default.svc.cluster.local` (the script did not set `--service-account-issuer`, so this is k3s's default) and publishes one RS256 key. The `jwks_uri` points at `127.0.0.1:24200` only because the script set `--service-account-jwks-uri`; without it the API server advertises its container address. Hydra never fetches either URL. Ravi copies the key into the trust record himself, which is why key rotation is an operational task for this design (extension exercise 3).

### Step 2: one trust record, one subject

The trust record names the issuer, the exact subject `system:serviceaccount:demo:billing-job`, the only scope it may request, the key ID and an expiry. Hydra's validator demands either a subject or `allow_any_subject`, never both, and a JWK with a `kid` (`validateGrant` in `oauth2/trust/validator.go` at v26.2.0). The client `billing-job` has no secret; its only job is to be named on the request.

### Step 3: the assertion

A TokenRequest token is an ordinary JWT. `aud` is Hydra's token URL, `sub` is the ServiceAccount's username, `exp` is ten minutes after `iat`, `jti` is unique, and the `kubernetes.io` claim records the namespace, the ServiceAccount and the pod it is bound to. Hydra reads only the registered claims.

### Step 4: exchange and use

The token endpoint answers with an opaque `ory_at_...` token of type `bearer` for one hour with the requested scope. Introspection shows Hydra copied the assertion's `sub` and its `aud` (the token URL, not the API) into the new token (`HandleTokenEndpointRequest` in `fosite/handler/rfc7523/handler.go` calls `GrantAudience` for each assertion audience), so the reports API authorizes on scope and subject, never on `aud`. The API served the request.

### Step 5: what the pin refuses

- **a. Replay.** The same assertion again gets `jti_known`. Hydra remembers each `jti` until the assertion's `exp` (`MarkJWTUsedForTime`). RFC 7523 §3 item 7 makes this optional ("MAY"); Hydra makes it the default.
- **b. Another workload.** `nosy`'s token is signed by the same cluster key and carries the same issuer and audience, but Hydra looks up the key by issuer, subject and `kid` together (`GetPublicKey` in `persistence/sql/persister_grant_jwk.go`), finds nothing for `nosy`, and refuses before it even checks the signature. The error text reveals the subject Hydra looked for; it does not reveal which subjects are trusted.
- **c. Wrong audience.** A token minted for the API server's default audience is refused, as RFC 7523 §3 item 3 requires.
- **d. More scope than trusted.** `reports.write` is not in the trust record, so the whole request fails with `invalid_scope`; Hydra does not quietly grant the subset.
- **e. The platform token at the API.** The reports API asks Hydra whether the ServiceAccount JWT is an active Hydra token; it is not. Platform tokens are for the token endpoint only.
- **f. The right token at the wrong route.** The Hydra token has `reports.read`, not `deploy`.
- **g. The client is only a label.** `billing-job`'s assertion sent with `client_id=nosy` produced a token for subject `billing-job` with `client_id` `nosy`. Hydra's trust records are keyed by issuer and subject, not by client, and a public client proves nothing. Whoever holds a valid assertion gets the subject's token through any client allowed to use the grant. Authorize on `sub` and scope, not on `client_id`.

### Step 6: a bound token outlives its pod at Hydra

The token was bound to the pod `billing-job`. Eleven seconds after the pod was deleted, TokenReview says "service account token has been invalidated", but Hydra exchanged the same token without complaint: it verifies the signature offline and never asks the API server. The Kubernetes documentation states the limit plainly: offline verifiers "**do not verify** the claims embedded in the JWT token to be current and still valid", and "Clients that require assurance that a token's bound claims are still valid **MUST** use the TokenReview API" ([Kubernetes: Managing Service Accounts, Schema for service account private claims](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/#schema-for-service-account-private-claims), read 2026-11-29). The Hydra token issued in step 4 also kept working: deleting the workload does not revoke what it already obtained. Short assertion lifetimes and short Hydra token lifetimes bound this window; [[09 - Introspection and Revocation]] covers revoking the Hydra token.

### Step 7: `allow_any_subject`

With the pin replaced by `allow_any_subject: true`, `nosy` received a Hydra token with scope `reports.read`. Any pod in any namespace that can request a token for Hydra's audience gets the same. Only the reports API's subject list stopped `nosy` here. In a cluster, "any subject" includes every ServiceAccount, including ones created later by anyone with permission to create ServiceAccounts in some namespace.

### Step 8: an expired trust record still works

> [!danger] Finding: Hydra v26.2.0 ignores `expires_at` for assertions that carry a `kid`
> The trust record expired at `16:06:24Z`. Three seconds later (`now: 2026-12-03T16:06:27Z`) Hydra still exchanged a fresh token. The cause is in `persistence/sql/persister_grant_jwk.go` at v26.2.0: `GetPublicKey`, used when the assertion header has a `kid`, selects by `key_id`, `issuer` and subject with no condition on `expires_at`, and so does `GetPublicKeyScopes`; only `GetPublicKeys`, used when there is no `kid`, filters on `expires_at > NOW()` (`datetime('now')` on SQLite). Kubernetes ServiceAccount tokens and GitHub's tokens always carry a `kid`. The record stopped working only when `hydra janitor --grants` deleted it (`FlushInactiveGrants` deletes rows with `expires_at` in the past). Treat `expires_at` as a cleanup hint, not as a control: delete trust records explicitly when you revoke trust, and run the janitor on a schedule. Re-test on any Hydra upgrade.

After the janitor, the list of trust records is empty (no `trust record:` line is printed) and the exchange fails.

### Steps 9 and 10: the CI job

The stand-in token carries the claims a GitHub Actions job token has for a push to `main` in a repository that uses the immutable subject format ([[03 - CI and CD Workload Identity Federation]]), with `aud` set to Hydra's token URL, which a workflow requests explicitly. The trust record pins `repo:octo-org@65/octo-repo@74:ref:refs/heads/main` with scope `deploy`.

- The push to `main` exchanges, and `POST /deploy` serves it. The same token again is refused (`jti_known`), and asking for `reports.read` fails with `invalid_scope`.
- A feature branch, a pull request, a job that uses the `prod` environment, the same repository in the old name-based format, and a sibling repository all have a different `sub`, so Hydra finds no key for them. Note the environment case: a deploy workflow that uses a GitHub environment emits `...:environment:prod`, not the branch form, so the trust record must match the form the workflow really emits. Pinning the environment form would accept any branch allowed to use that environment, which is why environment protection rules matter in that design.
- The default audience fails the audience check. Mallory's key with the same `kid` fails the signature check (`Unable to verify the integrity`). A token valid for two hours fails `max_ttl`.

Hydra's conditions stop at issuer, subject, `kid`, audience, time claims and `jti`. It cannot also require `event_name` or `job_workflow_ref`; when those matter, either encode them in the subject (GitHub lets an organisation or repository customise the `sub` claim, [GitHub Docs: OIDC reference](https://docs.github.com/en/actions/reference/security/oidc)) or validate the CI token directly at the API, as the chapter's demo does.

## Expected browser behaviour

This lab has no browser flow: every party is a workload. Two things are worth opening while `run.sh` is paused (add `read` before the last line, or start Hydra by hand with the same `hydra.yml`):

- `http://127.0.0.1:24202/admin/trust/grants/jwt-bearer/issuers` shows the trust records as JSON, including the full public key Ravi registered.
- `http://127.0.0.1:24201/.well-known/openid-configuration` does **not** list `urn:ietf:params:oauth:grant-type:jwt-bearer` under `grant_types_supported`, although the grant works: Hydra v26.2.0 hard-codes that list to `authorization_code`, `implicit`, `client_credentials`, `refresh_token` and the device code grant (the discovery handler in `oauth2/handler.go`). Clients cannot discover the grant; they are configured for it.

The admin URL has no authentication; it is on `127.0.0.1` for that reason ([[10 - Hydra Configuration, Database and Deployment]]).

## How to verify success

- [ ] `./run.sh` finishes step 10 and matches the captured output apart from random values.
- [ ] Step 4 ends with `200 GET /reports served to system:serviceaccount:demo:billing-job`.
- [ ] Steps 5b and 10 show `No public JWK was registered` for every subject except the pinned ones.
- [ ] Step 6 shows TokenReview refusing the token and Hydra accepting it.
- [ ] Step 8 shows an exchange succeeding after `expires_at` and failing after the janitor. If it fails before the janitor on your build, your Hydra is newer and checks the expiry; record the version.
- [ ] `docker ps -a | grep u37-lab18` prints nothing after the run.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `../../bin/hydra: No such file or directory` | Hydra not built | Run `demos/build-ory.sh`, or `export ORY_BIN=<folder with hydra>` |
| The script hangs at step 0 | The k3s container did not start | `docker logs u37-lab18-k3s`; with Podman check `DOCKER_HOST`; free port 24200 |
| `refusing: ... does not point at https://127.0.0.1:24200` | The kubeconfig was not written, so `kc()` refused rather than fall back to your default context | Read the container log; never "fix" this by removing the guard |
| `invalid_grant ... MUST contain an 'aud' ... identifies the authorization server` | The token's audience is not exactly Hydra's token URL, including scheme, host, port and path | Request the token with `--audience` (or the projected volume's `audience`) equal to `urls.self.issuer` + `/oauth2/token` |
| `No public JWK was registered for issuer ... and subject ...` | No trust record for that exact issuer, subject and `kid`; or the cluster rotated its key | Compare the token's `iss`, `sub` and header `kid` with the trust record; register the new key |
| `Unable to verify the integrity of the 'assertion' value` | A trust record exists for the `kid`, but the key does not match the signer | Re-copy the JWK from the issuer's JWKS |
| `jti_known` | The same assertion was exchanged twice | Exchange once per token; cache the Hydra token |
| `invalid_scope` | A requested scope is not in the trust record. The jwt-bearer handler checks the trust record's scopes, not the client's `scope` field | Request only trusted scopes |
| `unauthorized_client ... not allowed to use authorization grant` | The client lacks `urn:ietf:params:oauth:grant-type:jwt-bearer` in `grant_types` | Add it to the client |
| `unreasonably far in the future` | `exp - iat` exceeds `oauth2.grant.jwt.max_ttl` | Shorten the assertion, or raise `max_ttl` deliberately |
| `docker: Error ... name is already in use` | A previous run was killed before cleanup | `docker rm -f u37-lab18-k3s` |

## Cleanup

`run.sh` stops Hydra and the reports API, removes the `u37-lab18-k3s` container and deletes its temporary folder (kubeconfig, SQLite database, Hydra log, built binary) on exit, including on Ctrl-C. After an interrupted run:

```bash
docker rm -f u37-lab18-k3s
pkill -f 'hydra serve all --dev --sqa-opt-out -c hydra.yml'
rm -rf tmp.*        # in demos/06-labs/lab-18-workload-identity
```

The k3s image stays in your image store for other labs.

## Extension exercises

1. **Pod level, on a machine that can run pods.** On the Lab 00 k3d cluster (with its own kubeconfig), run Hydra in the cluster or expose it to the pods, change the projected `audience` and the `curl` URL to the address the pods reach, apply `manifests.yaml`, and capture the pod's log. Then `kubectl exec` the same `curl` again and record the `jti_known` answer.
2. **TokenReview instead of Hydra.** Make the reports API accept the ServiceAccount token directly, calling TokenReview with its own token (it needs the `system:auth-delegator` ClusterRole, as in [[02 - Kubernetes ServiceAccount Tokens]]). Compare what it can check (bound pod still exists) with what it loses (Hydra's scopes and one token format for every caller).
3. **Key rotation.** Restart the k3s container with a new service-account key (or a second key file), and observe Hydra refusing the new tokens. Write the automation Ravi needs: fetch the JWKS, add a trust record for each new `kid`, delete records for keys that left the JWKS.
4. **Two jobs, one subject.** Run a second pod under `billing-job` and show both get identical Hydra tokens. Decide whether the API needs to tell them apart, and if so, which claim it would need (Hydra does not copy the `kubernetes.io` claims).
5. **Real GitHub tokens.** In a test repository, run a workflow with `permissions: id-token: write` that requests a token for your Hydra's audience and prints only its decoded claims. Register GitHub's current keys and exchange the token at a Hydra reachable from the runner, or replay the claims with `lab18 mint`.
6. **Expiry fix.** Patch `GetPublicKey` and `GetPublicKeyScopes` in a local Hydra checkout to add the same `expires_at` condition `GetPublicKeys` uses, rebuild, and confirm step 8 now fails before the janitor.

## Key takeaways

- The JWT bearer grant turns a platform-signed token into an access token from your own authorization server; nothing secret is stored in the workload.
- A Hydra trust record is the whole policy: issuer, exact subject, allowed scopes, one public key by `kid`, and an expiry. Pin the subject; `allow_any_subject` trusts every workload the issuer can name.
- The assertion's audience must be Hydra's token URL, its `jti` works once, and its lifetime must fit `max_ttl`. Each of these turned a real attack into a captured `400`.
- Hydra verifies offline: it cannot see that a bound pod was deleted, it does not refresh the issuer's keys, and in v26.2.0 it does not enforce a trust record's `expires_at` for assertions with a `kid` until the janitor removes the record.
- The client on a jwt-bearer request is a label when it is public. The resource server should authorize on the token's subject and scope, and keep its own allow-list.
- The same mechanism works for CI, where the subject string is the policy. Pin a subject that includes the repository by ID and the branch, and know which subject form your workflow emits.

## Common misconceptions

- **"Hydra fetches the cluster's JWKS like an OIDC relying party."** It stores one static JWK per trust record (step 1 and extension 3).
- **"Deleting the pod revokes its token."** Only for verifiers that call TokenReview. Hydra exchanged a bound token after the pod was gone (step 6), and the Hydra token from before kept working.
- **"`expires_at` ends the trust."** Not in v26.2.0 when the assertion has a `kid` (step 8).
- **"The `client_id` identifies the workload."** The `sub` does; any public client allowed to use the grant can carry any valid assertion (step 5g).
- **"Trusting the cluster is enough, the namespace is in the token."** With `allow_any_subject`, every ServiceAccount in every namespace qualifies (step 7). Hydra does not read the `kubernetes.io` claim.
- **"The CI trust record for `environment:prod` pins the branch."** The environment subject form has no branch in it; only environment protection rules restrict branches there.

## Self-check questions

1. Which three values does Hydra use to find the public key for an assertion, and what does it answer when none matches?
2. Why did `nosy`'s token fail in step 5 but succeed in step 7, although the token and the key were the same kind?
3. In step 6, TokenReview and Hydra disagreed about the same token. Which one was right, and why could Hydra not know better?
4. What does the step 8 finding mean for an operator who sets `expires_at` to the end of a contractor's engagement?
5. Why does the reports API check the subject when Hydra already pinned it?
6. A deploy workflow uses `environment: prod`. Which `sub` will its token carry, and what must the trust record say?

> [!success]- Answers
> 1. The issuer, the subject and the header's `kid` (`GetPublicKey`); without a `kid`, issuer and subject with every registered key tried in turn. With no match: `invalid_grant` "No public JWK was registered for issuer ... and subject ...".
> 2. The pinned record matched only `system:serviceaccount:demo:billing-job`. The `allow_any_subject` record matches any subject from that issuer and key, so `nosy`'s token found a key and passed every other check.
> 3. TokenReview was right: the token was bound to a pod that no longer existed. Hydra verifies the signature and registered claims offline and has no channel to the API server, so it cannot learn that the binding is gone.
> 4. The contractor's workload keeps exchanging tokens after that date until someone deletes the record or `hydra janitor --grants` runs. The operator must delete trust explicitly, schedule the janitor and alert on exchanges by subjects that should have ended.
> 5. Defence in depth: a future trust record (another `allow_any_subject`, a second subject with the same scope) or a mistake in one would otherwise widen access silently, as step 7 showed. The API states who may call each route.
> 6. `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:prod` in the immutable format (or `repo:<owner>/<repo>:environment:prod` in the old one). The trust record must name exactly that subject, and branch restrictions must come from the environment's protection rules, since the subject no longer says which branch ran.

## Exercises

1. Draw the table of every refusal in steps 5 and 10, with the check that caused it (lookup, signature, audience, time, `jti`, scope, API) and the RFC 7523 §3 item it implements, if any.
2. Write the trust records Ravi would register for three ServiceAccounts in two namespaces with different scopes, and the reports API's route table that matches them.
3. Change `max_ttl` to `5m` and rerun. Which steps fail now, and why is that a problem for Kubernetes but not for CI?
4. Write a one-page runbook for "the cluster's ServiceAccount signing key was leaked": what Mallory can do at Hydra, which trust records to delete, and in which order to rotate.

## What changed in your mental model?

Before: a workload authenticates with a secret someone put in it. After: a workload authenticates with a short-lived statement its platform signed about it, and the authorization server's trust record is the entire policy for that statement. The interesting security properties are not in the cryptography, which worked every time, but in what the verifier chooses to compare: an exact subject or any subject, the audience, a single use, a maximum age, an expiry it may or may not enforce, and facts such as pod deletion it cannot see at all.

## Can you explain this to a teammate?

A teammate asks: "Why can't we just trust the cluster and let Hydra issue tokens to whatever pod asks?" In two minutes, using steps 5b, 7 and 5g of the output, explain what "trust the cluster" means at Hydra, who else would get tokens, and the two places this lab puts the subject check.

## Red-team this design

> A platform team lets every team's workloads call internal APIs through Hydra. To keep it simple, they register one trust record for the cluster with `allow_any_subject: true`, scopes `reports.read reports.write deploy`, `expires_at` five years out, and one public client `cluster` with the jwt-bearer grant. Pods mount the default API-server token and send it as the assertion; Hydra's token URL was added to the API server's `--api-audiences` so that it is accepted. `max_ttl` is left at its default, and the APIs check only the scope.

What can go wrong?

> [!success]- Discussion
> - **Any subject with all scopes:** every ServiceAccount, in every namespace, present or future, can get `reports.write` and `deploy`. A compromised low-value pod becomes a deployer. Pin subjects and give each its own scopes.
> - **Default API-server token as the assertion:** that token is also accepted by the Kubernetes API, so the same credential works at both, and Hydra-bound tokens can be replayed against the API server and the reverse. Use a projected token whose only audience is Hydra's token URL.
> - **APIs check scope only:** nothing stops the over-broad trust; add a subject allow-list per route.
> - **Five-year `expires_at`:** in v26.2.0 it is not enforced for assertions with a `kid` anyway (step 8), but it signals that nobody reviews trust. Short expiries, scheduled janitor runs and an inventory of records are the real control.
> - **One key, copied once:** when the cluster rotates its signing key, every workload breaks at once; if the old key leaks, Hydra keeps trusting it until someone deletes the record. Automate trust records from the JWKS.
> - **One public client:** `client_id` carries no meaning, so audit logs at Hydra cannot attribute requests to teams. Register one client per workload, and log the subject.
> - **Default `max_ttl` 720h:** a leaked long-lived token (for example a legacy Secret-based token, if one were ever trusted) could be exchanged for a month. Keep `max_ttl` close to the platform's real token lifetime.

## Common interview and system-design question

*"How should a batch job in Kubernetes authenticate to an internal API without a stored secret?"* A strong answer starts from projected ServiceAccount tokens with a dedicated audience and short lifetime, then chooses between two verifiers: the API calls TokenReview (sees pod deletion, needs Kubernetes access and only works in-cluster), or a central authorization server exchanges the token for its own access token through RFC 7523 (one token format and scope model for every caller, but offline verification, static keys to rotate and a subject-pinned trust per workload). It covers audience, replay (`jti`), maximum age, the difference between the platform identity and authorization (scopes and per-route subject checks), key rotation automation, and what happens when the pod is deleted. Strong candidates mention SPIFFE as the cross-platform alternative ([[04 - mTLS and SPIFFE]]), RFC 8693 token exchange for claim mapping (absent in Hydra v26.2.0, [[08 - Token Exchange]]) and the CI equivalent with subject formats ([[06 - Internal Microservices and Service-to-Service Auth]]).

## What to build next

Do [[Lab 19 - Sender-Constrained Tokens with DPoP]]: the Hydra tokens in this lab are bearer tokens, so anyone who copies one can use it for an hour. Lab 19 binds a token to a key the client holds. Then read [[07 - Threat Model - Machine-to-Machine Services]] and [[15 - Threat Model - CLI Tools and CI Pipelines]] for the threats around both halves of this lab, and [[09 - Running Ory on Kubernetes]] for running Hydra where the workloads are.

**Next:** [[Lab 19 - Sender-Constrained Tokens with DPoP]]
