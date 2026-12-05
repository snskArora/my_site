#iam-ory #ory-stack #hydra

# Hydra tokens: opaque, JWT, introspection and revocation

> [!abstract] What you will learn
> - The exact structure of a Hydra opaque token, how Hydra checks it with an HMAC (keyed hash) and the system secret, and what the database stores instead of the token.
> - How to choose opaque or JWT access tokens globally and per client, and the configuration that shapes JWT claims (`scope_claim`, `allowed_top_level_claims`, `mirror_top_level_claims`).
> - What Hydra's introspection endpoint returns for each token type, the `scope` filter, and why it must stay on a private network.
> - Which tokens die together on revocation, which admin calls revoke what, and the cases where Hydra answers 200 and revokes nothing.
> - How the token hook adds claims to every token, what Hydra sends it, and how it can refuse issuance.
> - A captured run that verifies all of the above against Hydra v26.2.0's database and secret.

## The problem

[[14 - Access, ID and Refresh Tokens]] showed what Hydra issues in a login and how rotation and reuse detection behave; [[11 - JWT Anatomy]] to [[13 - JWT Validation and Attacks]] covered JWTs and JWKS; [[09 - Introspection and Revocation]] covered the two RFC endpoints with Hydra as the example. What an operator still needs is the inside view. If the database leaks, can tokens be read from it? If you switch one client to JWT, what changes for its APIs? Which admin call do you use in an incident, and what does it leave alive? How do you add a `tenant` claim to every token without touching the consent app?

## Opaque tokens, inside

Hydra's default access token strategy is `opaque` (`strategies.access_token`, default `opaque`, `.schema/config.schema.json`). An opaque token looks like `ory_at_<random>.<signature>`:

```mermaid
flowchart LR
    R["32 random bytes"] --> B1["base64url: 43 chars"]
    S["secrets.system first entry"] --> K["SHA-256: 32-byte HMAC key"]
    R --> M["HMAC-SHA512/256 over the random bytes"]
    K --> M
    M --> B2["base64url: 43 chars"]
    B1 --> T["ory_at_ + random + . + signature"]
    B2 --> T
    B2 --> H["SHA-384 hex: database primary key"]
```

| Part | Source |
|---|---|
| Prefix | `ory_at_` access, `ory_rt_` refresh, `ory_ac_` authorization code, `ory_dc_` device code; the prefix lets secret scanners recognise leaked tokens ([[15 - API Keys and Service Credentials]]) |
| Random part | 32 bytes from the system random generator, base64url without padding |
| Signature part | HMAC-SHA512/256 of the random part, keyed with SHA-256 of the system secret (`generateHMAC` in `fosite/token/hmac/hmacsha.go`) |
| Database key | `hex(SHA-384(signature part))` (`x/sighash.go`) in `hydra_oauth2_access`, `hydra_oauth2_refresh` and so on |
| Session data | The request (subject, scopes, claims) as JSON, encrypted with AES-GCM under the system secret (`oauth2.session.encrypt_at_rest`, default true) |

On introspection Hydra hashes the signature part, loads the row with that key, and then recomputes the HMAC over the random part and compares (`introspectAccessToken` in `fosite/handler/oauth2/introspector.go`). Both must succeed. Consequences:

- **A database dump contains no usable tokens.** It has hashes of signatures and encrypted sessions; producing a token needs the random part, which is never stored.
- **The system secret is the master key.** With it and a random part you can compute a valid signature, but the database still has to contain the row; without the row, a forged token is inactive.
- **Rotating `secrets.system`** puts a new secret first and keeps old ones after it; Hydra signs with the first and still verifies with the others ([[10 - Hydra Configuration, Database and Deployment]]).

## JWT access tokens

`strategies.access_token: jwt` switches every client to RFC 9068-style JWT access tokens signed with the `hydra.jwt.access-token` key set; a client's `access_token_strategy` (`opaque` or `jwt`) overrides the global value for that client. JWT access tokens are stored too: their database key is the SHA-384 of the JWS signature, which is why introspection and revocation still work for them. A resource server that validates the JWT locally never asks, though, so revocation does not reach it ([[09 - Introspection and Revocation]]).

Configuration that shapes a JWT access token:

