#iam-ory #protocols #hydra

# Refresh tokens and rotation

> [!abstract] What you will learn
> - Why refresh tokens exist: short-lived access tokens without asking the user to log in every hour, and what that convenience costs.
> - The refresh request and response message by message, with an annotated sequence diagram covering rotation and reuse detection.
> - The rules RFC 6749 and RFC 9700 set: binding to the client, scope that can only shrink, sender-constraining or rotation for public clients, and expiry for inactive tokens.
> - How rotation with reuse detection turns a stolen refresh token into an alarm, and why the legitimate client is logged out too.
> - Lifetimes: absolute versus sliding, per-client lifespans, and why a rotating chain can live forever unless something else ends it.
> - What Ory Hydra v26.2.0 does, captured: strict rotation that revokes the previous access token, scope parameters that are ignored on refresh, client binding, family revocation on reuse and on `/oauth2/revoke`, the grace period for racing clients, and the effect of changing a client's allowed scopes.

## The problem

Access tokens should be short-lived: the shorter they live, the less a stolen one is worth, and for JWT access tokens a short lifetime is the only revocation there is ([[10 - Tokens vs Sessions]]). Hydra's default is one hour. But PrintShop's nightly job, Asha's phone app and the BFF behind her browser tab all need to keep calling the photo API for days or weeks. Sending Asha through the login page every hour is not an option.

