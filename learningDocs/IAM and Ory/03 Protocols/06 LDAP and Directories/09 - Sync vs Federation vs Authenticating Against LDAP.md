#iam-ory #protocols #kratos

# Sync vs federation vs authenticating against LDAP

> [!abstract] What you will learn
> - The three ways to connect applications and an identity provider to an existing directory: authenticate against LDAP at every login, sync users into the IdP, or federate through an IdP that stays next to the directory.
> - How each choice affects where passwords are checked, availability, deprovisioning speed, MFA, network exposure and lock-in.
> - How to move directory users into Ory Kratos with the password migration hook or by importing `{SSHA}` hashes, and what Kratos does with them on first login.
> - Why a one-way sync must key users by a stable ID (`entryUUID` or `objectGUID` into `external_id`) and deactivate leavers, and what deactivation does to live Kratos sessions.
> - The traps after migration: passwords that diverge between the directory and Kratos, and a sync that copies more people than it should.

## The problem

The company has an LDAP (Lightweight Directory Access Protocol) directory ([[01 - What a Directory Is]]) with every employee in it, and now wants a modern identity layer (Kratos for login, Hydra for OAuth 2.0 and OpenID Connect (OIDC), Keto for permissions) or a new SaaS application. Somebody asks "can we just connect it to LDAP?", and three quite different architectures hide behind that question:

1. **Authenticate against LDAP** on every login: the application or identity provider (IdP) takes the password and binds to the directory with it.
2. **Sync**: copy users (and maybe password hashes) from the directory into the IdP, keep copying changes, and let the IdP check passwords itself.
3. **Federate**: keep an IdP that already speaks to the directory (Active Directory Federation Services or AD FS, Entra ID synced from Active Directory (AD), Keycloak with LDAP federation), and connect to it with OIDC or SAML (Security Assertion Markup Language), so the new system never sees passwords or the directory.

Each answers "who is this?" and "are they still employed?" differently, and the choice is hard to reverse. This chapter compares them, then runs the sync-plus-migration path against Kratos v26.2.0.

## The three patterns

```mermaid
flowchart LR
    subgraph A["1. Authenticate against LDAP"]
        a1["App or IdP"] -->|"bind with user's password, every login"| d1["Directory"]
    end
    subgraph B["2. Sync"]
        d2["Directory"] -->|"sync job: users, state, maybe hashes"| k2["IdP (Kratos)"]
        u2["User"] -->|"password checked by the IdP"| k2
    end
    subgraph C["3. Federation"]
        u3["User"] -->|"login"| i3["Directory-side IdP"]
        i3 -->|"OIDC or SAML assertion"| k3["IdP or app"]
        i3 --- d3["Directory"]
    end
```

| Question | Authenticate against LDAP | Sync | Federation |
|---|---|---|---|
| Who checks the password? | The directory, through a bind | The IdP, against its own copy of the hash | The directory-side IdP |
| Does the new system see passwords? | Yes, every login | Yes, at login (it owns them) | No |
| Does it need network access to the directory? | Yes, at every login | Only the sync job | No; the user's browser carries assertions |
| Directory down | Nobody logs in | Logins work; changes stop flowing | Nobody logs in (the directory-side IdP depends on it) |
| A leaver is disabled in the directory | Effective at the next login; existing sessions live on | Effective at the next sync run (deactivation also ends sessions in Kratos, see the demo) | Effective at the next login at the directory-side IdP; downstream sessions live on unless logout or provisioning reaches them |
| MFA (multi-factor authentication), passkeys, risk checks | Must be added in the app | The IdP provides them | The directory-side IdP provides them; or both |
| Password policy and changes | Directory | IdP (diverges from the directory after migration) | Directory |
| Lock-in and exit | Tied to LDAP forever | The IdP becomes the source of truth for credentials | Standard protocols; easy to swap either side |
| Typical use | Legacy apps, network devices, Linux hosts | Migrating off a directory; a consumer or partner IdP seeded from HR or LDAP | Enterprise workforce SSO (single sign-on) into SaaS and new apps |

Two refinements matter in practice:

- **Provisioning is separate from authentication.** Federation answers who is logging in, but accounts in the downstream system are created either just-in-time at first login or by a provisioning channel such as SCIM (System for Cross-domain Identity Management, [[02 - SCIM Resources, Schemas and Endpoints]]). Without provisioning, a leaver's account and data remain downstream; [[04 - Provisioning Strategies]] and [[04 - JIT Provisioning, Account Linking and Domain Claiming]] cover the options.
- **Migration is a sync with an end date.** Teams moving off a directory sync users into the new IdP, migrate passwords gradually, and then switch the directory off or make the IdP the source of truth.

## Moving passwords: three options

When users move into Kratos, their passwords must come too, or every user must reset. The Kratos v26.2.0 source supports two ways, plus the reset fallback:

| Option | How | Cost |
|---|---|---|
| **Password migration hook** | Create the identity with `"use_password_migration_hook": true` and no hash. At the first login Kratos POSTs `{"identifier", "password"}` to your hook; you verify (here, with an LDAP bind) and answer HTTP 200 with `{"status":"password_match"}`, or 403. Kratos then hashes the password with its own algorithm and stores it | You run and secure the hook, and the directory must stay reachable until everyone has logged in once |
| **Hash import** | Create the identity with `"hashed_password": "{SSHA}…"` (`{SSHA}` is OpenLDAP's salted SHA-1 format) (the comparators in `hash/hash_comparator.go` also cover bcrypt, Argon2, PBKDF2, scrypt, Firebase scrypt, MD5, SHA, crypt-style SHA-256/SHA-512, MD5-crypt and HMAC) | Needs a bind that can *read* `userPassword`, the most sensitive attribute in the directory; weak legacy hashes are crackable if the export leaks |
| **Reset** | Create identities without passwords and send recovery links | Every user has to act; phishing look-alikes get easier |

The hook's contract comes from `selfservice/hook/password_migration_hook.go`: only status 200 with a body whose `status` is `password_match` counts ("We now check if the response matches `{"status": "password_match" }`"), 403 means invalid credentials, and any other status becomes a 502 error for the user. After either the hook or a non-native hash verifies the password, `migratePasswordHash` in `selfservice/strategy/password/login.go` stores a fresh hash with the configured algorithm; the configuration schema describes `hashers.algorithm` as "One of the values: argon2, bcrypt. Any other hashes will be migrated to the set algorithm once an identity authenticates using their password."

> [!question] Verify against current documentation
> These details were read from the Kratos v26.2.0 source on 2026-11-29. Check the current Kratos documentation on password migration and identity import for your version.

## Seeing it: from OpenLDAP into Kratos

The demo (`demos/03-protocols/06-09-sync-federation/`) connects the shared OpenLDAP 2.6.10 container from [[01 - What a Directory Is]] (on `127.0.0.1:20791`) to Kratos v26.2.0 (public API on 20793, admin API on 20794, in-memory SQLite) with a small Go program, `bridge`, that has two jobs:

- **`bridge hook`** (on `127.0.0.1:20792`) is the Kratos password migration hook. It checks a shared API key, searches for the user by `mail` with an escaped filter ([[08 - LDAP Injection and Directory Security]]) as `svc-app`, requires exactly one match, rejects empty passwords, and binds as the user's DN (distinguished name).
- **`bridge sync`** reads all `inetOrgPerson` entries, upserts each into Kratos keyed by `entryUUID` in `external_id`, and deactivates any Kratos identity whose `external_id` is no longer in the directory.

> [!warning] Toy code
> The hook listens on plain HTTP on loopback with a fixed API key, the Kratos admin API is unauthenticated (it always is; protect it at the network), and the demo passwords are fixed. Real deployments put the hook behind TLS (Transport Layer Security) on a private network and rotate its key.

The identity schema makes `email` the password identifier:

```json
{
  "$id": "https://schemas.example.com/person.schema.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Person",
  "type": "object",
  "properties": {
    "traits": {
      "type": "object",
      "properties": {
        "email": {
          "type": "string",
          "format": "email",
          "title": "Email",
          "ory.sh/kratos": { "credentials": { "password": { "identifier": true } } }
        },
        "username": { "type": "string", "title": "Directory login name" },
        "name": { "type": "string", "title": "Full name" }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

`kratos.yml` enables the migration hook with an API key header:

```yaml
version: v26.2.0
dsn: memory
serve:
  public:
    base_url: http://127.0.0.1:20793/
    host: 127.0.0.1
    port: 20793
  admin:
    host: 127.0.0.1
    port: 20794
identity:
  default_schema_id: person
  schemas:
    - id: person
      url: file://./identity.schema.json
selfservice:
  default_browser_return_url: http://app.example.com/
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
        migrate_hook:
          enabled: true
          config:
            url: http://127.0.0.1:20792/migrate
            method: POST
            auth:
              type: api_key
              config:
                name: X-Hook-Key
                value: demo-hook-key
                in: header
  flows:
    login:
      ui_url: http://app.example.com/login
hashers:
  algorithm: bcrypt
  bcrypt:
    cost: 10
log:
  level: error
  format: text
```

`main.go` (Go 1.27.4, go-ldap v3.4.15):

```go
// bridge connects an OpenLDAP directory to Ory Kratos in two ways:
//   hook: a Kratos password migration hook that verifies passwords with an LDAP bind
//   sync: a one-way sync of people into Kratos identities, keyed by entryUUID, that deactivates leavers
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/go-ldap/ldap/v3"
)