| Key | Default | Effect |
|---|---|---|
| `strategies.jwt.scope_claim` | `list` | Scope as `scp` array (`list`), `scope` string (`string`), or both |
| `oauth2.allowed_top_level_claims` | empty | Custom claims (from consent or hook) also placed at the top level; reserved claims cannot be overridden |
| `oauth2.mirror_top_level_claims` | `true` | Keep a copy of custom claims under `ext` |
| `oauth2.exclude_not_before_claim` | `false` | Drop `nbf` |
| `ttl.access_token` | `1h` | Lifetime, overridable per client and grant |

The schema's own description of the `jwt` value reads "jwt is a bad idea", linking to Ory's documentation. The real trade-off (local validation versus revocation and token size) is in [[10 - Tokens vs Sessions]] and [[14 - Access, ID and Refresh Tokens]].

## Introspection and revocation in Hydra

| Endpoint | Port | Authentication | Notes |
|---|---|---|---|
| `POST /admin/oauth2/introspect` | admin | none | Optional `scope` parameter: token reported inactive if it lacks any listed scope |
| `POST /oauth2/revoke` | public | client authentication | Access or refresh token; the whole request family dies |
| `DELETE /admin/oauth2/tokens?client_id=…` | admin | none | Deletes the client's access tokens only (`DeleteAccessTokens`, `oauth2/handler.go`) |
| `DELETE /admin/oauth2/auth/sessions/consent?subject=…[&client=…]` | admin | none | Revokes consent and every token issued under it ([[05 - Client Credentials, Refresh Tokens and Other Grants]]) |
| `DELETE /admin/clients/{id}` | admin | none | Removes the client; token rows reference the client with `ON DELETE CASCADE` in the migrations (read in the source, not run) |

RFC 7662 §2.1 says the introspection endpoint "MUST also require some form of authorization" "To prevent token scanning attacks". Hydra's admin API has no authentication at all; the network is the protection. RFC 7009 §2.2 says the server responds 200 "if the token has been revoked successfully or if the client submitted an invalid token", which explains the 200 for garbage, but Hydra also answers 200 when a different, authenticated client tries to revoke someone else's token, where RFC 7009 §2.1 says the server "verifies whether the token was issued to the client making the revocation request" and "If this validation fails, the request is refused and the client is informed of the error". The silent case was established in [[09 - Introspection and Revocation]]; it is repeated below because it matters for logout code.

## The token hook

`oauth2.token_hook` (a URL, or an object with `url` and `auth` of type `api_key` sent in a header or cookie) makes Hydra call your service before issuing tokens for every grant (`oauth2/token_hook.go`). The request body contains `session` (with `extra`, the claims from the consent accept) and `request` (`client_id`, `grant_types`, `granted_scopes`, `granted_audience`, `payload` with selected token-request parameters). The response decides:

| Hook response | Effect |
|---|---|
| `200` with `{"session":{"access_token":{…},"id_token":{…}}}` | Claims set for the access token's `ext` and the ID token |
| `204` | Issue unchanged |
| `403` | `access_denied` to the client: "The token hook target responded with an error." |
| Anything else, timeout, bad JSON | `server_error` |

The call goes through a retrying HTTP client, the response is capped at 5 MiB, and a slow hook delays every token response. `oauth2.refresh_token_hook` is a separate, older hook called only on refresh.

## Seeing it: tokens, database rows, revocation and the hook

The demo runs Hydra with SQLite on `21251`/`21252` so the database can be inspected, then restarts it with `hook.yml` layered on for section 5.

`hydra.yml` and `hook.yml`:

```yaml
dsn: sqlite://./hydra.sqlite?_fk=true
serve:
  public:
    host: 127.0.0.1
    port: 21251
    tls:
      enabled: true
      cert: {path: tls.crt}
      key: {path: tls.key}
  admin:
    host: 127.0.0.1
    port: 21252
urls:
  self:
    issuer: https://auth.example.com:21251/
  login: https://auth.example.com/login
  consent: https://auth.example.com/consent
secrets:
  system:
    - this-is-a-demo-secret-of-32-chars
```

```yaml
oauth2:
  token_hook: http://127.0.0.1:21253/token-hook
```