A **refresh token** solves this. RFC 6749 §1.5: "Refresh tokens are credentials used to obtain access tokens. Refresh tokens are issued to the client by the authorization server and are used to obtain a new access token when the current access token becomes invalid or expires, or to obtain additional access tokens with identical or narrower scope" ([RFC 6749 §1.5](https://www.rfc-editor.org/rfc/rfc6749#section-1.5)). It goes only to the authorization server, never to an API.

The cost is that a refresh token is a long-lived credential that can mint access tokens without the user. RFC 9700 §4.14.1: "Refresh tokens are an attractive target for attackers because they represent the full scope of access granted to a certain client, and they are not further constrained to a specific resource. If an attacker is able to exfiltrate and successfully replay a refresh token, the attacker will be able to mint access tokens and use them to access resource servers on behalf of the resource owner." This chapter is about keeping that credential under control.

## The refresh flow

```mermaid
sequenceDiagram
    autonumber
    participant C as PrintShop (client)
    participant AS as Hydra token endpoint
    participant RS as Photo API
    Note over C,AS: Earlier: authorization code flow with scope offline_access<br/>token response had access_token AT1 and refresh_token RT1
    C->>RS: GET /photos Bearer AT1
    RS-->>C: 401 invalid_token (AT1 expired)
    C->>AS: POST /oauth2/token grant_type=refresh_token&refresh_token=RT1 (client authentication)
    Note over AS: RT1 exists, active, unexpired<br/>issued to this client<br/>client still allowed the granted scopes
    Note over AS: rotate: mark RT1 used, revoke AT1<br/>issue AT2 and RT2 for the same grant
    AS-->>C: 200 {access_token AT2, refresh_token RT2, scope, expires_in}
    Note over C: replace RT1 with RT2 in storage, atomically
    C->>RS: GET /photos Bearer AT2
    RS-->>C: 200
    Note over C,AS: Later, Mallory replays a stolen RT1
    C->>AS: POST /oauth2/token refresh_token=RT1 (Mallory)
    Note over AS: RT1 already used: reuse detected<br/>revoke RT2 and AT2 (the whole grant)
    AS-->>C: 400 invalid_grant "The refresh token was already used."
    C->>AS: POST /oauth2/token refresh_token=RT2 (real PrintShop)
    AS-->>C: 400 invalid_grant: user must log in again
```

### Getting a refresh token

Whether a client receives a refresh token is the authorization server's decision. RFC 9700 §4.14.2: "Authorization servers MUST determine, based on a risk assessment, whether to issue refresh tokens to a certain client." OpenID Connect standardises the request for one: the `offline_access` scope, which asks for access that continues while the user is not present ([[04 - UserInfo, Claims and Scopes]]). Hydra issues refresh tokens only when the granted scope includes `offline_access` or `offline` (`GetRefreshTokenScopes` in `fositex/config.go`) and the client has the `refresh_token` grant type. Client-credentials clients do not need refresh tokens at all: they can simply ask for a new access token ([[06 - Client Credentials]]).

### The refresh request

RFC 6749 §6 defines it ([RFC 6749 §6](https://www.rfc-editor.org/rfc/rfc6749#section-6)). Illustrative request, with a refresh token prefix from the captured run below:

```http
POST /oauth2/token HTTP/1.1
Host: auth.example.com
Authorization: Basic cHJpbnRzaG9wOnByaW50c2hvcC1kZW1vLXNlY3JldA==
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token&refresh_token=ory_rt_MmD9B5l...
```

| Parameter | Rule |
|---|---|
| `grant_type` | `refresh_token` |
| `refresh_token` | The current refresh token |
| `scope` | Optional. "The requested scope MUST NOT include any scope not originally granted by the resource owner, and if omitted is treated as equal to the scope originally granted by the resource owner." |
| Client authentication | Required for confidential clients. Public clients send `client_id` only |

The server "MUST … require client authentication for confidential clients …, authenticate the client if client authentication is included and ensure that the refresh token was issued to the authenticated client, and validate the refresh token." RFC 6749 §10.4 adds: "The authorization server MUST maintain the binding between a refresh token and the client to whom it was issued."

### The response, and rotation

The response looks like the original token response. RFC 6749 §6 leaves the new refresh token optional: "The authorization server MAY issue a new refresh token, in which case the client MUST discard the old refresh token and replace it with the new refresh token. The authorization server MAY revoke the old refresh token after issuing a new refresh token to the client. If a new refresh token is issued, the refresh token scope MUST be identical to that of the refresh token included by the client in the request."

Issuing a new refresh token every time and invalidating the old one is **refresh token rotation**. Its value is not the new token; it is that the old one becomes a tripwire.

## Rotation and reuse detection

Suppose Mallory copies RT1 from a backup, a log or a compromised device. Without rotation, RT1 stays valid for its whole lifetime (Hydra's default is 30 days) and nobody notices that two parties are using it. With rotation, RT1 can be used once. Whoever uses it second presents an already-used token, and the authorization server learns that the token leaked. RFC 9700 §4.14.2 describes the response: "If a refresh token is compromised and subsequently used by both the attacker and the legitimate client, one of them will present an invalidated refresh token, which will inform the authorization server of the breach. The authorization server cannot determine which party submitted the invalid refresh token, but it will revoke the active refresh token. This stops the attack at the cost of forcing the legitimate client to obtain a fresh authorization grant."

The authorization server cannot tell attacker from victim, so it revokes the whole grant. The user has to log in again; that is the price, and it is a good trade.

For **public clients** this protection is mandatory. RFC 9700 §2.2.2: "Refresh tokens for public clients MUST be sender-constrained or use refresh token rotation as described in Section 4.14." Sender-constraining means binding the refresh token to a key the client holds, with DPoP ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)) or mutual TLS ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]); a stolen token is then useless without the key. For confidential clients, client authentication already binds the token, but rotation still adds detection.

### The race problem

Rotation assumes one refresher at a time. Two browser tabs, two app instances sharing storage, or a retry after a timeout can all present the same refresh token twice within a second, and reuse detection then logs the user out for no attack at all. Fixes, best first:

1. **Serialise refreshes in the client**: one refresh in flight per grant, with other callers waiting for its result (a mutex in a BFF, a single-flight helper).
2. **Store the new token atomically** before using the new access token.
3. **A grace period at the server**: let a just-used refresh token work again for a few seconds. This trades some of the detection for robustness, and the demo measures exactly what it trades.

### Lifetimes

| Lifetime model | Meaning | Effect |
|---|---|---|
| **Absolute** | The grant ends N days after the user logged in, however often it is refreshed | Forces periodic re-login; bounds the damage of a stolen chain |
| **Sliding (idle)** | Each refresh extends the lifetime; the chain dies only after N days of no use | Users stay logged in while active; RFC 9700 §4.14.2: refresh tokens "SHOULD expire if the client has been inactive for some time" |
| **Both** | Idle timeout plus a maximum age | What most identity products should aim for |

RFC 9700 §4.14.2 also allows automatic revocation "in case of a security event, such as: password change or logout at the authorization server."

## Seeing it: refresh tokens in Hydra

The demo runs Hydra v26.2.0 twice: once with defaults (strict rotation) and once with a five-second rotation grace period. Two confidential clients, `printshop` and `backupbox`, are registered with the `refresh_token` grant and the scopes `offline_access photos.read photos.write`. `login` runs a full authorization code flow with PKCE through the shared login-consent app; `refresh` posts a refresh request; `st` introspects a token and prints `active` or `inactive`.

`run.sh` (in `demos/03-protocols/02-05-refresh-rotation/`, with `hydra.yml` and `grace.yml`):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
[ -x "$HYDRA" ] || { echo "Hydra not found at $HYDRA: run ../../build-ory.sh or set ORY_BIN"; exit 1; }
PUB=http://127.0.0.1:20241 ADM=http://127.0.0.1:20242 LC=http://127.0.0.1:20243
CB=http://127.0.0.1:20244/callback JAR=$PWD/browser.jar
source ../02-00-login-consent/flow.sh
(cd ../02-00-login-consent && go build -o "$OLDPWD/bin/loginconsent" .) || exit 1
rm -f hydra.log loginconsent.log
start() {
  $HYDRA serve all --dev --sqa-opt-out "$@" >> hydra.log 2>&1 & HPID=$!
  for _ in $(seq 50); do curl -sf $PUB/health/ready > /dev/null && break; sleep 0.2; done
  ./bin/loginconsent -listen 127.0.0.1:20243 -admin $ADM >> loginconsent.log 2>&1 & LPID=$!
  sleep 0.5
  for c in printshop backupbox; do
    curl -s -X POST $ADM/admin/clients -H 'Content-Type: application/json' -d '{"client_id":"'$c'","client_secret":"'$c'-demo-secret","grant_types":["authorization_code","refresh_token"],"response_types":["code"],"scope":"offline_access photos.read photos.write","redirect_uris":["'$CB'"]}' > /dev/null
  done
}
stop() { kill $LPID $HPID; wait $LPID $HPID 2>/dev/null; rm -f "$JAR" "$JAR.body"; }
login() { # scope -> token response for printshop
  local st; st=$(python3 -c 'import secrets;print(secrets.token_urlsafe(12))'); read -r v c < <(pkce_pair); rm -f "$JAR"
  local f; f=$(browse "$PUB/oauth2/auth?response_type=code&client_id=printshop&redirect_uri=$(printf %s "$CB" | jq -sRr @uri)&scope=$(printf %s "$1" | jq -sRr @uri)&state=$st&code_challenge=$c&code_challenge_method=S256")
  curl -s -u printshop:printshop-demo-secret -d grant_type=authorization_code --data-urlencode "code=$(param "$f" code)" \
    --data-urlencode "redirect_uri=$CB" --data-urlencode "code_verifier=$v" $PUB/oauth2/token
}
refresh() { # refresh_token [client] [extra args]
  local rt=$1 c=${2:-printshop}; shift 2 2>/dev/null || shift $#
  curl -s -u "$c:$c-demo-secret" -d grant_type=refresh_token --data-urlencode "refresh_token=$rt" "$@" $PUB/oauth2/token
}
summary() { json '"OK  access=" + d["access_token"][:14] + "...  refresh=" + d["refresh_token"][:14] + "...  scope=" + repr(d["scope"]) if "access_token" in d else d["error"] + ": " + d["error_description"].split(". ",1)[-1]'; }
st() { curl -s -d token=$1 $ADM/admin/oauth2/introspect | json '("active" if d["active"] else "inactive")'; }
get() { echo "$1" | json "d.get('$2','(none)')"; }

echo "Hydra $($HYDRA version | sed -n 's/^Version: *//p')"
echo "######## Run 1: default configuration (strict rotation)"
start -c hydra.yml

echo "== 1. Asha authorizes PrintShop for photos.read photos.write, without offline_access"
R=$(login "photos.read photos.write"); echo "token response keys: $(echo "$R" | json '" ".join(sorted(d))')"

echo "== 2. Same, with offline_access"
R=$(login "offline_access photos.read photos.write"); AT1=$(get "$R" access_token); RT1=$(get "$R" refresh_token)
echo "token response keys: $(echo "$R" | json '" ".join(sorted(d))')"
echo "access token lifetime:  $(curl -s -d token=$AT1 $ADM/admin/oauth2/introspect | json 'd["exp"]-d["iat"]') s"
echo "refresh token lifetime: $(curl -s -d token=$RT1 $ADM/admin/oauth2/introspect | json 'd["exp"]-d["iat"]') s   (token_use=$(curl -s -d token=$RT1 $ADM/admin/oauth2/introspect | json 'd["token_use"]'))"

echo "== 3. The access token expires; PrintShop refreshes with RT1"
R=$(refresh $RT1); echo "$R" | summary; AT2=$(get "$R" access_token); RT2=$(get "$R" refresh_token)
echo "afterwards: AT1 $(st $AT1), RT1 $(st $RT1), AT2 $(st $AT2), RT2 $(st $RT2)"

echo "== 4. Refresh asking for less (scope=photos.read) and for more (scope=photos.read contacts.read)"
R=$(refresh $RT2 printshop -d scope=photos.read); echo "$R" | summary; RT3=$(get "$R" refresh_token)
R=$(refresh $RT3 printshop --data-urlencode "scope=photos.read contacts.read"); echo "$R" | summary; RT4=$(get "$R" refresh_token)

echo "== 5. BackupBox (another client) presents PrintShop's refresh token with its own credentials"
refresh $RT4 backupbox | summary
echo "RT4 afterwards: $(st $RT4)"

echo "== 6. Mallory stole RT1 earlier and replays it now"
refresh $RT1 | summary
echo "afterwards: RT4 $(st $RT4), newest access token $(st $(echo "$R" | json 'd["access_token"]'))"
echo "PrintShop's next refresh with RT4: $(refresh $RT4 | summary)"

echo "== 7. Logout: PrintShop revokes its refresh token (POST /oauth2/revoke)"
R=$(login "offline_access photos.read"); AT=$(get "$R" access_token); RT=$(get "$R" refresh_token)
curl -s -o /dev/null -w 'revoke: HTTP %{http_code}\n' -u printshop:printshop-demo-secret --data-urlencode "token=$RT" -d token_type_hint=refresh_token $PUB/oauth2/revoke
echo "afterwards: refresh token $(st $RT), access token from the same grant $(st $AT)"

echo "== 8. An administrator removes photos.write from PrintShop's allowed scopes"
R=$(login "offline_access photos.read photos.write"); RT=$(get "$R" refresh_token)
curl -s -o /dev/null -X PATCH $ADM/admin/clients/printshop -H 'Content-Type: application/json' -d '[{"op":"replace","path":"/scope","value":"offline_access photos.read"}]'
refresh $RT | summary
curl -s -o /dev/null -X PATCH $ADM/admin/clients/printshop -H 'Content-Type: application/json' -d '[{"op":"replace","path":"/scope","value":"offline_access photos.read photos.write"}]'

echo "== 9. Per-client lifespans: refresh tokens from the code grant live 3 s, from the refresh grant 6 s"
curl -s -o /dev/null -X PUT $ADM/admin/clients/printshop/lifespans -H 'Content-Type: application/json' \
  -d '{"authorization_code_grant_refresh_token_lifespan":"3s","refresh_token_grant_refresh_token_lifespan":"6s"}'
R=$(login "offline_access photos.read"); RT=$(get "$R" refresh_token)
sleep 4; echo "after 4 s: $(refresh $RT | summary)"
R=$(login "offline_access photos.read"); RT=$(get "$R" refresh_token)
for i in 1 2 3; do sleep 2; R=$(refresh $RT); RT=$(get "$R" refresh_token); echo "refresh every 2 s, round $i: $(echo "$R" | summary)"; done
echo "chain age now about 6 s, longer than the 3 s first lifetime: each rotation restarts the clock"
stop

echo; echo "######## Run 2: oauth2.grant.refresh_token.rotation_grace_period: 5s"
start -c hydra.yml -c grace.yml
R=$(login "offline_access photos.read"); RT1=$(get "$R" refresh_token)
echo "== 10. Two browser tabs refresh with the same RT1 at the same moment"
A=$(refresh $RT1); B=$(refresh $RT1)
echo "tab A: $(echo "$A" | summary)"; echo "tab B: $(echo "$B" | summary)"
echo "tab A's access token $(st $(get "$A" access_token)), tab B's access token $(st $(get "$B" access_token))"
echo "== 11. Six seconds later, RT1 is replayed again"
sleep 6; refresh $RT1 | summary
echo "afterwards: tab A's refresh token $(st $(get "$A" refresh_token)), tab B's refresh token $(st $(get "$B" refresh_token))"
stop
```

`grace.yml`, layered on for run 2:

```yaml
oauth2:
  grant:
    refresh_token:
      rotation_grace_period: 5s
```

Output (Ory Hydra v26.2.0 with an in-memory SQLite database, Go 1.27.4, curl 8.14.1, captured 2026-11-29; a second run produced identical output apart from the random token values):

```text
Hydra v26.2.0
######## Run 1: default configuration (strict rotation)
== 1. Asha authorizes PrintShop for photos.read photos.write, without offline_access
token response keys: access_token expires_in scope token_type
== 2. Same, with offline_access
token response keys: access_token expires_in refresh_token scope token_type
access token lifetime:  3600 s
refresh token lifetime: 2592000 s   (token_use=refresh_token)
== 3. The access token expires; PrintShop refreshes with RT1
OK  access=ory_at_cAEwaBK...  refresh=ory_rt_MmD9B5l...  scope='offline_access photos.read photos.write'
afterwards: AT1 inactive, RT1 inactive, AT2 active, RT2 active
== 4. Refresh asking for less (scope=photos.read) and for more (scope=photos.read contacts.read)
OK  access=ory_at_XwyyuAE...  refresh=ory_rt_X6Q9gOO...  scope='offline_access photos.read photos.write'
OK  access=ory_at_3O3zgkw...  refresh=ory_rt_QNRLt4F...  scope='offline_access photos.read photos.write'
== 5. BackupBox (another client) presents PrintShop's refresh token with its own credentials
invalid_grant: The OAuth 2.0 Client ID from this request does not match the ID during the initial token issuance.
RT4 afterwards: active
== 6. Mallory stole RT1 earlier and replays it now
invalid_grant: The refresh token was already used.
afterwards: RT4 inactive, newest access token inactive
PrintShop's next refresh with RT4: invalid_grant: The refresh token is malformed or not valid.
== 7. Logout: PrintShop revokes its refresh token (POST /oauth2/revoke)
revoke: HTTP 200
afterwards: refresh token inactive, access token from the same grant inactive
== 8. An administrator removes photos.write from PrintShop's allowed scopes
invalid_scope: The OAuth 2.0 Client is not allowed to request scope 'photos.write'.
== 9. Per-client lifespans: refresh tokens from the code grant live 3 s, from the refresh grant 6 s
after 4 s: invalid_grant: The refresh token expired.
refresh every 2 s, round 1: OK  access=ory_at_gLe6jtw...  refresh=ory_rt_Z3qDgv1...  scope='offline_access photos.read'
refresh every 2 s, round 2: OK  access=ory_at_ViizULw...  refresh=ory_rt_m0cgcJ2...  scope='offline_access photos.read'
refresh every 2 s, round 3: OK  access=ory_at_To29Myr...  refresh=ory_rt_60KtyXW...  scope='offline_access photos.read'
chain age now about 6 s, longer than the 3 s first lifetime: each rotation restarts the clock

######## Run 2: oauth2.grant.refresh_token.rotation_grace_period: 5s
== 10. Two browser tabs refresh with the same RT1 at the same moment
tab A: OK  access=ory_at__uZ3l_M...  refresh=ory_rt_KotiAzI...  scope='offline_access photos.read'
tab B: OK  access=ory_at_qCNhaY-...  refresh=ory_rt__-W799V...  scope='offline_access photos.read'
tab A's access token active, tab B's access token active
== 11. Six seconds later, RT1 is replayed again
invalid_grant: The refresh token was already used.
afterwards: tab A's refresh token inactive, tab B's refresh token inactive
```

### Reading the output

**Steps 1 and 2, asking for a refresh token.** Without `offline_access` the token response has no `refresh_token` key; with it, one appears. The access token lives 3600 seconds and the refresh token 2,592,000 seconds (30 days), Hydra's defaults `ttl.access_token: 1h` and `ttl.refresh_token: 720h`. Introspection labels it `token_use=refresh_token`.

**Step 3, strict rotation.** One refresh returned a new access token *and* a new refresh token. Immediately afterwards, the old refresh token RT1 was inactive (rotation), and so was the **old access token AT1**, even though its hour had not passed. Hydra's strict rotation deletes every access token of the grant when it rotates (`strictRefreshRotation` in `persistence/sql/persister_oauth2.go`: "In strict rotation we only have one token chain for every request. Therefore, we remove all access tokens associated with the request ID."). A client that refreshes early and keeps using the previous access token will see `401`s; always switch to the new access token.

**Step 4, the `scope` parameter is ignored.** Asking for *less* (`scope=photos.read`) and asking for *more* (`scope=photos.read contacts.read`) both returned the full original scope. Hydra's refresh handler copies the original grant's requested and granted scopes and never reads the request's `scope` (`HandleTokenEndpointRequest` in `fosite/handler/oauth2/flow_refresh.go`: `request.SetRequestedScopes(originalRequest.GetRequestedScopes())`). This stays within RFC 6749, because §3.3 lets a server "fully or partially ignore the scope requested by the client" and the response states the actual scope, and it never widens a grant. But down-scoping on refresh, which RFC 6749 §1.5 and §6 anticipate, is not available with Hydra; to get a narrower token, run a new authorization request or use token exchange ([[08 - Token Exchange]]).

**Step 5, client binding.** BackupBox, authenticating with its own valid credentials, presented PrintShop's refresh token and got `invalid_grant` "The OAuth 2.0 Client ID from this request does not match the ID during the initial token issuance". RT4 stayed active: a failed cross-client attempt does not burn the token. This is RFC 6749 §6's "ensure that the refresh token was issued to the authenticated client".

**Step 6, reuse detection.** Mallory replayed RT1, used back in step 3. Hydra answered "The refresh token was already used." and then revoked the whole chain: RT4 and the newest access token became inactive, and PrintShop's next refresh failed with "malformed or not valid". This is `handleRefreshTokenReuse` in `fosite/handler/oauth2/flow_refresh.go`, which revokes the grant's refresh and access tokens and quotes RFC 6819's reasoning that "the authorization server cannot determine whether the attacker or the legitimate client is trying to access". Note that RT1 was three rotations old: reuse detection works for any earlier token in the chain while Hydra still has its row. Used refresh tokens are kept for at least 30 minutes after use for this purpose (`newUsedExpiry` in `persistence/sql/persister_oauth2.go`); how long they survive after that depends on when you run Hydra's cleanup (`hydra janitor`), which this demo did not test.

**Step 7, revocation.** `POST /oauth2/revoke` with the refresh token returned `200`, and both the refresh token and the access token from the same grant became inactive, the RFC 7009 behaviour ("other tokens based on the same authorization grant"). That is what a client's logout should call. [[09 - Introspection and Revocation]] covers the endpoint in full.

**Step 8, the client's registration is re-checked on every refresh.** After an administrator removed `photos.write` from PrintShop's allowed scopes, refreshing a grant that included `photos.write` failed with `invalid_scope` (the loop over `originalRequest.GetGrantedScopes()` in `flow_refresh.go` checks each one against the client's current scopes). Hydra does not quietly drop the removed scope; the whole refresh fails and the user must re-authorize. Plan scope removals as a re-consent event.

**Step 9, lifetimes per client and the sliding chain.** Hydra lets you set lifespans per client and per grant type (`PUT /admin/clients/{id}/lifespans`). Refresh tokens from the authorization code grant were set to 3 seconds and those from the refresh grant to 6 seconds. A refresh token used after 4 seconds was rejected with "The refresh token expired." A second chain refreshed every 2 seconds and was still alive after 6 seconds, longer than its first token's lifetime: each rotation issues a token with a fresh lifetime (`flow_refresh.go` sets the new refresh token's expiry to now plus the lifespan). **Hydra's refresh token lifetime is sliding, not absolute**; an active client can keep a chain alive indefinitely, as [[14 - Access, ID and Refresh Tokens]] also observed with the default 720 hours. Bound total session length some other way: revoke on logout, re-authenticate with `prompt=login` or `max_age` for sensitive actions ([[05 - Session Lifetimes, Reauthentication and Step-Up]]), or have your login app revoke grants older than your policy allows.

**Step 10, the grace period.** With `rotation_grace_period: 5s`, two tabs refreshing with the same RT1 both succeeded and each got its own new access and refresh token; both access tokens stayed active. Hydra's graceful rotation marks the used token, records when it was first used, and lets it be used again until the grace period ends, revoking only the access token tied to the specific refresh token used (`gracefulRefreshRotation` and `GetRefreshTokenSession` in `persistence/sql/persister_oauth2.go`). Two parallel token chains now exist for one grant.

**Step 11, after the grace period.** Six seconds later, replaying RT1 was detected as reuse and **both** tabs' refresh tokens were revoked. Detection still works, but only after the window. Inside the window, Mallory replaying a stolen token would have received her own valid chain without triggering anything, which is why the configuration schema caps the period at five minutes unless a reuse count is also set (`oauth2.grant.refresh_token.rotation_grace_period` in `.schema/config.schema.json`).

> [!danger] Production-critical
> Keep Hydra's default strict rotation (`rotation_grace_period: 0s`) unless a specific client cannot avoid concurrent refreshes, and fix that client first. Every second of grace period is a window in which a stolen refresh token yields a fresh, undetected token chain.

## How it looks in Ory

| Hydra v26.2.0 | Behaviour |
|---|---|
| Issuing refresh tokens | Only when the granted scope contains `offline_access` or `offline`, and the client has grant type `refresh_token` |
| Format | Opaque, prefix `ory_rt_` |
| `ttl.refresh_token` | Default `720h`; `-1` for never (the schema warns against it); restarts at each rotation |
| Per-client lifespans | `authorization_code_grant_refresh_token_lifespan`, `refresh_token_grant_refresh_token_lifespan`, and the matching access and ID token fields, via `PUT /admin/clients/{id}/lifespans` |
| Rotation | Always; strict by default (old refresh token and all of the grant's access tokens invalidated) |
| `oauth2.grant.refresh_token.rotation_grace_period` | Default `0s`; maximum `5m` unless `rotation_grace_reuse_count` is set |
| `oauth2.grant.refresh_token.rotation_grace_reuse_count` | Default `0` (unlimited reuse within the period) |
| `scope` on refresh | Ignored; the original granted scope is reissued |
| Client binding | Enforced; mismatch gives `invalid_grant` without revoking anything |
| Reuse | Revokes the grant's refresh and access tokens |
| Allowed scopes reduced on the client | Refresh fails with `invalid_scope` |
| Revocation | `POST /oauth2/revoke` (client-authenticated); revoking consent ([[04 - Scopes, Consent and Grants]]) also deletes refresh tokens |
| Sender-constrained refresh tokens | Not available in v26.2.0 (no DPoP, no mutual TLS); rotation is the RFC 9700 §2.2.2 option Hydra offers |

Concurrent refreshes that collide at the database level get `invalid_request` "Failed to refresh token because of multiple concurrent requests using the same token. Please retry the request." (`handleRefreshTokenEndpointStorageError` in `flow_refresh.go`); retry with the *new* token if you received one, not the old.

> [!question] Verify against current documentation
> Rotation behaviour, the grace period limits, scope handling on refresh and lifetime semantics were read from the v26.2.0 source and captured live. Re-run this demo against the Hydra version you deploy before relying on them.

## In the homelab

The capstone keeps refresh tokens out of browsers entirely: browser access uses Kratos sessions ([[10 - Tokens vs Sessions]]). Grafana's OIDC login needs no `offline_access`, so it gets no refresh token. If a homelab CLI needs long-lived access, it is a public client, so rotation (Hydra's default) is mandatory, and its token belongs in the OS keychain ([[07 - OAuth for Native Apps and CLIs]]). Because Hydra's refresh lifetime is sliding, an absolute maximum session length for such a CLI has to be enforced elsewhere; how long is a decision for the capstone.

## Failure modes

| Symptom | Likely cause |
|---|---|
| No `refresh_token` in the token response | `offline_access` not requested or not granted, or the client lacks the `refresh_token` grant type |
| Users logged out at random, `invalid_grant` "already used" | Two tabs or instances refreshing with the same token (race), or a real theft; serialise refreshes |
| `401` from the API right after a successful refresh | The client kept using the old access token; Hydra's strict rotation revoked it |
| Refresh fails with `invalid_scope` after a deployment | A scope was removed from the client's registration; grants containing it can no longer refresh |
| `invalid_grant` "does not match the ID during the initial token issuance" | Refresh token used by a different client (shared storage, misconfigured client ID) |
| Refreshed token has more scope than the client asked for | Hydra ignores `scope` on refresh |
| Users never have to log in again, for months | Sliding refresh lifetime; no absolute limit configured elsewhere |
| A stolen refresh token keeps working | Grace period too long, or the attacker always refreshes first and the real client is offline (detection needs both parties to use the chain) |
| `invalid_request` "multiple concurrent requests using the same token" | Database-level conflict between parallel refreshes |

## Debugging

- **Introspect the refresh token** (`token_use`, `active`, `exp`, `client_id`, `scope`) before guessing.
- **Read Hydra's log**: on reuse, the debug message says "Refresh token re-use was detected. All related tokens have been revoked."
- **Log every refresh in the client** with a hash prefix of the refresh token used and received (never the token itself). A reuse event then shows which instance used which token.
- **Look for concurrency**: two refreshes with the same token prefix within a second means a client-side race, not an attack.
- **Check per-client lifespans** with `GET /admin/clients/{id}` when one client's tokens expire earlier than the global settings suggest.

## When to use refresh tokens

| Client | Refresh tokens? |
|---|---|
| Confidential web app or BFF acting for a user while she is away | Yes, stored server-side, encrypted at rest, rotated |
| Mobile app | Yes, in the Keychain or Keystore, rotated (or sender-constrained where supported) |
| CLI | Yes, in the OS credential store, rotated |
| SPA without a backend | Avoid; if unavoidable, rotation plus short lifetimes, and read [[14 - Threat Model - Token Storage in Browsers and Mobile]] |
| Tool that only needs to sign the user in (OIDC login) | No: request no `offline_access` |
| Machine-to-machine (client credentials) | No: request a new access token instead |

## Key takeaways

- Refresh tokens let access tokens stay short-lived without repeated logins. They go only to the authorization server and are bound to one client.
- Rotation issues a new refresh token on every use; reuse of an old one reveals a leak, and the server revokes the whole grant because it cannot tell who is the attacker. Public clients must have rotation or sender-constraining (RFC 9700 §2.2.2).
- Concurrent refreshes cause false reuse alarms; fix them in the client. A server grace period trades detection for robustness, and the demo showed an undetected parallel chain inside the window.
- Hydra v26.2.0 always rotates, revokes the previous access token on refresh, ignores the `scope` parameter, enforces client binding, revokes the family on reuse and on `/oauth2/revoke`, and fails refreshes whose scopes the client is no longer allowed.
- Hydra's refresh token lifetime restarts at each rotation, so an absolute session limit needs another mechanism.

## Common misconceptions

- **"A refresh token is just a long-lived access token."** It never goes to APIs, it is bound to the client, and the server can rotate, track and revoke it.
- **"Rotation makes stolen refresh tokens harmless."** It makes them *detectable* once both parties use the chain. If the real client is offline, the attacker can keep refreshing undetected.
- **"Refreshing keeps my old access token valid until it expires."** Not with Hydra: strict rotation revokes it.
- **"I can down-scope on refresh."** RFC 6749 allows it; Hydra ignores the parameter.
- **"A 30-day refresh lifetime means users log in every 30 days."** With sliding lifetimes, active users may never log in again.

## Self-check questions

1. Why does the authorization server revoke the legitimate client's tokens when it detects reuse?
2. What made the old access token AT1 inactive in step 3, before its hour was up?
3. In step 5, why did RT4 still work after BackupBox's failed attempt?
4. What does RFC 9700 require for public clients' refresh tokens, and which of the options does Hydra v26.2.0 provide?
5. What exactly did the five-second grace period allow in step 10 that strict rotation would not?
6. Why can a Hydra refresh token chain outlive `ttl.refresh_token`?

> [!success]- Answers
> 1. Because a used token arriving again means two parties hold the chain, and the server cannot tell which one is the attacker. Revoking the active token stops the attacker at the cost of making the real user log in again (RFC 9700 §4.14.2).
> 2. Hydra's strict rotation deletes all access tokens of the grant when it rotates the refresh token.
> 3. Hydra checks client binding and returns `invalid_grant` before rotating; a mismatched client does not consume or revoke the token.
> 4. Sender-constrained refresh tokens (DPoP or mutual TLS) or refresh token rotation. Hydra v26.2.0 provides rotation only.
> 5. Two refreshes with the same refresh token both succeeded, creating two independent valid token chains without triggering reuse detection.
> 6. Each rotation issues a new refresh token whose lifetime starts at that moment, so the lifetime is sliding; a client that refreshes before each token expires keeps the chain alive indefinitely.

## Exercises

1. Run `demos/03-protocols/02-05-refresh-rotation/run.sh`. Then set `rotation_grace_reuse_count: 1` alongside the grace period and repeat step 10 with three tabs. What happens to the third?
2. Write a Go `TokenSource` wrapper for a BFF that guarantees one refresh in flight per session (use `golang.org/x/sync/singleflight` or a mutex) and logs the first 8 characters of the SHA-256 of each refresh token used.
3. Implement an absolute session limit for a Hydra-backed BFF: store the original `auth_time` (from the ID token) in the session and refuse to refresh after 7 days. Where else could this limit be enforced?
4. Repeat step 6 but let PrintShop refresh *before* Mallory replays. Who gets the error, and does the grant still end up revoked?

## What changed in your mental model?

Before: a refresh token is a long-lived token you swap for short ones. After: it is the most dangerous credential in OAuth, because it is the one that keeps working while the user is away, and everything around it (client binding, rotation, reuse detection, revocation, lifetimes) exists to keep it on a short leash. Rotation turns theft into a detectable event, not an impossible one, and the client's own concurrency can trigger that alarm as easily as Mallory can.

## Can you explain this to a teammate?

Users of your mobile app complain they are "randomly logged out". Hydra's log shows refresh token reuse. Explain in two minutes what reuse detection is, why it logged them out, how to tell a race from an attack, and why a long grace period is the wrong fix.

## Red-team this design

> A mobile app (public client) gets refresh tokens from Hydra with a 90-day `ttl.refresh_token`. To stop users being logged out, the team set `rotation_grace_period: 5m` and `rotation_grace_reuse_count: 0`. The app stores tokens in plain shared preferences and retries every failed refresh three times with the same token. Logout only deletes the tokens from the device. When the app needs a narrower token for a third-party SDK, it refreshes with a smaller `scope`.

What can go wrong?

> [!success]- Discussion
> - **Five-minute grace with unlimited reuse:** anyone who steals a refresh token can mint unlimited parallel token chains during the window without detection. Fix the client's concurrency and set the grace period back to `0s`.
> - **Plain shared preferences:** refresh tokens are readable from backups and on rooted devices. Use the Keystore or Keychain.
> - **Retrying with the same token:** after a refresh that succeeded on the server but timed out on the device, a retry is a reuse event; with strict rotation it logs the user out, with grace it creates parallel chains. Retry only with whatever token the last successful response provided.
> - **Logout without revocation:** a copy of the refresh token taken earlier keeps working. Call `POST /oauth2/revoke`.
> - **Sliding 90-day lifetime:** an active stolen chain never expires. Add an absolute limit.
> - **Down-scoping by refresh:** Hydra ignores `scope` on refresh, so the SDK receives a full-scope token. Use token exchange or a separate authorization request.

## Common interview and system-design question

*"How do refresh tokens work, and how do you stop a stolen one from being used?"* A strong answer explains why access tokens are short-lived and refresh tokens long-lived, that refresh tokens go only to the authorization server and are bound to the client, and walks the refresh request. It describes rotation with reuse detection, why the whole family is revoked, and RFC 9700's rule for public clients (rotation or sender-constraining with DPoP or mTLS). It covers storage (server-side or OS keychain), revocation on logout, idle and absolute lifetimes, and the race condition with its client-side fix. Strong candidates mention that rotation only detects theft when both parties use the chain, and that grace periods weaken detection.

## What to build next

Do exercise 2: a single-flight refresher removes the most common cause of false reuse alarms. Then read [[06 - Client Credentials]], where there is no user, no consent and no refresh token at all.

**Next:** [[06 - Client Credentials]]
