#iam-ory #protocols #hydra

# Client credentials

> [!abstract] What you will learn
> - The client credentials grant: how a service gets an access token for itself, with no user, no browser and no consent screen.
> - Why a client-credentials token is not a user token, what its `sub` means, and the "client impersonating resource owner" attack RFC 9700 describes, reproduced against Ory Hydra v26.2.0.
> - What to put in the request (`scope`, `audience`) and what Hydra issues when you leave them out.
> - Why there is no refresh token, and how a client should cache and renew tokens instead, shown with Go's `golang.org/x/oauth2/clientcredentials`.
> - How the client should authenticate (secrets, `private_key_jwt`, workload identity, the JWT bearer grant) and where this grant stops being the right tool.
> - The Hydra settings that matter: per-client lifespans, audience allow-lists and default scope behaviour.

## The problem

PrintShop runs a nightly job that pulls yesterday's order report from `api.example.com`. No user is involved: the job runs at 02:00 on a server, acting for PrintShop itself. There is nobody to redirect to a login page and nobody to approve a consent screen. Yet the API still needs to know who is calling and what that caller may do, and the job's credential should be narrow, short-lived and revocable, like any OAuth token.

RFC 6749's abstract mentions this case from the start: OAuth lets an application obtain access "either on behalf of a resource owner … or by allowing the third-party application to obtain access on its own behalf." The second half is the **client credentials grant**.

## The grant