`anatomy.py` takes an opaque token apart and checks it against the secret and the database:

```python
"""Take apart a Hydra opaque token and check it against secrets.system and the database row."""
import base64, hashlib, hmac, sqlite3, sys

token, secret, table = sys.argv[1], sys.argv[2].encode(), sys.argv[3]
b64d = lambda s: base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
prefix, rest = token[:7], token[7:]
key_part, sig_part = rest.split(".")
print(f"  prefix {prefix!r}, random part {len(key_part)} chars ({len(b64d(key_part))} bytes), signature part {len(sig_part)} chars ({len(b64d(sig_part))} bytes)")
mac = hmac.new(hashlib.sha256(secret).digest(), b64d(key_part), lambda: hashlib.new("sha512_256")).digest()
print(f"  HMAC-SHA512/256(key=SHA-256(secrets.system[0]), random part) == signature part: {hmac.compare_digest(mac, b64d(sig_part))}")
db = sqlite3.connect("hydra.sqlite")
want = hashlib.sha384(sig_part.encode()).hexdigest()
row = db.execute(f"select signature, client_id, active, substr(session_data,1,24) from {table} where signature = ?", (want,)).fetchone()
print(f"  {table}.signature == hex(SHA-384(signature part)): {row is not None}")
if row:
    print(f"  row: client_id=<client> active={bool(row[2])} session_data starts {row[3]!r} (AES-GCM ciphertext, not JSON)")
print(f"  the full token appears anywhere in the database file: {token.encode() in open('hydra.sqlite', 'rb').read()}")
```

`hook.py`, the token hook (standard library only):

```python
"""Token hook for Hydra: logs what Hydra sends and returns claims to put into the access token."""
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

DENY = sys.argv[1] if len(sys.argv) > 1 else ""

class Hook(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        req = body["request"]
        print(f"  [hook] grant_types={req['grant_types']} client_id=<{'denied' if req['client_id'] == DENY else 'client'}> "
              f"granted_scopes={req['granted_scopes']} payload keys={sorted(req['payload'])} session.extra={json.dumps(body['session'].get('extra'))}", flush=True)
        if req["client_id"] == DENY:
            self.send_response(403); self.end_headers(); return
        out = {"session": {"access_token": {"tenant": "acme", "roles": ["reports-reader"]}, "id_token": {}}}
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass

HTTPServer(("127.0.0.1", 21253), Hook).serve_forever()
```

> [!warning] Toy code
> The hook has no authentication, trusts every caller, and decides by client ID only. A real hook checks the `auth` header Hydra sends, answers within milliseconds, looks up claims from a real source, and returns `204` rather than an empty claim set when it has nothing to add.

`run.sh`:

```bash
$HYDRA migrate sql up -e --yes -c hydra.yml > hydra.log 2>&1
start -c hydra.yml

OP=$(mk '{"client_name":"job-opaque","grant_types":["client_credentials"],"scope":"reports.read","audience":["https://api.example.com"]}')
OPC=$(echo "$OP" | j 'd["client_id"]+":"+d["client_secret"]')
JW=$(mk '{"client_name":"job-jwt","access_token_strategy":"jwt","grant_types":["client_credentials"],"scope":"reports.read","audience":["https://api.example.com"]}')
JWC=$(echo "$JW" | j 'd["client_id"]+":"+d["client_secret"]')
WEB=$(mk '{"client_name":"reports-web","redirect_uris":["https://app.example.com/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"scope":"openid offline_access reports.read"}')
WC=$(echo "$WEB" | j 'd["client_id"]+":"+d["client_secret"]')
DENY=$(mk '{"client_name":"job-denied","grant_types":["client_credentials"],"scope":"reports.read","audience":["https://api.example.com"]}')
DC=$(echo "$DENY" | j 'd["client_id"]+":"+d["client_secret"]')

echo "== 1. One Hydra, two clients: the global strategy is opaque, client job-jwt overrides it with access_token_strategy=jwt"
OAT=$(cc "$OPC" | j 'd["access_token"]'); JAT=$(cc "$JWC" | j 'd["access_token"]')
show "job-opaque access token" "${OAT:0:20}... (${#OAT} chars)"
show "job-jwt access token" "${JAT:0:20}... (${#JAT} chars, $(echo "$JAT" | tr -cd . | wc -c) dots)"

echo
echo "== 2. Anatomy of an opaque access token, checked against the secret and the database"
python3 -I anatomy.py "$OAT" "$SECRET" hydra_oauth2_access
FORGED="ory_at_$(python3 -c 'import base64,os; print(base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip("="))').${OAT##*.}"
show "forged token: new random part, real signature part" "introspection active=$(active "$FORGED")"
echo "  the JWT access token is stored too (SHA-384 of its JWS signature):"
python3 -c '
import hashlib,sqlite3,sys
sig=sys.argv[1].split(".")[2]; db=sqlite3.connect("hydra.sqlite")
print("  hydra_oauth2_access has a row for it:", db.execute("select count(*) from hydra_oauth2_access where signature=?", (hashlib.sha384(sig.encode()).hexdigest(),)).fetchone()[0] == 1)' "$JAT"

echo
echo "== 3. Introspection (POST /admin/oauth2/introspect, admin port, no client authentication)"
T=$(code_grant "$WC"); AT=$(echo "$T" | j 'd["access_token"]'); RT=$(echo "$T" | j 'd["refresh_token"]')
intro "$AT" | python3 -c 'import sys,json; d=json.load(sys.stdin); print("  access token:", json.dumps(d, sort_keys=True))' | sed -E 's/"client_id": "[^"]+"/"client_id": "<client>"/; s/"(exp|iat|nbf)": [0-9]+/"\1": T/g'
intro "$RT" | python3 -c 'import sys,json; d=json.load(sys.stdin); print("  refresh token:", json.dumps({k:d[k] for k in ("active","token_use","scope","exp","iat")}, sort_keys=True))' | sed -E 's/"(exp|iat)": [0-9]+/"\1": T/g'
show "access token with scope=reports.read" "active=$(active "$AT" -d scope=reports.read)"
show "access token with scope=reports.write" "active=$(active "$AT" -d scope=reports.write)"
show "JWT access token from job-jwt" "active=$(active "$JAT")"
show "random string" "$(intro "not-a-token")"

echo
echo "== 4. Revocation (POST /oauth2/revoke, public port, client authentication required)"
rev() { browser -o /dev/null -w '%{http_code}' -u "$1" -d "token=$2" "${@:3}" $PUB/oauth2/revoke; }
show "revoke the access token -> HTTP $(rev "$WC" "$AT")" "access active=$(active "$AT"), refresh active=$(active "$RT")"
T=$(code_grant "$WC"); AT=$(echo "$T" | j 'd["access_token"]'); RT=$(echo "$T" | j 'd["refresh_token"]')
show "revoke the refresh token -> HTTP $(rev "$WC" "$RT")" "access active=$(active "$AT"), refresh active=$(active "$RT")"
T=$(code_grant "$WC"); AT1=$(echo "$T" | j 'd["access_token"]'); RT1=$(echo "$T" | j 'd["refresh_token"]')
T2=$(browser -u "$WC" -d grant_type=refresh_token -d refresh_token=$RT1 $PUB/oauth2/token); AT2=$(echo "$T2" | j 'd["access_token"]'); RT2=$(echo "$T2" | j 'd["refresh_token"]')
show "after one refresh" "AT1 active=$(active "$AT1"), RT1 active=$(active "$RT1"), AT2 active=$(active "$AT2")"
show "revoke AT2 -> HTTP $(rev "$WC" "$AT2")" "RT2 active=$(active "$RT2")"
T=$(code_grant "$WC"); X=$(echo "$T" | j 'd["access_token"]')
show "job-opaque tries to revoke reports-web's token" "HTTP $(rev "$OPC" "$X"), token still active=$(active "$X")"
show "revoke a string that is not a token" "HTTP $(rev "$WC" "not-a-token")"
show "revoke job-jwt's JWT access token -> HTTP $(rev "$JWC" "$JAT")" "introspection active=$(active "$JAT"), signature and exp unchanged"
T=$(code_grant "$WC"); AT=$(echo "$T" | j 'd["access_token"]'); RT=$(echo "$T" | j 'd["refresh_token"]')
printf '  %-52s HTTP %s\n' "DELETE /admin/oauth2/tokens?client_id=<reports-web>" "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$ADM/admin/oauth2/tokens?client_id=${WC%%:*}")"
show "  afterwards" "access active=$(active "$AT"), refresh active=$(active "$RT"), refresh grant: $(browser -u "$WC" -d grant_type=refresh_token -d refresh_token=$RT $PUB/oauth2/token | j '"new tokens issued" if "access_token" in d else d["error"]')"

echo
echo "== 5. Restart with oauth2.token_hook: Hydra asks a webhook for the token's claims"
kill $HPID; wait $HPID 2>/dev/null
python3 -I hook.py "${DC%%:*}" >> hook.log 2>&1 &
KPID=$!
start -c hydra.yml -c hook.yml
JAT=$(cc "$JWC" | j 'd["access_token"]')
cat hook.log; : > hook.log
echo "$JAT" | cut -d. -f2 | python3 -c 'import sys,base64,json; s=sys.stdin.read().strip(); c=json.loads(base64.urlsafe_b64decode(s+"="*(-len(s)%4))); print("  JWT access token claims:", json.dumps({k:c[k] for k in ("sub","scp","aud","ext") if k in c}))' | sed "s/${JWC%%:*}/<client>/"
T=$(code_grant "$WC"); cat hook.log; : > hook.log
echo "  reports-web access token ext after consent added {\"department\":\"finance\"}: $(intro "$(echo "$T" | j 'd["access_token"]')" | j 'd.get("ext")')"
show "job-denied (the hook answers 403)" "$(cc "$DC" | python3 -I where.py json)"
cat hook.log

kill $HPID $KPID; wait $HPID $KPID 2>/dev/null
rm -f tmp.*
```