const (
	ldapURL  = "ldap://127.0.0.1:20791"
	people   = "ou=people,dc=example,dc=com"
	svcDN    = "cn=svc-app,ou=services,dc=example,dc=com"
	svcPW    = "svc-app-secret"
	kratos   = "http://127.0.0.1:20794"
	hookKey  = "demo-hook-key"
	hookAddr = "127.0.0.1:20792"
)

// verify does search-then-bind: find exactly one person by mail, then bind as that DN with the password.
func verify(identifier, password string) (string, error) {
	if password == "" {
		return "", errors.New("empty password rejected before binding")
	}
	c, err := ldap.DialURL(ldapURL)
	if err != nil {
		return "", err
	}
	defer c.Close()
	if err := c.Bind(svcDN, svcPW); err != nil {
		return "", err
	}
	filter := fmt.Sprintf("(&(objectClass=inetOrgPerson)(mail=%s))", ldap.EscapeFilter(identifier))
	r, err := c.Search(ldap.NewSearchRequest(people, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 2, 5, false, filter, []string{"1.1"}, nil))
	if err != nil {
		return "", err
	}
	if len(r.Entries) != 1 {
		return "", fmt.Errorf("%d entries match", len(r.Entries))
	}
	dn := r.Entries[0].DN
	return dn, c.Bind(dn, password)
}