RFC 6749 §4.4: "The client can request an access token using only its client credentials (or other supported means of authentication) when the client is requesting access to the protected resources under its control, or those of another resource owner that have been previously arranged with the authorization server (the method of which is beyond the scope of this specification)" ([RFC 6749 §4.4](https://www.rfc-editor.org/rfc/rfc6749#section-4.4)). And immediately: "The client credentials grant type MUST only be used by confidential clients."

```mermaid
sequenceDiagram
    autonumber
    participant J as Nightly job (confidential client)
    participant AS as Hydra token endpoint
    participant RS as Reports API (api.example.com)
    J->>AS: POST /oauth2/token<br/>Authorization: Basic (client_id:secret)<br/>grant_type=client_credentials&scope=reports.read&audience=https://api.example.com
    Note over AS: authenticate client<br/>client may use client_credentials<br/>scope within client's allowed scope<br/>audience within client's allowed audience
    AS-->>J: 200 {access_token, token_type: bearer, expires_in, scope} (no refresh_token)
    Note over J: cache the token until shortly before expires_in
    J->>RS: GET /reports/daily Bearer access_token
    RS->>AS: POST /admin/oauth2/introspect (or verify a JWT locally)
    AS-->>RS: active, sub = client_id, client_id, aud, scope
    Note over RS: check aud includes itself, scope includes reports.read,<br/>and that this endpoint accepts machine callers
    RS-->>J: 200 report
    Note over J: next run within the token's lifetime reuses the cached token
```

Two lines in the RFC shape everything else:

- **No refresh token.** RFC 6749 §4.4.3: "A refresh token SHOULD NOT be included." The client can always get a new access token with its own credentials, so a refresh token would only be a second long-lived credential to protect ([[05 - Refresh Tokens and Rotation]]).
- **Confidential clients only.** A public client has no credentials to present, so a client-credentials token for it would be a token for anyone who knows its `client_id` ([[02 - Roles, Clients and Client Authentication]]).

## Not a user token

A token from this grant represents the *client*. There is no resource owner in the flow, or rather, the client is its own resource owner. The JWT access token profile says what `sub` should then contain, as quoted in RFC 9700 §4.15: "In cases of access tokens obtained through grants where no resource owner is involved, such as the client credentials grant, the value of "sub" SHOULD correspond to an identifier the authorization server uses to indicate the client application" ([RFC 9700 §4.15](https://www.rfc-editor.org/rfc/rfc9700#section-4.15), quoting RFC 9068).

That creates a trap for resource servers. RFC 9700 §4.15 continues: "If both options are possible, a resource server may mistake a client's identity for the identity of a resource owner. For example, if a client is able to choose its own client_id during registration with the authorization server, a malicious client may set it to a value identifying a resource owner (e.g., a sub value if OpenID Connect is used). If the resource server cannot properly distinguish between access tokens obtained with involvement of the resource owner and those without, the client may accidentally be able to access resources belonging to the resource owner." The countermeasure (§4.15.1): "Authorization servers SHOULD NOT allow clients to influence their client_id or any other claim that could cause confusion with a genuine resource owner if a common namespace for client IDs and user identifiers exists … Where this cannot be avoided, authorization servers MUST provide other means for the resource server to distinguish between the two types of access tokens."

So a resource server needs a rule for telling machine tokens from user tokens, and endpoints like `/me/photos` must refuse machine tokens. The demo shows what happens without that rule.

## What to request

| Parameter | Purpose | If omitted (Hydra v26.2.0) |
|---|---|---|
| `grant_type=client_credentials` | Selects the grant | Required |
| `scope` | The actions the job needs, from the client's allowed list | Token has **no scope**, unless `oauth2.client_credentials.default_grant_allowed_scope` is `true` |
| `audience` | The resource server(s) the token is for (Hydra's parameter; RFC 8707's standard parameter is `resource`, [[03 - Resource Indicators and Audience]]) | Token has **no audience** |
| Client authentication | Proves the job is the client | Required; the grant is refused for public clients |

RFC 9700 §2.3 asks for exactly this narrowing: tokens "SHOULD be audience-restricted to a specific resource server", and a resource server that receives a token not meant for it "MUST refuse to serve the respective request."

## Seeing it: a nightly job, a reports API and a borrowed name

The demo runs Hydra v26.2.0 without any login or consent app (none is needed for this grant), plus a Go program with two roles:

- `m2m api`: a reports API on `127.0.0.1:20255` that introspects every token at Hydra and requires `aud` to include `https://api.example.com` and the right scope. It has `/reports/daily` (scope `reports.read`), a naive `/me/photos` that returns the photos of whoever `sub` names, and a fixed `/v2/me/photos` that refuses tokens where `sub == client_id`.
- `m2m batch`: the nightly job, using `golang.org/x/oauth2/clientcredentials`, which caches the token and fetches a new one shortly before it expires.

`main.go` (Go 1.27.4; Ory Hydra Go SDK `github.com/ory/hydra-client-go/v26` v26.2.0; `golang.org/x/oauth2` v0.36.0):

```go
// "api": a reports API that introspects tokens at Hydra. "batch": a nightly job using client credentials.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	hydra "github.com/ory/hydra-client-go/v26"
	"golang.org/x/oauth2/clientcredentials"
)

const audience = "https://api.example.com"

var logger = log.New(os.Stdout, "", 0)

func api() {
	cfg := hydra.NewConfiguration()
	cfg.Servers = hydra.ServerConfigurations{{URL: "http://127.0.0.1:20252"}}
	admin := hydra.NewAPIClient(cfg).OAuth2API
	photos := map[string][]string{"asha": {"goa-beach.jpg", "passport-scan.jpg"}}

	check := func(w http.ResponseWriter, r *http.Request, scope string, userOnly bool) *hydra.IntrospectedOAuth2Token {
		tok, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		in, _, err := admin.IntrospectOAuth2Token(r.Context()).Token(tok).Execute()
		deny := func(code int, why string) *hydra.IntrospectedOAuth2Token {
			logger.Printf("[api] %s %s -> %d (%s)", r.Method, r.URL.Path, code, why)
			http.Error(w, why, code)
			return nil
		}
		switch {
		case err != nil || !in.Active:
			return deny(401, "token not active")
		case !slices.Contains(in.Aud, audience):
			return deny(401, fmt.Sprintf("audience %v does not include %s", in.Aud, audience))
		case !slices.Contains(strings.Fields(in.GetScope()), scope):
			return deny(403, fmt.Sprintf("scope %q lacks %s", in.GetScope(), scope))
		case userOnly && in.GetSub() == in.GetClientId():
			return deny(403, "client credentials token (sub == client_id) on a user endpoint")
		}
		logger.Printf("[api] %s %s -> 200 sub=%s client_id=%s", r.Method, r.URL.Path, in.GetSub(), in.GetClientId())
		return in
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /reports/daily", func(w http.ResponseWriter, r *http.Request) {
		if in := check(w, r, "reports.read", false); in != nil {
			fmt.Fprintf(w, `{"report":"daily","generated_for":%q}`, in.GetClientId())
		}
	})
	mux.HandleFunc("GET /me/photos", func(w http.ResponseWriter, r *http.Request) {
		if in := check(w, r, "photos.read", false); in != nil {
			json.NewEncoder(w).Encode(photos[in.GetSub()])
		}
	})
	mux.HandleFunc("GET /v2/me/photos", func(w http.ResponseWriter, r *http.Request) {
		if in := check(w, r, "photos.read", true); in != nil {
			json.NewEncoder(w).Encode(photos[in.GetSub()])
		}
	})
	log.Fatal(http.ListenAndServe("127.0.0.1:20255", mux))
}

func batch(id, secret string) {
	conf := &clientcredentials.Config{
		ClientID:       id,
		ClientSecret:   secret,
		TokenURL:       "http://127.0.0.1:20251/oauth2/token",
		Scopes:         []string{"reports.read"},
		EndpointParams: map[string][]string{"audience": {audience}},
	}
	client := conf.Client(context.Background())
	start := time.Now()
	for _, at := range []time.Duration{0, 2 * time.Second, 12 * time.Second} {
		time.Sleep(time.Until(start.Add(at)))
		resp, err := client.Get("http://127.0.0.1:20255/reports/daily")
		if err != nil {
			log.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		tok, _ := strings.CutPrefix(resp.Request.Header.Get("Authorization"), "Bearer ")
		fmt.Printf("t=%2.0fs  token ...%s  -> %d %s\n", time.Since(start).Seconds(), tok[len(tok)-8:], resp.StatusCode, body)
	}
}

func main() {
	switch os.Args[1] {
	case "api":
		api()
	case "batch":
		batch(os.Args[2], os.Args[3])
	}
}
```

`run.sh` (in `demos/03-protocols/02-06-client-credentials/`, with `hydra.yml`):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
[ -x "$HYDRA" ] || { echo "Hydra not found at $HYDRA: run ../../build-ory.sh or set ORY_BIN"; exit 1; }
PUB=http://127.0.0.1:20251 ADM=http://127.0.0.1:20252 API=http://127.0.0.1:20255
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
go build -o bin/m2m . || exit 1
rm -f hydra.log api.log
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > hydra.log 2>&1 & HPID=$!
for _ in $(seq 50); do curl -sf $PUB/health/ready > /dev/null && break; sleep 0.2; done
./bin/m2m api > api.log 2>&1 & APID=$!
sleep 0.5
call() { local r; r=$(curl -s -w '|%{http_code}' "$@"); printf 'HTTP %s  %s\n' "${r##*|}" "$(printf %s "${r%|*}" | tr -d '\n')"; }
echo "Hydra $($HYDRA version | sed -n 's/^Version: *//p'), $(go version | cut -d' ' -f3), golang.org/x/oauth2 $(grep x/oauth2 go.mod | awk '{print $2}')"

echo; echo "== 1. Ravi registers the nightly reports job as a confidential client (Hydra picks the client_id)"
C=$(curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_name":"reports-nightly","grant_types":["client_credentials"],"scope":"reports.read offline_access","audience":["https://api.example.com"]}')
ID=$(echo "$C" | json 'd["client_id"]'); SECRET=$(echo "$C" | json 'd["client_secret"]')
echo "client_id=$ID  token_endpoint_auth_method=$(echo "$C" | json 'd["token_endpoint_auth_method"]')  secret=${SECRET:0:4}... (shown once)"

echo; echo "== 2. Token request with no scope and no audience"
R=$(curl -s -u "$ID:$SECRET" -d grant_type=client_credentials $PUB/oauth2/token); echo "$R" | json 'json.dumps({k:(v[:20]+"..." if k=="access_token" else v) for k,v in d.items()})'
call -H "Authorization: Bearer $(echo "$R" | json 'd["access_token"]')" $API/reports/daily

echo; echo "== 3. Token request with scope and audience (plus offline_access, to see whether a refresh token comes back)"
echo "POST /oauth2/token  Authorization: Basic base64(client_id:secret)"
echo "     grant_type=client_credentials&scope=reports.read+offline_access&audience=https://api.example.com"
R=$(curl -s -D hdr.txt -u "$ID:$SECRET" -d grant_type=client_credentials --data-urlencode "scope=reports.read offline_access" --data-urlencode "audience=https://api.example.com" $PUB/oauth2/token)
grep -iE '^(HTTP|cache-control)' hdr.txt | tr -d '\r'; rm -f hdr.txt
echo "$R" | json 'json.dumps({k:(v[:20]+"..." if k=="access_token" else v) for k,v in d.items()})'
AT=$(echo "$R" | json 'd["access_token"]')
echo "introspection: $(curl -s -d token=$AT $ADM/admin/oauth2/introspect | json 'json.dumps({k:d.get(k) for k in ("active","sub","client_id","aud","scope","token_use")})')"
call -H "Authorization: Bearer $AT" $API/reports/daily

echo; echo "== 4. Asking for what the client was not registered for"
echo "audience https://billing.example.com: $(curl -s -u "$ID:$SECRET" -d grant_type=client_credentials --data-urlencode "audience=https://billing.example.com" $PUB/oauth2/token | json 'd["error"]+": "+d["error_description"].split(". ")[-1]')"
echo "scope reports.write:                 $(curl -s -u "$ID:$SECRET" -d grant_type=client_credentials -d scope=reports.write $PUB/oauth2/token | json 'd["error"]+": "+d["error_description"].split(". ")[-1]')"

echo; echo "== 5. The Go batch job (x/oauth2 clientcredentials), access token lifespan set to 20 s for this client"
curl -s -o /dev/null -X PUT $ADM/admin/clients/$ID/lifespans -H 'Content-Type: application/json' -d '{"client_credentials_grant_access_token_lifespan":"20s"}'
./bin/m2m batch "$ID" "$SECRET"

echo; echo "== 6. A client whose chosen client_id equals a user's subject"
curl -s -o /dev/null -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_id":"asha","client_secret":"not-really-asha-123","grant_types":["client_credentials"],"scope":"photos.read","audience":["https://api.example.com"]}'
M=$(curl -s -u asha:not-really-asha-123 -d grant_type=client_credentials -d scope=photos.read --data-urlencode "audience=https://api.example.com" $PUB/oauth2/token | json 'd["access_token"]')
echo "introspection: $(curl -s -d token=$M $ADM/admin/oauth2/introspect | json 'json.dumps({k:d.get(k) for k in ("sub","client_id","scope")})')"
echo "GET /me/photos (uses sub as the user):          $(call -H "Authorization: Bearer $M" $API/me/photos)"
echo "GET /v2/me/photos (rejects sub == client_id):   $(call -H "Authorization: Bearer $M" $API/v2/me/photos)"

kill $APID $HPID; wait $APID $HPID 2>/dev/null
echo; echo "== API log"; cat api.log
```

Output (Ory Hydra v26.2.0, Go 1.27.4, `golang.org/x/oauth2` v0.36.0, captured 2026-11-29; a second run produced identical output apart from the random client ID, secret, tokens and `expires_in` varying between 3599 and 3600):

```text
Hydra v26.2.0, go1.27.4, golang.org/x/oauth2 v0.36.0

== 1. Ravi registers the nightly reports job as a confidential client (Hydra picks the client_id)
client_id=6d690dd4-4283-492c-9d24-2b2d7e2bb27c  token_endpoint_auth_method=client_secret_basic  secret=aowM... (shown once)

== 2. Token request with no scope and no audience
{"access_token": "ory_at_UWJp7R-IxGSWG...", "expires_in": 3599, "scope": "", "token_type": "bearer"}
HTTP 401  audience [] does not include https://api.example.com

== 3. Token request with scope and audience (plus offline_access, to see whether a refresh token comes back)
POST /oauth2/token  Authorization: Basic base64(client_id:secret)
     grant_type=client_credentials&scope=reports.read+offline_access&audience=https://api.example.com
HTTP/1.1 200 OK
Cache-Control: no-store
{"access_token": "ory_at_SyyCkbL9GkKE9...", "expires_in": 3599, "scope": "reports.read offline_access", "token_type": "bearer"}
introspection: {"active": true, "sub": "6d690dd4-4283-492c-9d24-2b2d7e2bb27c", "client_id": "6d690dd4-4283-492c-9d24-2b2d7e2bb27c", "aud": ["https://api.example.com"], "scope": "reports.read offline_access", "token_use": "access_token"}
HTTP 200  {"report":"daily","generated_for":"6d690dd4-4283-492c-9d24-2b2d7e2bb27c"}

== 4. Asking for what the client was not registered for
audience https://billing.example.com: invalid_request: Requested audience 'https://billing.example.com' has not been whitelisted by the OAuth 2.0 Client.
scope reports.write:                 invalid_scope: The OAuth 2.0 Client is not allowed to request scope 'reports.write'.

== 5. The Go batch job (x/oauth2 clientcredentials), access token lifespan set to 20 s for this client
t= 0s  token ...wqNKQj-8  -> 200 {"report":"daily","generated_for":"6d690dd4-4283-492c-9d24-2b2d7e2bb27c"}
t= 2s  token ...wqNKQj-8  -> 200 {"report":"daily","generated_for":"6d690dd4-4283-492c-9d24-2b2d7e2bb27c"}
t=12s  token ...5-1NgL1o  -> 200 {"report":"daily","generated_for":"6d690dd4-4283-492c-9d24-2b2d7e2bb27c"}

== 6. A client whose chosen client_id equals a user's subject
introspection: {"sub": "asha", "client_id": "asha", "scope": "photos.read"}
GET /me/photos (uses sub as the user):          HTTP 200  ["goa-beach.jpg","passport-scan.jpg"]
GET /v2/me/photos (rejects sub == client_id):   HTTP 403  client credentials token (sub == client_id) on a user endpoint

== API log
[api] GET /reports/daily -> 401 (audience [] does not include https://api.example.com)
[api] GET /reports/daily -> 200 sub=6d690dd4-4283-492c-9d24-2b2d7e2bb27c client_id=6d690dd4-4283-492c-9d24-2b2d7e2bb27c
[api] GET /reports/daily -> 200 sub=6d690dd4-4283-492c-9d24-2b2d7e2bb27c client_id=6d690dd4-4283-492c-9d24-2b2d7e2bb27c
[api] GET /reports/daily -> 200 sub=6d690dd4-4283-492c-9d24-2b2d7e2bb27c client_id=6d690dd4-4283-492c-9d24-2b2d7e2bb27c
[api] GET /reports/daily -> 200 sub=6d690dd4-4283-492c-9d24-2b2d7e2bb27c client_id=6d690dd4-4283-492c-9d24-2b2d7e2bb27c
[api] GET /me/photos -> 200 sub=asha client_id=asha
[api] GET /v2/me/photos -> 403 (client credentials token (sub == client_id) on a user endpoint)
```

### Reading the output

**Step 1, registration.** Ravi created a confidential client without choosing an ID, so Hydra generated a UUID. The client may request `reports.read` and `offline_access`, only for the audience `https://api.example.com`. The secret is shown once ([[15 - API Keys and Service Credentials]] showed that Hydra stores only a PBKDF2 hash).

**Step 2, an underspecified request.** With no `scope` and no `audience`, Hydra still issued a token, with `"scope": ""` and, as the API's log shows, an empty audience. The API refused it (`401 audience [] does not include https://api.example.com`). Hydra grants client-credentials scopes only when asked, unless `oauth2.client_credentials.default_grant_allowed_scope` is turned on (`GrantAllClientCredentialsScopesPerDefault` in `driver/config/provider.go`, default `false`); and the audience check (`DefaultAudienceMatchingStrategy` in `fosite/audience_strategy.go`) passes trivially when none is requested. A token that works nowhere is the safe outcome, but it confuses people; always send both parameters.

**Step 3, a proper request.** The response has `Cache-Control: no-store`, an access token, `expires_in` and `scope`, and **no `refresh_token`**, even though `offline_access` was requested and granted: fosite's client-credentials handler never issues one (`PopulateTokenEndpointResponse` in `fosite/handler/oauth2/flow_client_credentials.go` only calls `IssueAccessToken`), following RFC 6749 §4.4.3. Introspection shows the defining property of this grant: **`sub` equals `client_id`**. There is no user. The API accepted the token because both audience and scope matched.

**Step 4, the client's registration is the ceiling.** An audience the client is not registered for (`https://billing.example.com`) and a scope it is not registered for (`reports.write`) were both refused at the token endpoint.

**Step 5, caching and renewal.** The job called the API three times. Calls at 0 s and 2 s used the same token (`...wqNKQj-8`): `clientcredentials` caches it. At 12 s it used a new one (`...5-1NgL1o`) even though the 20-second token had not expired: the `oauth2` package treats a token as expired 10 seconds early (`defaultExpiryDelta = 10 * time.Second` in `golang.org/x/oauth2/token.go`) so that a token never expires in flight. A job that instead requested a new token for every API call would multiply load on the authorization server and the number of live tokens it stores, for no benefit.

**Step 6, the borrowed name.** The admin API let Ravi (or a compromised provisioning script) create a client with `client_id: asha`. Its client-credentials token introspects as `sub: asha`, exactly what Asha's own user tokens show ([[03 - Authorization Code Flow with PKCE]]). The naive `/me/photos` trusted `sub` and returned Asha's photos to a machine that has nothing to do with her. The fixed `/v2/me/photos` applied a rule, "a token whose `sub` equals its `client_id` is a client-credentials token", and refused it. This is the attack in RFC 9700 §4.15.

The `sub == client_id` rule is a heuristic that works with Hydra because Hydra sets `sub` to the client ID for this grant. It is not airtight: if a user's subject could equal some client's ID and that user authorized that same client, a user token would look like a machine token. Robust fixes are on the authorization server side:

- Never let anyone choose client IDs that can collide with user subjects. Hydra's dynamic registration already forces UUIDs ([[02 - Roles, Clients and Client Authentication]]); the admin API does not, so your provisioning process must.
- Give users and clients different identifier namespaces: Kratos identity IDs are UUIDs, and Hydra's generated client IDs are UUIDs too, but prefixes such as `user:` or `client:` remove all doubt.
- Use separate audiences or scopes for machine access, so user-facing endpoints never accept machine tokens at all.
- With JWT access tokens, add an explicit claim (Hydra's consent and token hooks can add claims) that says how the token was obtained.

> [!danger] Production-critical
> A resource server that maps `sub` to a user account must first establish that the token was issued *for* a user. With Hydra, client-credentials tokens carry `sub = client_id`, and the admin API accepts any client ID you choose, including one that equals a user's subject. Never let client IDs be chosen freely by people or systems that should not be able to act as users.

## How the client authenticates

The client credentials grant is only as strong as the client authentication behind it, because that authentication *is* the whole flow.

| Method | Strength | Notes |
|---|---|---|
| `client_secret_basic` | A shared secret in configuration, sent on every token request | Simple; rotate secrets, store them in a secret manager; mind the encoding rule ([[02 - Roles, Clients and Client Authentication]]) |
| `private_key_jwt` | The client signs a short-lived assertion with a private key; the server stores only the public key | RFC 9700 §2.5's recommendation; Hydra supports it and rejects replayed assertions ([[15 - API Keys and Service Credentials]]) |
| Mutual TLS ([RFC 8705](https://www.rfc-editor.org/rfc/rfc8705)) | A client certificate in the TLS handshake, and certificate-bound tokens | Not implemented in Hydra v26.2.0 |
| JWT bearer grant ([RFC 7523 §2.1](https://www.rfc-editor.org/rfc/rfc7523#section-2.1)) | `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` with an `assertion` JWT from a trusted issuer, for example a Kubernetes service account token or a CI system's OIDC token | Removes static secrets entirely: the workload proves its identity with a token its platform issues. Hydra supports it through trust relationships (`POST /admin/trust/grants/jwt-bearer/issuers`, `oauth2/trust/handler.go`; grant handler `compose.RFC7523AssertionGrantFactory` registered in `fositex/config.go`), although its discovery document's hard-coded `grant_types_supported` list (`oauth2/handler.go`) does not mention it. [[02 - Kubernetes ServiceAccount Tokens]], [[03 - CI and CD Workload Identity Federation]] and [[Lab 18 - Workload Identity]] build on this |

> [!info] RFC 10070 changes the assertion audience (November 2026)
> [RFC 10070](https://www.rfc-editor.org/rfc/rfc10070) updates RFC 7521, 7522, 7523 and 9126. For a client authentication JWT it says the `aud` claim "MUST use the issuer identifier [RFC8414] of the authorization server as its sole value", and the token endpoint URL must not be used. Hydra v26.2.0 does the opposite: it requires `aud` to contain the token endpoint URL (`audienceMatchesTokenURLs` in `fosite/client_authentication.go`) and rejects an issuer-only `aud` with `invalid_client`. Until Hydra changes, clients talking to Hydra must keep the token endpoint URL in `aud`; libraries that follow RFC 10070 strictly will not work against it. See [[08 - Specification and RFC Index]].

The trend is clear: from shared secrets, to private keys, to platform-issued workload identity where there is no long-lived secret to leak at all.

## How it looks in Ory

| Hydra v26.2.0 | Behaviour |
|---|---|
| Endpoint | `POST /oauth2/token` with `grant_type=client_credentials` |
| Client requirements | `grant_types` contains `client_credentials`; not public (`token_endpoint_auth_method` other than `none`) |
| `scope` | Checked against the client's `scope` under `strategies.scope` (wildcard by default, [[04 - Scopes, Consent and Grants]]); nothing granted if omitted, unless `oauth2.client_credentials.default_grant_allowed_scope: true` |
| `audience` | Checked against the client's `audience` list; empty if omitted. Repeated `audience` parameters or one space-separated value both work (`GetAudiences` in `fosite/audience_strategy.go`) |
| Token | Opaque `ory_at_…` by default, or a JWT with `strategies.access_token: jwt` ([[14 - Access, ID and Refresh Tokens]] showed its claims) |
| `sub` | The client ID |
| Refresh token | Never issued |
| Lifetime | `ttl.access_token` (default `1h`), or per client: `client_credentials_grant_access_token_lifespan` via `PUT /admin/clients/{id}/lifespans` |
| Custom claims | A token hook (`oauth2.token_hook`) can add claims at issuance |
| Revocation | `POST /oauth2/revoke` with the token; rotating the client's secret stops new tokens but does not revoke issued ones; deleting the client also deletes its stored tokens (foreign keys `ON DELETE CASCADE` in `persistence/sql/migrations/`), so opaque tokens die at introspection, while JWT access tokens keep working at local validators until `exp` |

> [!warning] Trap
> Changing a client's secret prevents *new* tokens, but already-issued opaque tokens die only if you revoke them (or they expire). Deleting the client is different in Hydra v26.2.0: its token rows are removed by `ON DELETE CASCADE` foreign keys (`persistence/sql/migrations/`), so its opaque tokens become inactive at once (captured in `demos/08-threat-models/13-service-accounts`, step 5). In both cases JWT access tokens keep working at local validators until `exp`. For a leaked machine credential, rotate the secret **and** revoke outstanding tokens, and keep machine-token lifetimes short.

## In the homelab

The capstone's machine clients (a backup job that calls an internal API, CI pipelines that deploy) are client-credentials clients. The most attractive option for workloads already running in the homelab's Kubernetes cluster is the JWT bearer grant with Kubernetes service account tokens, which removes static client secrets; whether to use it or start with `private_key_jwt` is a capstone design decision ([[02 - Kubernetes ServiceAccount Tokens]] lays out the options). Either way, client IDs are generated, never chosen to match people, and each client gets exactly one audience.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `invalid_grant` "marked as public … not allowed to use authorization grant 'client_credentials'" | Client registered with `token_endpoint_auth_method: none` |
| `unauthorized_client` "not allowed to use authorization grant 'client_credentials'" | `client_credentials` missing from the client's `grant_types` |
| Token issued, but every API rejects it | No `audience` and/or no `scope` requested (step 2) |
| `invalid_request` "Requested audience … has not been whitelisted" | Audience not in the client's registration |
| Authorization server overloaded by token requests | Clients fetch a new token per API call instead of caching |
| Intermittent `401` right at token expiry | Client uses tokens until the last second; renew early (x/oauth2 does, with a 10-second margin) |
| A service account can read a user's data | API used `sub` as a user ID without checking the token type; colliding client ID (step 6) |
| Leaked client secret still yields API access after the secret was changed | Outstanding tokens not revoked |

## Debugging

- **Introspect the token** and compare `sub` with `client_id`: equal means a client-credentials token.
- **Check `aud` and `scope`** in the introspection result before blaming the API.
- **Read the client** (`GET /admin/clients/{id}`): `grant_types`, `scope`, `audience`, `token_endpoint_auth_method`, and the per-grant lifespan fields.
- **Count token requests per client** in Hydra's logs or metrics; a job that requests thousands of tokens per hour is not caching.

## When to use client credentials

| Situation | Use |
|---|---|
| A backend service calls an API for itself | Client credentials, with `scope` and `audience` |
| A service calls an API on behalf of a user who started the request | Not this grant: pass the user's token or use token exchange ([[08 - Token Exchange]]) |
| A workload on Kubernetes or in CI | JWT bearer grant with platform-issued tokens, or `private_key_jwt` ([[05 - Service-to-Service Authentication Patterns]]) |
| A script on a laptop | Not this grant if a human is present; use device flow or loopback PKCE so the action is tied to a person ([[07 - Device Authorization Flow]]) |
| A partner integration with no users | Client credentials with `private_key_jwt`, one client per partner, narrow audience |
| One internal script, one internal API, low stakes | An API key may be enough ([[15 - API Keys and Service Credentials]]) |

## Key takeaways

- The client credentials grant gives a confidential client an access token for itself: no user, no browser, no consent, no refresh token.
- The token's subject is the client. Resource servers must distinguish machine tokens from user tokens; RFC 9700 §4.15 describes the attack when they do not, and the demo reproduced it with a client named `asha`.
- Always request `scope` and `audience`. Hydra issues a scope-less, audience-less token otherwise.
- Cache tokens and renew them shortly before expiry; Go's `clientcredentials` does this with a 10-second margin.
- The grant is only as strong as client authentication: prefer `private_key_jwt` or platform workload identity (JWT bearer grant) over shared secrets. Hydra v26.2.0 supports both, but not mutual TLS.
- Rotating a client's secret does not revoke tokens it already holds; deleting the client ends its opaque tokens but not locally validated JWTs.

## Common misconceptions

- **"A service token can stand in for any user."** It represents the client only. Acting for a user needs that user's delegation (their token, or token exchange).
- **"`sub` is always a user ID."** For client-credentials tokens it is the client ID.
- **"Machine clients need refresh tokens."** They can always ask again with their credentials.
- **"Client credentials are fine for a CLI."** A CLI is a public client and has no credentials it can keep secret; and when a human runs it, the action should be tied to that human.
- **"If the token has no scope, it can do everything."** In Hydra and in a correctly written API it can do nothing.

## Self-check questions

1. Why does RFC 6749 restrict the client credentials grant to confidential clients?
2. What did Hydra put in `sub` for the client-credentials token, and why does that matter to a resource server?
3. Why did the token from step 2 fail at the API?
4. Why does `clientcredentials` fetch a new token at 12 s when the token was valid for 20 s?
5. Name two ways to stop a client from impersonating a user through a colliding `sub`.
6. A client secret leaked. What two things must you do, and why is one not enough?

> [!success]- Answers
> 1. Because the grant's only security is client authentication. A public client cannot keep credentials confidential, so anyone could obtain its tokens.
> 2. The client ID. A resource server that treats `sub` as a user identifier will mistake the client for a user if the IDs can collide (RFC 9700 §4.15).
> 3. It had no audience and no scope; the API requires `aud` to include `https://api.example.com` and the right scope.
> 4. The `oauth2` package treats tokens as expired 10 seconds before `expiry` (`defaultExpiryDelta`), so at 12 s the 20-second token counts as expired and is renewed early.
> 5. Generate client IDs (never let anyone choose one that could equal a user subject), use separate namespaces or prefixes for users and clients, use separate audiences or scopes for machine access, or add an explicit token-type claim through a hook.
> 6. Rotate the secret (stops new tokens) and revoke the tokens already issued (stops current access). Rotation alone leaves outstanding tokens valid until they expire.

## Exercises

1. Run `demos/03-protocols/02-06-client-credentials/run.sh`. Then set `oauth2.client_credentials.default_grant_allowed_scope: true` in `hydra.yml` and rerun step 2. What scope does the token get now, and why is this setting risky?
2. Change the reports job to authenticate with `private_key_jwt` (reuse the key-generation code from `demos/02-web-security/15-apikeys/hydra/assert/`). Which `clientcredentials.Config` fields change, and what replaces the secret?
3. Switch Hydra to `strategies.access_token: jwt` and make the API validate tokens locally from Hydra's JWKS instead of introspecting. What must it check, and how does it now tell a client-credentials token from a user token?
4. Add a `POST /admin/revoke-client` endpoint to the API demo's operator tooling that rotates a client's secret and revokes its outstanding token; verify the old token stops working.

## What changed in your mental model?

Before: client credentials is "OAuth for services", basically a fancier API key. After: it is the one grant where the client is the resource owner, which makes the token's subject a machine, and every resource server must know the difference before it maps `sub` to an account. Its security is entirely the client's authentication, so the real design work is how the workload proves who it is: from shared secrets toward private keys and platform-issued identity.

## Can you explain this to a teammate?

A teammate's new internal job calls the user-profile API with a client-credentials token and passes `?user=asha` to choose whose profile to update. Explain in two minutes why the token does not authorize that, what the API should check, and what the job should use if it really acts on users' behalf.

## Red-team this design

> An internal platform lets teams self-register OAuth clients through a portal that calls Hydra's admin API; teams pick their own `client_id` "for readability". Services use client credentials with `client_secret_post`, secrets live in each service's `.env` file, and every service requests a new token before each API call. Tokens are JWTs with a 24-hour lifetime and no audience. APIs check the signature and `exp`, then load the account named by `sub`. When a secret leaks, the team rotates it in the portal.

What can go wrong?

> [!success]- Discussion
> - **Self-chosen client IDs plus APIs that load the account named by `sub`:** a team that names its client `ravi` gets admin data. Generate client IDs or enforce a `svc-` prefix, and make APIs distinguish machine tokens.
> - **No audience:** a token for one internal API works at every other API. Require `audience` and check it at every API.
> - **24-hour JWTs:** a leaked token works for a day, and rotation does not stop it. Shorten lifetimes to minutes and revoke on incidents.
> - **New token per call:** heavy load on Hydra and on its token tables; cache until shortly before expiry.
> - **Secrets in `.env` with `client_secret_post`:** secrets end up in repositories, images and request logs. Use a secret manager and `private_key_jwt`, or workload identity with the JWT bearer grant.
> - **Rotation as the only response:** issued tokens stay valid. Revoke them too.

## Common interview and system-design question

*"How should microservices authenticate to each other?"* A strong answer separates calls a service makes for itself (client credentials, with scope and audience) from calls it makes for a user (forward the user's token or exchange it, [[08 - Token Exchange]]). It explains that client-credentials tokens have the client as subject and that APIs must not confuse them with user tokens (RFC 9700 §4.15), that there is no refresh token and tokens should be cached, and that the grant's strength is client authentication, moving from shared secrets to `private_key_jwt`, mutual TLS, or platform workload identity (Kubernetes service account tokens or SPIFFE with the JWT bearer grant). Strong candidates mention short lifetimes, per-API audiences, revocation on credential leaks, and that network position (being "inside the cluster") is not authentication ([[06 - Internal Microservices and Service-to-Service Auth]]).

## What to build next

Do exercise 2 to replace the shared secret with a key pair, then read [[07 - Device Authorization Flow]], which handles the opposite case: a user is present, but the device in front of them cannot run a browser.

**Next:** [[07 - Device Authorization Flow]]