Output (Hydra v26.2.0 built from source, Python 3.13, curl 8.14.1, captured 2026-11-29; two consecutive runs produced the same lines apart from the opaque token prefix and the first bytes of the encrypted session data):

```text
== 1. One Hydra, two clients: the global strategy is opaque, client job-jwt overrides it with access_token_strategy=jwt
  job-opaque access token                              ory_at_tCmk7obNkAry1... (94 chars)
  job-jwt access token                                 eyJhbGciOiJSUzI1NiIs... (1180 chars, 2 dots)

== 2. Anatomy of an opaque access token, checked against the secret and the database
  prefix 'ory_at_', random part 43 chars (32 bytes), signature part 43 chars (32 bytes)
  HMAC-SHA512/256(key=SHA-256(secrets.system[0]), random part) == signature part: True
  hydra_oauth2_access.signature == hex(SHA-384(signature part)): True
  row: client_id=<client> active=True session_data starts b'aANpb9S-nz4ZwkKfrcqfq9cA' (AES-GCM ciphertext, not JSON)
  the full token appears anywhere in the database file: False
  forged token: new random part, real signature part   introspection active=False
  the JWT access token is stored too (SHA-384 of its JWS signature):
  hydra_oauth2_access has a row for it: True

== 3. Introspection (POST /admin/oauth2/introspect, admin port, no client authentication)
  access token: {"active": true, "aud": [], "client_id": "<client>", "exp": T, "ext": {"department": "finance"}, "iat": T, "iss": "https://auth.example.com:21251/", "nbf": T, "scope": "openid offline_access reports.read", "sub": "user-7f3c2a", "token_type": "Bearer", "token_use": "access_token"}
  refresh token: {"active": true, "exp": T, "iat": T, "scope": "openid offline_access reports.read", "token_use": "refresh_token"}
  access token with scope=reports.read                 active=True
  access token with scope=reports.write                active=False
  JWT access token from job-jwt                        active=True
  random string                                        {"active":false}

== 4. Revocation (POST /oauth2/revoke, public port, client authentication required)
  revoke the access token -> HTTP 200                  access active=False, refresh active=False
  revoke the refresh token -> HTTP 200                 access active=False, refresh active=False
  after one refresh                                    AT1 active=False, RT1 active=False, AT2 active=True
  revoke AT2 -> HTTP 200                               RT2 active=False
  job-opaque tries to revoke reports-web's token       HTTP 200, token still active=True
  revoke a string that is not a token                  HTTP 200
  revoke job-jwt's JWT access token -> HTTP 200        introspection active=False, signature and exp unchanged
  DELETE /admin/oauth2/tokens?client_id=<reports-web>  HTTP 204
    afterwards                                         access active=False, refresh active=True, refresh grant: new tokens issued

== 5. Restart with oauth2.token_hook: Hydra asks a webhook for the token's claims
  [hook] grant_types=['client_credentials'] client_id=<client> granted_scopes=['reports.read'] payload keys=['grant_type', 'scope'] session.extra={}
  JWT access token claims: {"sub": "<client>", "scp": ["reports.read"], "aud": ["https://api.example.com"], "ext": {"roles": ["reports-reader"], "tenant": "acme"}}
  [hook] grant_types=['authorization_code'] client_id=<client> granted_scopes=[] payload keys=['grant_type'] session.extra={"department": "finance"}
  reports-web access token ext after consent added {"department":"finance"}: {'department': 'finance', 'roles': ['reports-reader'], 'tenant': 'acme'}
  job-denied (the hook answers 403)                    access_denied: The token hook target responded with an error. Make sure that the request you are making is valid. Maybe the credential or request parameters you are using are limited in scope or otherwise restricted.
  [hook] grant_types=['client_credentials'] client_id=<denied> granted_scopes=['reports.read'] payload keys=['grant_type', 'scope'] session.extra={}
```