func hook() {
	http.HandleFunc("/migrate", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Hook-Key") != hookKey {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var in struct{ Identifier, Password string }
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		dn, err := verify(in.Identifier, in.Password)
		if err != nil {
			log.Printf("hook: identifier=%q -> 403 (%v)", in.Identifier, err)
			w.WriteHeader(http.StatusForbidden)
			return
		}
		log.Printf("hook: identifier=%q -> LDAP bind as %s succeeded -> 200 password_match", in.Identifier, dn)
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"status":"password_match"}`)
	})
	log.SetFlags(0)
	log.Fatal(http.ListenAndServe(hookAddr, nil))
}

func call(method, path string, body any) (int, map[string]any) {
	var buf bytes.Buffer
	if body != nil {
		json.NewEncoder(&buf).Encode(body)
	}
	req, _ := http.NewRequest(method, kratos+path, &buf)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

// sync reads people from LDAP and upserts them into Kratos. Users listed in hashFor get their LDAP
// password hash imported (this needs a bind that can read userPassword); everyone else is created
// with use_password_migration_hook so the hook verifies their first login.
func sync(adminDN, adminPW string, hashFor map[string]bool) {
	c, err := ldap.DialURL(ldapURL)
	if err != nil {
		log.Fatal(err)
	}
	defer c.Close()
	if err := c.Bind(adminDN, adminPW); err != nil {
		log.Fatal(err)
	}
	r, err := c.SearchWithPaging(ldap.NewSearchRequest(people, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 0, 0, false,
		"(objectClass=inetOrgPerson)", []string{"uid", "mail", "cn", "entryUUID", "userPassword"}, nil), 100)
	if err != nil {
		log.Fatal(err)
	}
	seen := map[string]bool{}
	for _, e := range r.Entries {
		uuid, uid := e.GetAttributeValue("entryUUID"), e.GetAttributeValue("uid")
		seen[uuid] = true
		traits := map[string]any{"email": e.GetAttributeValue("mail"), "username": uid, "name": e.GetAttributeValue("cn")}
		code, existing := call("GET", "/admin/identities/by/external/"+url.PathEscape(uuid), nil)
		if code == http.StatusOK {
			id := existing["id"].(string)
			code, _ = call("PATCH", "/admin/identities/"+id, []map[string]any{
				{"op": "replace", "path": "/traits", "value": traits},
				{"op": "replace", "path": "/state", "value": "active"}})
			fmt.Printf("  updated  %-8s external_id=%s -> %d\n", uid, uuid, code)
			continue
		}
		pw := map[string]any{"use_password_migration_hook": true}
		how := "password via migration hook"
		if hashFor[uid] {
			pw = map[string]any{"hashed_password": e.GetAttributeValue("userPassword")}
			how = "imported hash " + strings.SplitN(e.GetAttributeValue("userPassword"), "}", 2)[0] + "}"
		}
		code, _ = call("POST", "/admin/identities", map[string]any{
			"schema_id": "person", "external_id": uuid, "traits": traits,
			"credentials": map[string]any{"password": map[string]any{"config": pw}}})
		fmt.Printf("  created  %-8s external_id=%s (%s) -> %d\n", uid, uuid, how, code)
	}
	var all []map[string]any
	req, _ := http.NewRequest("GET", kratos+"/admin/identities?page_size=500", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	json.NewDecoder(resp.Body).Decode(&all)
	resp.Body.Close()
	for _, i := range all {
		ext, _ := i["external_id"].(string)
		if ext != "" && !seen[ext] && i["state"] == "active" {
			code, _ := call("PATCH", "/admin/identities/"+i["id"].(string), []map[string]any{{"op": "replace", "path": "/state", "value": "inactive"}})
			fmt.Printf("  deactivated %s (external_id %s no longer in the directory) -> %d\n", i["traits"].(map[string]any)["email"], ext, code)
		}
	}
}

func main() {
	switch os.Args[1] {
	case "hook":
		hook()
	case "sync":
		hashFor := map[string]bool{}
		if len(os.Args) > 4 {
			for _, u := range strings.Split(os.Args[4], ",") {
				hashFor[u] = true
			}
		}
		sync(os.Args[2], os.Args[3], hashFor)
	}
}
```

`run.sh` uses the Kratos binary built from the v26.2.0 tag (set `ORY_BIN` to its directory; `demos/build-ory.sh` builds it into `demos/bin`) and the API login flow, which suits scripts:

```bash
#!/usr/bin/env bash
# LDAP to Ory Kratos: one-way sync keyed by entryUUID, password migration hook, hash import, deprovisioning.
set -u
cd "$(dirname "$0")"
source ../06-00-openldap/lib.sh
BIN=${ORY_BIN:-../../bin}
NAME=u07-ldap-09 PORT=20791 PUB=http://127.0.0.1:20793 ADM=http://127.0.0.1:20794
P=ou=people,dc=example,dc=com
ADMIN="-x -H ldap://localhost -D cn=admin,dc=example,dc=com -w admin-secret"
PIDS=() TOKEN=""
cleanup() { for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done; ldap_stop $NAME; rm -f hook.log kratos.log; }
trap cleanup EXIT
ldap_build && ldap_start $NAME $PORT || exit 1
go build -o bin/bridge . || exit 1
./bin/bridge hook > hook.log 2>&1 & PIDS+=($!)
"$BIN/kratos" serve --dev -c kratos.yml > kratos.log 2>&1 & PIDS+=($!)
for _ in $(seq 1 100); do curl -sf $ADM/health/ready >/dev/null && break; sleep 0.2; done

# login <email> <password>: runs a Kratos API login flow and prints the outcome
login() {
  local flow out
  flow=$(curl -s $PUB/self-service/login/api | jq -r .id)
  out=$(curl -s -X POST "$PUB/self-service/login?flow=$flow" -H 'Content-Type: application/json' \
    -d "{\"method\":\"password\",\"identifier\":\"$1\",\"password\":\"$2\"}")
  if echo "$out" | jq -e .session_token >/dev/null; then
    echo "  login $1: OK, session for $(echo "$out" | jq -r .session.identity.traits.email)"
    TOKEN=$(echo "$out" | jq -r .session_token)
  else
    echo "  login $1: FAILED: $(echo "$out" | jq -c '[.ui.messages[]?.text, (.ui.nodes[]? | .messages[]?.text), .error.reason?, .error.message?] | map(select(. != null))')"
  fi
}
cred() { # cred <email>: what Kratos stores for the password credential (the admin API can export it)
  local id; id=$(curl -s "$ADM/admin/identities?credentials_identifier=$1" | jq -r '.[0].id')
  curl -s "$ADM/admin/identities/$id?include_credential=password" | jq -c '{email: .traits.email, state, external_id,
    password: (.credentials.password.config | if (.hashed_password // "") != "" then {hashed_password: (.hashed_password[0:12] + "...")} else . end)}'
}
hookcalls() { echo "  hook calls so far: $(grep -c '^hook:' hook.log)"; }

echo "Kratos $("$BIN/kratos" version 2>&1 | awk '/^Version/{print $2}') (built from the v26.2.0 tag), OpenLDAP $(lx $NAME slapd -VV 2>&1 | grep -o 'slapd [0-9.]*')"
echo "== 1. Sync people from LDAP into Kratos (as the admin, to be able to read Kabir's hash)"
./bin/bridge sync cn=admin,dc=example,dc=com admin-secret kabir
curl -s $ADM/admin/identities | jq -r '.[] | "  \(.traits.username)\t\(.traits.email)\t\(.state)\texternal_id=\(.external_id)"' | sort
echo "== 2. What Kratos stores before anyone logs in"
cred asha@example.com
cred kabir@example.com
echo "== 3. Asha's first login: Kratos calls the migration hook, which binds to LDAP"
login asha@example.com asha-secret
sed -n '$p' hook.log
cred asha@example.com
echo "== 4. Asha's second login: verified by Kratos alone"
login asha@example.com asha-secret
hookcalls
echo "== 5. A wrong password: the hook answers 403. An empty one never reaches the hook"
login ravi@example.com wrong
sed -n '$p' hook.log
login ravi@example.com ""
hookcalls
echo "== 6. Kabir's imported {SSHA} hash: verified by Kratos, then rehashed with bcrypt"
login kabir@example.com kabir-secret
hookcalls
cred kabir@example.com
echo "== 7. Ravi changes Kabir's password in LDAP. Kratos no longer asks LDAP, so the old one still works"
printf "dn: uid=kabir,$P\nchangetype: modify\nreplace: userPassword\nuserPassword: kabir-new-secret\n" | lx $NAME ldapmodify $ADMIN >/dev/null
login kabir@example.com kabir-new-secret
login kabir@example.com kabir-secret
echo "== 8. Priya logs in, then leaves: Ravi deletes her LDAP entry and the sync runs again"
login priya@example.com priya-secret
PRIYA=$TOKEN
curl -s -o /dev/null -w "  whoami with Priya's session token before the sync: %{http_code}\n" -H "X-Session-Token: $PRIYA" $PUB/sessions/whoami
printf "dn: uid=priya,$P\nchangetype: delete\n" | lx $NAME ldapmodify $ADMIN >/dev/null
./bin/bridge sync cn=svc-sync,ou=services,dc=example,dc=com svc-sync-secret 2>&1 | grep -v updated
curl -s -o /dev/null -w "  whoami with Priya's session token after the sync:  %{http_code}\n" -H "X-Session-Token: $PRIYA" $PUB/sessions/whoami
login priya@example.com priya-secret
echo "== 9. Mallory is in LDAP, so she was synced and can log in: the sync copied everyone"
login mallory@example.com mallory-secret
```

Output (Kratos built from the v26.2.0 tag, which reports its version as `master`; OpenLDAP 2.6.10; Go 1.27.4; jq; docker CLI on rootless Podman 5.4.2; captured 2026-11-29). A second run differed only in the `entryUUID` values (generated when the seed is loaded) and the bcrypt hashes (random salts):

```text
Kratos master (built from the v26.2.0 tag), OpenLDAP slapd 2.6.10
== 1. Sync people from LDAP into Kratos (as the admin, to be able to read Kabir's hash)
  created  asha     external_id=0cf6540c-802b-1041-9c68-3b7f61eec18d (password via migration hook) -> 201
  created  ravi     external_id=0cf65542-802b-1041-9c69-3b7f61eec18d (password via migration hook) -> 201
  created  kabir    external_id=0cf655ec-802b-1041-9c6a-3b7f61eec18d (imported hash {SSHA}) -> 201
  created  meera    external_id=0cf656c8-802b-1041-9c6b-3b7f61eec18d (password via migration hook) -> 201
  created  priya    external_id=0cf65786-802b-1041-9c6c-3b7f61eec18d (password via migration hook) -> 201
  created  mallory  external_id=0cf65894-802b-1041-9c6d-3b7f61eec18d (password via migration hook) -> 201
  asha	asha@example.com	active	external_id=0cf6540c-802b-1041-9c68-3b7f61eec18d
  kabir	kabir@example.com	active	external_id=0cf655ec-802b-1041-9c6a-3b7f61eec18d
  mallory	mallory@example.com	active	external_id=0cf65894-802b-1041-9c6d-3b7f61eec18d
  meera	meera@example.com	active	external_id=0cf656c8-802b-1041-9c6b-3b7f61eec18d
  priya	priya@example.com	active	external_id=0cf65786-802b-1041-9c6c-3b7f61eec18d
  ravi	ravi@example.com	active	external_id=0cf65542-802b-1041-9c69-3b7f61eec18d
== 2. What Kratos stores before anyone logs in
{"email":"asha@example.com","state":"active","external_id":"0cf6540c-802b-1041-9c68-3b7f61eec18d","password":{"hashed_password":"","use_password_migration_hook":true}}
{"email":"kabir@example.com","state":"active","external_id":"0cf655ec-802b-1041-9c6a-3b7f61eec18d","password":{"hashed_password":"{SSHA}4a/Jo9..."}}
== 3. Asha's first login: Kratos calls the migration hook, which binds to LDAP
  login asha@example.com: OK, session for asha@example.com
hook: identifier="asha@example.com" -> LDAP bind as uid=asha,ou=people,dc=example,dc=com succeeded -> 200 password_match
{"email":"asha@example.com","state":"active","external_id":"0cf6540c-802b-1041-9c68-3b7f61eec18d","password":{"hashed_password":"$2a$10$OqCTJ..."}}
== 4. Asha's second login: verified by Kratos alone
  login asha@example.com: OK, session for asha@example.com
  hook calls so far: 1
== 5. A wrong password: the hook answers 403. An empty one never reaches the hook
  login ravi@example.com: FAILED: ["The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number."]
hook: identifier="ravi@example.com" -> 403 (LDAP Result Code 49 "Invalid Credentials": )
  login ravi@example.com: FAILED: ["Property password is missing."]
  hook calls so far: 2
== 6. Kabir's imported {SSHA} hash: verified by Kratos, then rehashed with bcrypt
  login kabir@example.com: OK, session for kabir@example.com
  hook calls so far: 2
{"email":"kabir@example.com","state":"active","external_id":"0cf655ec-802b-1041-9c6a-3b7f61eec18d","password":{"hashed_password":"$2a$10$wWvqV..."}}
== 7. Ravi changes Kabir's password in LDAP. Kratos no longer asks LDAP, so the old one still works
  login kabir@example.com: FAILED: ["The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number."]
  login kabir@example.com: OK, session for kabir@example.com
== 8. Priya logs in, then leaves: Ravi deletes her LDAP entry and the sync runs again
  login priya@example.com: OK, session for priya@example.com
  whoami with Priya's session token before the sync: 200
  deactivated priya@example.com (external_id 0cf65786-802b-1041-9c6c-3b7f61eec18d no longer in the directory) -> 200
  whoami with Priya's session token after the sync:  401
  login priya@example.com: FAILED: ["This account was disabled.","identity is disabled"]
== 9. Mallory is in LDAP, so she was synced and can log in: the sync copied everyone
  login mallory@example.com: OK, session for mallory@example.com
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

**Section 1, the first sync.**
- Every person in `ou=people` became a Kratos identity with `external_id` set to the entry's `entryUUID` (RFC 4530), the directory's stable ID. Email addresses and DNs can change; this key does not. For AD the equivalent is `objectGUID` ([[06 - Active Directory for IAM Engineers]]).
- Five identities got `use_password_migration_hook`; Kabir got his `{SSHA}` hash copied. To read it, this first run bound as the directory's `cn=admin`: a sync that imports hashes needs the most privileged read in the directory, which is a reason to prefer the hook.

**Section 2, what Kratos stores.** Asha's password credential is an empty hash with the migration flag; Kabir's is the imported `{SSHA}` value. The admin API returned both with `include_credential=password`: anyone who can reach the admin API can export password hashes, which is why it must never be exposed.

**Section 3, first login with the hook.**
- Kratos found the migration flag and called the hook; the hook's log shows the LDAP search and the successful bind as `uid=asha,…`, and the answer `200 password_match`.
- Kratos then stored a bcrypt hash (`$2a$10$…`) and dropped the flag. From now on Asha's password lives in Kratos.

**Section 4, second login.** The hook call count stayed at 1: Kratos verified Asha's password against its own hash. The directory is no longer involved in her logins.

**Section 5, failures.**
- A wrong password for Ravi made the hook's bind fail with 49, the hook answered 403, and Kratos showed its generic "The provided credentials are invalid…" message.
- The empty password never reached the hook: Kratos's own request validation rejected it with "Property password is missing." The hook rejects empty passwords anyway, because an LDAP bind with an empty password is an unauthenticated bind that succeeds as anonymous ([[04 - Binds, LDAPS and StartTLS]]), and the hook must not depend on its caller's validation.

**Section 6, imported hash.** Kabir logged in without any hook call: Kratos verified his password against the `{SSHA}` hash, and because its hasher does not produce SSHA, it rehashed the password with bcrypt.

**Section 7, divergence.** Ravi then changed Kabir's password in the directory. Kratos rejected the new password and accepted the old one: after migration, the directory and Kratos hold two independent passwords. Decide which system owns passwords and close the other path (remove password changes from the directory's tools, or point every password-change UI at Kratos).

**Section 8, deprovisioning.**
- Priya logged in and held a valid session (whoami 200).
- Ravi deleted her directory entry and the sync ran again, this time as `svc-sync`, a bind account that cannot read `userPassword` and does not need to. The sync set her identity to `inactive`.
- Her existing session token immediately stopped working (whoami 401), because Kratos treats a session as active only if its identity is active (`session/session.go`, `IsActive`), and a new login failed with "This account was disabled."
- The delay between leaving and losing access is the sync interval, which is why sync jobs for workforce identities run often and also listen for events where the directory supports them.

**Section 9, scope.** Mallory, the contractor, is in `ou=people`, so the sync copied her and she can log in. The sync's filter is an access decision: choose deliberately which entries (employees only, members of a group, not disabled) become identities.

## How it looks in Ory

- **No LDAP in Ory.** The Kratos, Hydra, Keto and Oathkeeper v26.2.0 sources contain no LDAP client, and Polis's directory sync supports SCIM directories and Google Workspace (its `npm/src/directory-sync` code has a `scim` part and a `non-scim/google` part), not LDAP. Every LDAP connection is code or a product you add.
- **Authenticate against LDAP:** Kratos cannot delegate every login to LDAP. The migration hook is called only while an identity has no hash, so it is a migration tool, not a permanent pass-through.
- **Sync:** the admin API (`POST /admin/identities`, `PATCH /admin/identities/{id}`, `GET /admin/identities/by/external/{externalID}`, and list filters such as `credentials_identifier`) is the integration surface, as in the demo. Put the directory's stable ID in `external_id` (unique across identities) and keep administrative attributes in `metadata_admin` rather than user-editable traits.
- **Federation:** connect Kratos to a directory-side IdP as an OIDC provider ([[07 - Social Sign-In and Account Linking]]), or let Polis broker customers' SAML IdPs ([[01 - Ory Polis - Enterprise SSO as OAuth]]).
- **Groups:** directory groups become Keto relationships written by the sync job ([[05 - Groups and Membership]], [[07 - Fine-Grained Permissions with Keto]]); Keto's `limit.max_read_depth` (default 5) bounds how deep nested group checks go.

## In the homelab

The homelab has no directory: Grafana and Airflow each have their own logins, and the planned Kratos is the first shared identity store. So none of the three patterns is needed to migrate existing users. Whether to add a directory at all (for example for Linux hosts or apps that only speak LDAP) is an open decision for the user, listed in the action items. If one is added, the choice is between Kratos as the source of truth with LDAP as a read-only projection for legacy consumers, or a directory as the source with a sync into Kratos as in this demo.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Duplicate identities after a rename or organizational unit (OU) move | Sync keyed on email or DN instead of `entryUUID` or `objectGUID` |
| Leavers can still log in for hours | Sync interval too long, or the sync never deactivates missing users |
| Users can log in with an old password after changing it | Passwords migrated to Kratos and still changed in the directory |
| "A third-party upstream service responded improperly" at login | Migration hook returned a status other than 200 or 403, or was unreachable (Kratos turns it into a 502) |
| Every un-migrated user fails when the directory is down | The hook depends on the directory until each user has logged in once |
| Contractors, service accounts or disabled users appear in Kratos | Sync filter too broad |
| Imported users cannot log in | Hash format not recognised, or the hash was read with a bind that saw nothing (access control list, ACL), giving empty values |
| Sync job is the most privileged account in the directory | Hash import; use the hook so the sync can run with a read-only account |

## Debugging

- **Compare counts and IDs:** the number of directory entries matching the sync filter versus active Kratos identities, and spot-check `external_id` against `entryUUID`.
- **Watch the hook:** log identifier, outcome and LDAP result code (never the password), and the hook call count over time; it should fall to zero as users migrate.
- **Inspect a credential:** `GET /admin/identities/{id}?include_credential=password` shows whether the user still has `use_password_migration_hook` or already a native hash, on a trusted machine only.
- **Test the hook directly:** `curl -X POST -H 'X-Hook-Key: …' -d '{"identifier":"asha@example.com","password":"…"}' http://127.0.0.1:20792/migrate` and check for exactly 200 with `{"status":"password_match"}` or 403.
- **For deprovisioning,** check the identity's `state` and call `/sessions/whoami` with a known session token after the sync.

## When to use each pattern

| Situation | Choice |
|---|---|
| Enterprise workforce already on AD or Entra ID, new SaaS or internal apps | Federation (OIDC or SAML) plus SCIM provisioning |
| Moving off a directory to Kratos | Sync keyed by stable ID, migration hook for passwords, then retire the directory or make it read-only |
| Kratos is the source of truth, but some legacy apps only speak LDAP | Project Kratos identities into a read-only directory, or put those apps behind a proxy that authenticates with OIDC |
| Linux hosts, network devices, NAS appliances | Authenticate against LDAP (or Kerberos, [[07 - Kerberos, SPNEGO and NTLM]]); these speak nothing else |
| Customer organisations bring their own directories | Federation through Polis or Kratos enterprise SSO, plus SCIM; never take their LDAP connection |
| A new app wants "LDAP login" | Push back: use the IdP over OIDC |

## Key takeaways

- "Connect it to LDAP" can mean authenticating against the directory at each login, syncing users into an IdP, or federating through a directory-side IdP; they differ in who sees passwords, availability and deprovisioning.
- Federation is the default for workforce SSO; provisioning (SCIM or sync) handles account lifecycle separately.
- A sync must key on a stable ID (`entryUUID`, `objectGUID`) in Kratos's `external_id`, filter deliberately, and deactivate leavers; in Kratos, deactivation ends existing sessions.
- Kratos's password migration hook verifies the first login against the directory and then stores its own hash; imported legacy hashes are rehashed on first login.
- After migration, the directory and Kratos hold separate passwords; decide which system owns them.
- Hash import needs the most privileged read in the directory and exports crackable hashes; the hook lets the sync run with a read-only account.
- Ory has no LDAP support; LDAP integration is code you write and secure.

## Common misconceptions

- **"The migration hook makes Kratos authenticate against LDAP."** Only until the first successful login; then Kratos uses its own hash.
- **"Syncing is enough to deprovision."** Only if the sync deactivates missing or disabled users, often enough.
- **"Federation means we don't need provisioning."** Leaver accounts and data downstream remain unless something removes them.
- **"Importing hashes is free."** It requires reading the most sensitive attribute and moving it across systems.
- **"Disabling a user in Kratos only stops new logins."** In Kratos it also invalidates existing sessions, as section 8 showed.

## Self-check questions

1. For each of the three patterns, who checks the password and what happens when the directory is down?
2. Why does the sync key identities on `entryUUID` rather than email?
3. What exactly must the migration hook return for Kratos to accept a password, and what happens with a 500?
4. Why did the hook call count stay at 1 after Asha's second login?
5. After section 7, which of Kabir's passwords works in Kratos, and why?
6. What happened to Priya's existing session when the sync deactivated her identity, and why?

> [!success]- Answers
> 1. Authenticate against LDAP: the directory, through a bind; directory down means nobody logs in. Sync: the IdP, against its own hash; logins keep working, changes stop flowing. Federation: the directory-side IdP; directory down means nobody logs in there.
> 2. Email addresses and DNs change (renames, moves, marriages); `entryUUID` is assigned once and never changes, so the same person always maps to the same identity.
> 3. HTTP 200 with a JSON body whose `status` is `password_match`. 403 means invalid credentials; any other status, including 500, becomes a 502 error for the user.
> 4. After the first successful hook call Kratos stored its own bcrypt hash and removed the migration flag, so later logins are verified by Kratos alone.
> 5. The old one: Kratos rehashed and stored the old password at the first login and never asks the directory again, so the directory change did not reach it.
> 6. It stopped working immediately (whoami 401), because Kratos considers a session active only if its identity is active.

## Exercises

1. Change the sync filter to exclude contractors (`(!(employeeType=contractor))`) and rerun. Is Mallory's existing identity deactivated, and is that what you want?
2. Stop the OpenLDAP container after section 4 and try to log in as Meera (not migrated) and as Asha (migrated). Record both outcomes.
3. Make the hook return 500 for one user and record Kratos's response and log line.
4. Extend `bridge sync` to write each person's groups as Keto relationship tuples (`Group:engineering#members@<identity id>`), using the dynlist `memberOf` from [[05 - Groups and Membership]].

## What changed in your mental model?

Before: "connect it to LDAP" is one feature. After: it is an architectural choice between delegating every login, copying identities, or trusting assertions, each with its own answers for passwords, availability and leavers. Migration into Kratos is a sync plus a gradual password move, after which the directory and Kratos diverge unless someone decides which one owns credentials.

## Can you explain this to a teammate?

A teammate proposes: "We import everyone from LDAP into Kratos once, with their password hashes, and we're done." Using sections 1, 7, 8 and 9 of the demo output, explain in two minutes what is missing.

## Red-team this design

> To migrate to Kratos, a team exposes a password migration hook on the public internet at `https://hooks.example.com/migrate` without authentication. It searches `(mail=<identifier>)` built with string formatting as `cn=admin`, binds as the first result with the submitted password, and returns `{"status":"password_match"}` if the bind returns no error. A nightly job imports all hashes from the directory, matching existing Kratos identities by email, and never deactivates anyone. Users keep changing passwords in the old directory's self-service portal.

What can go wrong?

> [!success]- Discussion
> - **Public, unauthenticated hook:** anyone can use it as a password-checking oracle against the directory, or for password spraying that bypasses Kratos's protections.
> - **Unescaped filter and admin bind:** filter injection with the directory's root account can enumerate users and, with `*`, pick an arbitrary first result.
> - **"First result" and "no error":** with several matches it binds as the wrong person; an empty password produces an unauthenticated bind that succeeds, so any user is a "password match" with no password.
> - **Nightly hash import:** the job holds the directory's most sensitive read, re-imports hashes over passwords users already migrated, and matching by email merges or duplicates people after renames.
> - **No deactivation:** leavers keep Kratos access indefinitely.
> - **Password changes in the old portal:** diverge from Kratos and confuse users.
> - Better: hook on a private network with an API key, escaped filter, least-privilege bind account, exactly-one-match and empty-password checks; sync keyed by `entryUUID`, no hash import (or a one-time import), deactivation every few minutes; old portal switched off.

## Common interview and system-design question

*"Your company is moving from an on-premises directory to a modern IdP. How do you migrate users without forcing password resets, and how do you keep access correct during the transition?"* A strong answer: sync identities keyed by a stable directory ID, with a deliberate filter, deactivating leavers on every run; migrate passwords lazily with a migration hook (verifying with a bind on first login) rather than exporting hashes, or import hashes once if they are strong; make the new IdP the owner of passwords and switch off old password-change paths; run both systems in parallel with monitoring of hook calls and failure rates; move apps to OIDC or SAML against the new IdP; and finally make the directory read-only or retire it. Strong candidates mention federation as an alternative when the directory stays, SCIM for downstream provisioning, and session invalidation on deactivation.

## What to build next

Turn `bridge sync` into an event-driven job: use OpenLDAP's syncrepl-based content synchronisation (RFC 4533) or AD's DirSync control to receive changes as they happen instead of rereading the directory, and measure the time from deleting an entry to the Kratos session failing. Then read [[01 - Joiner, Mover, Leaver]], which turns this lifecycle into a process.

**Next:** [[01 - Joiner, Mover, Leaver]]