### Reading the output

- **Section 1.** The same Hydra issued a 94-character opaque token to one client and a 1180-character JWT to the other, because `access_token_strategy: jwt` on the client overrides the global strategy.
- **Section 2.** The recomputed HMAC matched the token's signature part, using SHA-256 of `secrets.system[0]` as the key and SHA-512/256 as the hash. The database row's primary key was the SHA-384 of the signature part; the session data was ciphertext; and the full token string did not occur anywhere in the database file. A forged token that reused a real signature with a new random part was inactive: the row was found, but the HMAC over the new random part did not match. The JWT access token also had a row.
- **Section 3.** The access token's introspection had `aud: []` (no audience was requested), the consent's custom claim under `ext`, and `token_use: access_token`. The refresh token introspected as active with `token_use: refresh_token`: anyone who can reach the admin port can check refresh tokens too. The `scope` filter reported the token inactive for a scope it lacks, which is how an API can ask "is this token valid for `reports.write`?" in one call. Garbage got `{"active":false}` and nothing else; RFC 7662 §2.2 says the server "SHOULD NOT include any additional information about an inactive token".
- **Section 4.** Revoking either the access token or the refresh token killed both. After a refresh, the old pair was dead and revoking the new access token killed the new refresh token. When `job-opaque` revoked a token belonging to `reports-web`, Hydra answered 200 and the token stayed active: a logout implemented with the wrong client credentials fails silently. Revoking a JWT access token made it inactive at introspection, but the JWT itself still has a valid signature and `exp`, so an API that validates locally keeps accepting it. `DELETE /admin/oauth2/tokens?client_id=` deleted access tokens only; the refresh token survived and immediately produced new tokens. It is not an incident kill switch.
- **Section 5.** The hook saw a client-credentials request with `granted_scopes` and the `scope` parameter, and its claims appeared in the JWT's `ext`. For the authorization code grant, the hook saw `session.extra` from consent but `granted_scopes=[]`: the grant's scopes are applied to the request after the hook runs, so a hook cannot decide on scopes for this grant in v26.2.0. The issued token's `ext` contained both the consent's `department` and the hook's `tenant` and `roles`, although `executeHookAndUpdateSession` assigns `session.Extra` from the hook response under the comment "Overwrite existing session data". Treat the merge as observed behaviour that may change; do not rely on either outcome. A `403` from the hook became `access_denied` at the client.

> [!info] Standard versus implementation
> RFC 7662, RFC 7009 and RFC 9068 define introspection, revocation and the JWT access token profile. The `ory_at_` format, HMAC key derivation, SHA-384 database keys, session encryption, family revocation, the access-token-only bulk delete, the token hook and the silent 200 for foreign tokens are Hydra's.

## How it looks in Ory

- **CLI:** `hydra introspect token`, `hydra revoke token`, `hydra delete access-tokens <client-id>` (the last maps to the access-token-only admin delete).
- **Janitor:** `hydra janitor` removes expired and inactive token rows; without it the token tables grow forever ([[10 - Hydra Configuration, Database and Deployment]]).
- **Oathkeeper** introspects opaque tokens at the edge and can cache the answer, so APIs never talk to Hydra's admin port ([[02 - Web App and APIs with Hydra Tokens]]).
- **Key sets:** `hydra.jwt.access-token` signs JWT access tokens and `hydra.openid.id-token` signs ID tokens; rotation is in [[07 - Hydra JWKS and Key Rotation]].

## In the homelab

Nothing token-related is deployed yet. For the capstone, the decisions this chapter feeds are: opaque or JWT access tokens for the internal APIs, whether Oathkeeper fronts introspection, and that Hydra's admin port (and with it introspection) is reachable only from inside the cluster. These are listed as user decisions in the report.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every token inactive after a deploy | `secrets.system` changed without keeping the old secret in the list |
| JWT still accepted after revocation | API validates locally; use short lifetimes or introspection |
| Logout "succeeds" but tokens remain | Revocation sent with the wrong client's credentials (silent 200) |
| Incident: tokens reappear after bulk delete | `DELETE /admin/oauth2/tokens` left refresh tokens; delete consent sessions or the client instead |
| `server_error` on token requests | Token hook down, slow or returning non-JSON |
| `access_denied` "token hook target responded with an error" | Hook returned 403 |
| Hook cannot see scopes for the code grant | `granted_scopes` is empty for authorization code in v26.2.0; use `session.extra` or the requested scope from `payload` where present |
| Token tables huge, introspection slow | Janitor not run |

## Debugging

- **Introspect** the token on the admin port and compare `client_id`, `scope`, `aud`, `exp` and `token_use` with what the API expects.
- **Decode a JWT access token** locally to compare with the introspection answer ([[02 - Inspecting and Validating Tokens Safely]]).
- **Find a row** for an opaque token with `hex(SHA-384(part after the dot))` in `hydra_oauth2_access`, as `anatomy.py` does; this never needs the token in logs.
- **Log the hook's input** in a non-production environment to see exactly what Hydra sends for each grant.

## When to use which token setup

| Situation | Setup |
|---|---|
| Few APIs, revocation matters | Opaque tokens, introspection (through Oathkeeper or a cached middleware) |
| Many APIs, high request rates | JWT for those clients only (`access_token_strategy: jwt`), lifetimes of minutes |
| Mixed | Global opaque, per-client JWT where needed |
| Claims from another system on every token | Token hook returning `204` when nothing changes |
| User removed or compromised | Delete consent sessions for the subject, then login sessions ([[03 - The Login and Consent Challenge Flow]]) |
| Client compromised | Delete or disable the client and rotate its credentials; not the access-token bulk delete alone |

## Key takeaways

- An opaque Hydra token is `ory_at_` + random + `.` + HMAC; the database stores a SHA-384 of the HMAC and an encrypted session, never the token.
- `secrets.system` keys both the HMAC and the session encryption; rotate it by prepending.
- JWT access tokens can be chosen per client, are stored too, and are revocable at introspection only.
- Introspection is unauthenticated on the admin port; keep that port private.
- Revocation takes down the whole token family, except when another client asks, in which case it answers 200 and does nothing.
- The bulk delete by client removes access tokens only; refresh tokens keep working.
- The token hook adds claims for every grant and can refuse issuance, but sees no granted scopes for the code grant.

## Common misconceptions

- **"A database leak exposes all live tokens."** Only hashes and ciphertext are stored.
- **"Revoking a JWT makes APIs reject it."** Only APIs that introspect.
- **"`DELETE /admin/oauth2/tokens?client_id=` logs everyone out of that client."** Refresh tokens survive.
- **"A 200 from `/oauth2/revoke` means the token is gone."** Not if another client sent it.
- **"The token hook replaces the consent app's claims."** The code says so; the run showed a merge. Do not depend on it.

## Self-check questions

1. Which two values does Hydra derive from `secrets.system`, and what breaks if the secret is replaced instead of rotated?
2. Why was the forged token in section 2 inactive although its signature part was real?
3. What does the `scope` parameter on introspection do?
4. Which admin call would you use to cut off a stolen refresh token family for one user and one client?
5. Why does a hook for the authorization code grant see `granted_scopes=[]`?
6. A team switches a client to JWT access tokens. What changes for revocation?

> [!success]- Answers
> 1. The HMAC key for token signatures (SHA-256 of the first secret) and the AES-GCM key for session data. Replacing it makes every existing token fail its HMAC check and every stored session undecryptable.
> 2. The database lookup by signature found the real row, but the HMAC is computed over the random part, and a new random part with an old signature does not verify, so validation failed after the lookup.
> 3. It makes introspection report the token as inactive unless it carries every listed scope.
> 4. `DELETE /admin/oauth2/auth/sessions/consent?subject=<sub>&client=<id>`, or `POST /oauth2/revoke` with that client's credentials and the refresh token.
> 5. In v26.2.0 the consent's granted scopes are applied to the request after the hook has been called, in `PopulateTokenEndpointResponse`.
> 6. Revocation still marks the token inactive at Hydra, but APIs that validate the JWT locally keep accepting it until `exp`.

## Exercises

1. Add a second entry to `secrets.system` after the first, restart, and check that old tokens still introspect as active. Then move the new one to the front and repeat.
2. Set `strategies.jwt.scope_claim: both` and `allowed_top_level_claims: ["tenant"]` and decode the JWT from section 5.
3. Make the hook return `204` for `reports-web` and check whether consent claims survive.
4. Write a revocation helper that introspects after revoking and raises an error if the token is still active.

## What changed in your mental model?

Before: a token is either a string the server looks up or a JWT anyone can verify. After: in Hydra both kinds are rows in a database, keyed by a hash of a keyed hash, with encrypted contents. "Opaque versus JWT" only decides whether APIs must ask Hydra; revocation, introspection and the hook work the same way for both, with the sharp edges in revocation semantics and in which admin call removes what.

## Can you explain this to a teammate?

Your on-call colleague wants to "revoke all tokens of the compromised `reports-web` client" with `DELETE /admin/oauth2/tokens?client_id=`. In two minutes, explain what that call leaves alive and what to run instead.

## Red-team this design

> All clients use JWT access tokens with a 24-hour lifetime so APIs never call Hydra. Logout calls `/oauth2/revoke` from the frontend gateway with the gateway's own client credentials and treats any 200 as success. A token hook adds the user's roles from the HR system; when the HR system is slow, the hook returns 500 and users retry. Introspection is exposed through the ingress at `https://auth.example.com/admin/oauth2/introspect` so partner APIs can use it.

What can go wrong?

> [!success]- Discussion
> - **24-hour JWTs, local validation:** revocation and logout have no effect for up to a day; role changes from HR take a day to apply. Use minutes, or introspection for sensitive APIs.
> - **Gateway credentials for revocation:** the gateway is not the client that owns the tokens, so Hydra answers 200 and revokes nothing; logout silently fails everywhere.
> - **Hook 500 on slowness:** every token request fails with `server_error` and retries make the HR system slower. Return `204` or cached roles on timeout, and alert.
> - **Introspection on the internet:** the admin API has no authentication; anyone can test stolen or guessed tokens, including refresh tokens, and reach every other admin endpoint on that path. Put an authenticating proxy in front or give partners their own resource-server credentials through Oathkeeper.

## Common interview and system-design question

*"Opaque or JWT access tokens?"* A strong answer asks how many APIs there are, how often they are called, how fast revocation must take effect and whether claims must stay private. It explains that JWTs move validation to the APIs and revocation to short lifetimes, while opaque tokens need introspection with caching; that the server can mix both per client; and that the real risks are in operation: secret rotation, the scope of bulk revocations, and protecting introspection. Strong candidates mention storing only hashes of tokens and encrypting session data at rest, as Hydra does.

## What to build next

Do exercise 4 and keep the helper for the capstone's logout. Then learn how the keys that sign Hydra's JWTs are created, published and rotated.

**Next:** [[07 - Hydra JWKS and Key Rotation]]
