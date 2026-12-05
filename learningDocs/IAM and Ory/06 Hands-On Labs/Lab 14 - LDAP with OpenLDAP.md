#iam-ory #labs #kratos

# Lab 14 - LDAP with OpenLDAP

> [!abstract] What you will learn
> - How to talk to an OpenLDAP 2.6.10 directory with the standard client tools: what an anonymous client sees, how an application's service account searches for a person, how a password is checked by binding, and how group membership (including nested groups) is found.
> - How Keycloak 26.8.2 federates the directory read-only: users and groups come from LDAP at login time, passwords are verified by an LDAP bind and never copied, and the ID token carries the directory's groups.
> - What changes in the directory reach Keycloak immediately (a new group, a deleted person) and why.
> - How to move the directory's users into Ory Kratos v26.2.0 with the password migration hook, and why the hook must find the person by the stable ID Kratos stored at sync time (`entryUUID` in `external_id`), never by the email the person typed.
> - The account takeover that the typed-email version allows after an ordinary address change, captured side by side with the fixed version.

## Objective

Example Corp has an LDAP (Lightweight Directory Access Protocol) directory: the classic enterprise phone book of people, groups and service accounts, which many internal apps check passwords against. In this lab Ravi, the administrator, first explores the directory the way an integrating application does. Then he connects it to Keycloak, the common pattern when an organisation wants OIDC (OpenID Connect) for its apps but keeps the directory as the source of truth. Finally he migrates the directory's users into Kratos without ever seeing their passwords, and meets the bug that makes most homegrown migration hooks dangerous.

The chapters behind each part: [[02 - The LDAP Data Model]] to [[05 - Groups and Membership]] for part A, [[09 - Sync vs Federation vs Authenticating Against LDAP]] for parts B and C.

> [!warning] Lab configuration
> The directory is reached over plain LDAP on loopback, so every bind password crosses the wire unencrypted; production directories must use LDAPS or StartTLS ([[04 - Binds, LDAPS and StartTLS]]). The Keycloak admin password, the service-account passwords and the hook key are lab values. Kratos runs with `--dev` and an in-memory database, and its admin API is open on `127.0.0.1`.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Kratos v26.2.0 binary from `demos/build-ory.sh`, Go 1.27, Python 3, curl, jq, Java 21 for Keycloak, and Docker or rootless Podman.
- The OpenLDAP image from `demos/03-protocols/06-00-openldap/` (Debian trixie with `slapd 2.6.10+dfsg-1`, seeded with Example Corp's people and groups). `run.sh` builds it with that folder's `lib.sh` on first use. Demo passwords are `<uid>-secret`.
- Keycloak 26.8.2 as the upstream distribution, downloaded and checksum-verified by `keycloak.sh` on first use (the same pinned download as in [[Lab 12 - Federating GitHub and Keycloak via OIDC]]); set `KC_HOME` to reuse a copy.
- Podman users: `export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock`.
- Ports 24060 and 24070 to 24082 free on `127.0.0.1`.
- Reading: [[01 - What a Directory Is]], [[03 - LDAP Operations and Search Filters]], [[09 - Sync vs Federation vs Authenticating Against LDAP]].

All files are in `demos/06-labs/lab-14-openldap/`.

## Architecture

```mermaid
flowchart LR
    subgraph LDAP["OpenLDAP 2.6.10 container, 127.0.0.1:24060"]
        People["ou=people: asha, ravi, kabir, meera, priya, mallory"]
        Groups["ou=groups: engineering, it-admins, all-staff, vpn-users ..."]
        Svc["ou=services: svc-app (search), svc-sync (read for sync)"]
    end
    Ravi["Ravi: ldapsearch, ldapwhoami, ldapmodify (part A, changes)"]
    subgraph KC["Keycloak 26.8.2 localhost:24070, realm corp (part B)"]
        Fed["user federation: READ_ONLY, bind as svc-app"]
        Client["OIDC client lab14-app: groups claim"]
    end
    Browser["kc_login.py: a browser for Asha and Mallory"]
    subgraph K["Kratos v26.2.0 127.0.0.1:24080, admin 24081 (part C)"]
        MH["password method with migrate_hook"]
    end
    Bridge["bridge: sync (as svc-sync) and hook 127.0.0.1:24082 (as svc-app)"]
    API["curl: Kratos API login flows"]
    Ravi --> LDAP
    Fed -->|"search and bind"| LDAP
    Browser --> KC
    Bridge -->|"search, bind, read entryUUID"| LDAP
    Bridge -->|"POST /admin/identities"| K
    MH -->|"POST /migrate/by-id or /migrate/by-mail"| Bridge
    API --> K
```

Three ways of using one directory, as the sync chapter classifies them:

| Part | Pattern | Who checks the password | Who holds a copy of it |
|---|---|---|---|
| A | An app authenticates against LDAP directly (search, then bind) | The directory | Nobody else |
| B | Federation: Keycloak reads users and groups from LDAP when needed | The directory, through Keycloak's bind | Nobody else |
| C | Migration: Kratos takes over, using the directory once per user | The directory on the first login, Kratos afterwards | Kratos (its own bcrypt hash) |

### Configuration decisions

| Setting | Value here | Default | Why | Chapter |
|---|---|---|---|---|
| Directory ACL | `userPassword`: `by self write by anonymous auth by * none`; everything else: `by users read by * none` | (from the image's `config.ldif`) | Anonymous clients may bind but not read people; bound accounts may read | [[08 - LDAP Injection and Directory Security]] |
| Keycloak `editMode` | `READ_ONLY` | (required choice) | Keycloak never writes to the directory | [[09 - Sync vs Federation vs Authenticating Against LDAP]] |
| Keycloak `uuidLDAPAttribute` | `entryUUID` | `entryUUID` for "other" vendors | The link between a Keycloak user and an entry survives renames | [[02 - The LDAP Data Model]] |
| Keycloak `cachePolicy` | `NO_CACHE` | `DEFAULT` | Directory changes show at the next login (part B, step B3) | [[09 - Sync vs Federation vs Authenticating Against LDAP]] |
| Keycloak `trustEmail` | `true` | `false` | The directory's `mail` is administrator-maintained, so Keycloak reports `email_verified: true`; a trust decision you must be able to defend | [[Lab 12 - Federating GitHub and Keycloak via OIDC]] |
| Keycloak group mapper | `groupOfNames`, `member` DNs, `preserve.group.inheritance: false` | inheritance on | Flat groups; shows that nested membership is not expanded | [[05 - Groups and Membership]] |
| Kratos `migrate_hook.config.body` | `hooks/migrate.jsonnet` (sends `external_id`) | unset: Kratos sends only `identifier` and `password` | The hook can then find the right directory entry | this lab, part C |
| Kratos identities | `external_id` = `entryUUID`, `use_password_migration_hook: true` | (created by the sync) | Stable key; no hash until the first login | [[10 - Admin APIs and Identity Management]] |
| Kratos `hashers` | bcrypt, cost 12 | bcrypt, cost 12 | The hash Kratos stores after migration | [[05 - Passwords Done Right]] |

## Step 1: read the configuration

### The directory

The image (`demos/03-protocols/06-00-openldap/`) loads `config.ldif` and `seed.ldif` at start, so every start is a fresh directory with new `entryUUID` values. The parts that matter here:

```text
olcAccess: {0}to attrs=userPassword by self write by anonymous auth by * none
olcAccess: {1}to * by users read by * none
```

```text
dn: uid=asha,ou=people,dc=example,dc=com
objectClass: inetOrgPerson
objectClass: posixAccount
uid: asha
cn: Asha Rao
mail: asha@example.com
...
dn: cn=engineering,ou=groups,dc=example,dc=com
objectClass: groupOfNames
cn: engineering
member: uid=asha,ou=people,dc=example,dc=com
member: uid=kabir,ou=people,dc=example,dc=com

dn: cn=all-staff,ou=groups,dc=example,dc=com
objectClass: groupOfNames
cn: all-staff
member: cn=engineering,ou=groups,dc=example,dc=com
...
dn: cn=vpn-users,ou=groups,dc=example,dc=com
objectClass: groupOfNames
cn: vpn-users
member: cn=all-staff,ou=groups,dc=example,dc=com
member: cn=contractors,ou=groups,dc=example,dc=com
```

### Keycloak's LDAP federation

`keycloak_setup.py` creates realm `corp`, a user federation provider and a group mapper as Keycloak components, and one OIDC client. The provider:

```python
ldap = {
    "name": "example-corp-ldap", "providerId": "ldap", "providerType": "org.keycloak.storage.UserStorageProvider",
    "config": {k: [v] for k, v in {
        "enabled": "true", "vendor": "other", "connectionUrl": LDAP_URL, "authType": "simple",
        "bindDn": "cn=svc-app,ou=services,dc=example,dc=com", "bindCredential": "svc-app-secret",
        "usersDn": "ou=people,dc=example,dc=com", "searchScope": "1", "userObjectClasses": "inetOrgPerson",
        "usernameLDAPAttribute": "uid", "rdnLDAPAttribute": "uid", "uuidLDAPAttribute": "entryUUID",
        "editMode": "READ_ONLY", "importEnabled": "true", "syncRegistrations": "false", "trustEmail": "true",
        "pagination": "true", "startTls": "false", "useTruststoreSpi": "never", "cachePolicy": "NO_CACHE",
    }.items()},
}
```

The group mapper:

```python
"config": {k: [v] for k, v in {
    "groups.dn": "ou=groups,dc=example,dc=com", "group.name.ldap.attribute": "cn", "group.object.classes": "groupOfNames",
    "preserve.group.inheritance": "false", "membership.ldap.attribute": "member", "membership.attribute.type": "DN",
    "membership.user.ldap.attribute": "uid", "mode": "READ_ONLY",
    "user.roles.retrieve.strategy": "LOAD_GROUPS_BY_MEMBER_ATTRIBUTE", "ignore.missing.groups": "false",
    "drop.non.existing.groups.during.sync": "false",
}.items()},
```

And the client `lab14-app`: confidential, standard flow only, PKCE `S256` required, redirect URI `http://127.0.0.1:24079/callback` (nothing listens there; the script reads the code from the redirect), and an `oidc-group-membership-mapper` that puts the group names into a `groups` claim of the ID token.

`kc_login.py` plays Asha's browser: it starts an authorization request with PKCE, posts the username and password into Keycloak's login form, takes the code from the redirect, redeems it, and prints the ID token's claims. If Keycloak shows the login page again, it prints the page's error text.

### Kratos and the migration hook

`kratos.yml`:

```yaml
version: v26.2.0

dsn: memory

serve:
  public:
    base_url: http://127.0.0.1:24080/
    host: 127.0.0.1
    port: 24080
  admin:
    base_url: http://127.0.0.1:24081/
    host: 127.0.0.1
    port: 24081

identity:
  default_schema_id: employee
  schemas:
    - id: employee
      url: file://./identity.schema.json

selfservice:
  default_browser_return_url: http://127.0.0.1:24089/
  methods:
    password:
      enabled: true
      config:
        haveibeenpwned_enabled: false
        migrate_hook:
          enabled: true
          config:
            url: http://127.0.0.1:24082/migrate/by-id
            method: POST
            body: file://./hooks/migrate.jsonnet
            auth:
              type: api_key
              config:
                name: X-Hook-Key
                value: lab14-hook-key
                in: header
  flows:
    login:
      ui_url: http://127.0.0.1:24089/login

hashers:
  algorithm: bcrypt
  bcrypt:
    cost: 12

secrets:
  cookie:
    - lab14-cookie-secret-change-me-0123

log:
  level: info
  format: json
```

`by-mail.yml` is an overlay for the comparison run; Kratos merges several `-c` files, so only the URL changes:

```yaml
selfservice:
  methods:
    password:
      config:
        migrate_hook:
          config:
            url: http://127.0.0.1:24082/migrate/by-mail
```

`identity.schema.json` makes `email` the password identifier and keeps the directory's `uid` as `username`:

```json
{
  "$id": "https://auth.example.com/schemas/employee.schema.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Employee",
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

The decisive file is the hook body, `hooks/migrate.jsonnet`:

```jsonnet
// Body of the password migration hook. Without a body template Kratos sends only {identifier, password}.
// With one, the context also holds the identity Kratos resolved from the identifier, including external_id.
function(ctx) {
  identifier: ctx.identifier,
  password: ctx.password,
  external_id: ctx.identity.external_id,
}
```

Why it is needed comes straight from the v26.2.0 source. In `selfservice/strategy/password/login.go`, Kratos first finds the identity by the typed identifier (`FindByCredentialsIdentifier`), and only if that identity's password credential has `use_password_migration_hook` does it call the hook with `Identifier`, `Password` and `Identity`. In `selfservice/hook/password_migration_hook.go`, the `Identity` field is tagged `json:"-"`, so when `body` is not configured the hook receives only `{"identifier": …, "password": …}`. When `body` is configured, Kratos renders it with a context that contains `identity` (the full identity, `external_id` included), `identifier` and `password`. The hook answers `200` with `{"status":"password_match"}` to accept, or `403` to refuse; any other status becomes an error for the user.

`bridge/main.go` has two parts. `sync` binds as `svc-sync`, reads every person and creates a Kratos identity with `external_id` set to the entry's `entryUUID` and no password, only `use_password_migration_hook: true`. `hook` serves the migration hook on two paths that differ only in how they find the directory entry:

```go
filter := "(mail=" + ldap.EscapeFilter(in.Identifier) + ")"          // /migrate/by-mail: what the person typed
if byID {
	if in.ExternalID == "" {
		log.Printf("hook %s: no external_id -> 403", r.URL.Path)
		w.WriteHeader(http.StatusForbidden)
		return
	}
	filter = "(entryUUID=" + ldap.EscapeFilter(in.ExternalID) + ")" // /migrate/by-id: what Kratos stored at sync
}
e, err := verify(filter, in.Password)                               // search as svc-app, require one entry, bind as its DN
```

Both escape their input ([[08 - LDAP Injection and Directory Security]]), require exactly one match, and refuse empty passwords before binding.

Predict before running: after Ravi gives Asha's old address to someone else, which path lets that person into Asha's Kratos account?

## Step 2: run it

```bash
cd demos/06-labs/lab-14-openldap
./run.sh
```

`run.sh` starts the directory, runs part A with the OpenLDAP tools inside the container, starts Keycloak for part B, then runs part C twice, each time with a freshly loaded directory and a fresh in-memory Kratos: first with the hook resolving by typed email, then by `entryUUID`. In both runs Ravi makes the same two directory changes before anyone logs in to Kratos: Asha's address becomes `asha.rao@example.com` (she changed her name, or the company changed its address format), and the freed address `asha@example.com` goes to a new hire, Aarav. Reassigning a freed address is ordinary practice in many companies.

Output (OpenLDAP 2.6.10 container image, Keycloak 26.8.2 distribution on OpenJDK 21.0.11, Kratos built from the v26.2.0 tag, Go 1.27.4 with `github.com/go-ldap/ldap/v3` v3.4.15, Python 3.13, Podman 5.4.2; captured 2026-12-03; also `output.txt` in the demo folder):

```text
OpenLDAP slapd 2.6.10, Kratos v26.2.0 (built from the tag), Keycloak 26.8.2

######## Part A: binds, searches and groups (OpenLDAP client tools inside the container)
== A1. Anonymous: the root DSE answers, the people branch does not
    dn:
    namingContexts: dc=example,dc=com
    supportedLDAPVersion: 3
  anonymous search for uid=asha:
    No such object (32)
== A2. The app's service account finds Asha by mail (search), with her stable ID
    dn: uid=asha,ou=people,dc=example,dc=com
    uid: asha
    cn: Asha Rao
    mail: asha@example.com
    entryUUID: 2d106c78-8382-1041-96cd-610559b49b73
== A3. Asha's password is checked by binding as her DN
  right password: dn:uid=asha,ou=people,dc=example,dc=com
  wrong password: ldap_bind: Invalid credentials (49)
  empty password: ldap_bind: Server is unwilling to perform (53) 	additional info: unauthenticated bind (DN with no password) disallowed 
== A4. Groups: direct membership, then the groups that contain those groups
  groups with member=uid=asha:
    dn: cn=engineering,ou=groups,dc=example,dc=com
    cn: engineering
  groups with member=cn=engineering:
    dn: cn=all-staff,ou=groups,dc=example,dc=com
    cn: all-staff
  groups with member=cn=all-staff:
    dn: cn=vpn-users,ou=groups,dc=example,dc=com
    cn: vpn-users

######## Part B: Keycloak federates the directory (READ_ONLY, no password copies)
  realm corp -> 201
  user federation provider example-corp-ldap (READ_ONLY, bind as svc-app, UUID attribute entryUUID) -> 201
  LDAP group mapper (groupOfNames under ou=groups, member attribute, no inheritance) -> 201
  client lab14-app (confidential, PKCE S256, groups claim in the ID token) -> 201
== B1. Asha signs in to an OIDC client of realm corp with her directory password
  asha: signed in; ID token sub=cf0413fc... preferred_username=asha email=asha@example.com email_verified=True groups=['engineering']
  asha: Keycloak answered 200, login page says: Invalid username or password.
== B2. What Keycloak keeps about Asha
  user asha: federationLink set=True LDAP_ID=2d106c78-8382-1041-96cd-610559b49b73 LDAP_ENTRY_DN=uid=asha,ou=people,dc=example,dc=com
  credentials: [{'type': 'password', 'createdDate': -1, 'federationLink': 'YDB6_mKNRQ2kijVpSv-kUA'}] ; groups: ['engineering']
  (the entryUUID from A2, for comparison: 2d106c78-8382-1041-96cd-610559b49b73)
== B3. Ravi adds Asha to it-admins and removes Mallory from the directory
  mallory: signed in; ID token sub=aa7cd2f9... preferred_username=mallory email=mallory@example.com email_verified=True groups=['contractors']
  asha: signed in; ID token sub=cf0413fc... preferred_username=asha email=asha@example.com email_verified=True groups=['engineering', 'it-admins']
  mallory: Keycloak answered 200, login page says: Invalid username or password.

######## Part C: migrating the directory's users into Kratos with the password migration hook

== C (by-mail). Fresh directory and Kratos; the migration hook resolves the person by the typed email
  1. sync (as svc-sync): one identity per person, keyed by entryUUID, no password hash yet
  created asha     asha@example.com     external_id=3bca81cc-8382-1041-9162-97bc61069aa1 -> 201
  created ravi     ravi@example.com     external_id=3bca835c-8382-1041-9163-97bc61069aa1 -> 201
  2. Ravi renames Asha's address to asha.rao@example.com and gives asha@example.com to a new hire, Aarav
  3. Both of them try Kratos with the address they know, before the next sync
  Aarav types asha@example.com: session for identity username=asha external_id=3bca81cc...
  Asha types asha@example.com: refused: The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.
     hook /migrate/by-mail: typed=asha@example.com lookup (mail=asha@example.com) -> bind as uid=aarav,ou=people,dc=example,dc=com OK -> 200 password_match

== C (by-id). Fresh directory and Kratos; the migration hook resolves the person by entryUUID (external_id)
  1. sync (as svc-sync): one identity per person, keyed by entryUUID, no password hash yet
  created asha     asha@example.com     external_id=3d1b0b00-8382-1041-9366-bbe51c73ca3d -> 201
  created ravi     ravi@example.com     external_id=3d1b0c36-8382-1041-9367-bbe51c73ca3d -> 201
  2. Ravi renames Asha's address to asha.rao@example.com and gives asha@example.com to a new hire, Aarav
  3. Both of them try Kratos with the address they know, before the next sync
  Aarav types asha@example.com: refused: The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.
  Asha types asha@example.com: session for identity username=asha external_id=3d1b0b00...
     hook /migrate/by-id: typed=asha@example.com lookup (entryUUID=3d1b0b00-8382-1041-9...) -> 403 (LDAP Result Code 49 "Invalid Credentials": )
     hook /migrate/by-id: typed=asha@example.com lookup (entryUUID=3d1b0b00-8382-1041-9...) -> bind as uid=asha,ou=people,dc=example,dc=com OK -> 200 password_match
  4. Asha again: Kratos now has her bcrypt hash and does not call the hook
  Asha types asha@example.com: session for identity username=asha external_id=3d1b0b00...
     hook calls: 0
     stored: $2a$12$... use_password_migration_hook=false
```

The sync printed one line per person; the script shows Asha's and Ravi's. A second run (`output.2.txt`) printed the same lines apart from random values: every `entryUUID` (generated when the seed is loaded, so different in each of the three directory starts), Keycloak's user IDs (`sub`) and its internal component ID in `federationLink`.

## Reading the output

### Part A: what an integrating application sees

**A1, anonymous.** The root DSE (the server's self-description at the empty DN) answers anyone: one naming context, `dc=example,dc=com`, and LDAP version 3. The same anonymous client searching for Asha got `No such object (32)`: the ACL gives anonymous clients nothing under the suffix, so the server does not even admit the branch exists. An app that "just searches anonymously" works only on directories configured carelessly.

**A2, search as the service account.** `svc-app` found exactly one entry for `(mail=asha@example.com)` and could read `entryUUID`, an operational attribute that appears only when asked for by name. That value is the entry's stable identity (RFC 4530): the DN `uid=asha,ou=people,…` would change if Asha's `uid` were renamed or her entry moved, and `mail` changes whenever her address does. Note it; it returns in B2 and in part C.

**A3, bind.** A password is checked by binding as the person's DN: success returns her DN (`ldapwhoami`), a wrong password returns result code 49, `Invalid credentials`. The empty password is the interesting one. A simple bind with a DN and an empty password is not a failed login but an "unauthenticated bind", which RFC 4513 §5.1.2 defines as producing an anonymous session ([[04 - Binds, LDAPS and StartTLS]]). OpenLDAP refuses it by default (`unwilling to perform (53)`, "unauthenticated bind (DN with no password) disallowed"), but a directory that allows it, or a client library that reports "bind returned no error" as success, turns an empty password into a login. That is why the bridge rejects empty passwords before it binds.

**A4, groups.** Asha is a direct member of `engineering` only. `engineering` is a member of `all-staff`, which is a member of `vpn-users`. Answering "may Asha use the VPN?" therefore takes three searches (or a server-side feature such as the `memberOf` overlay or a matching rule for nested groups); a client that asks only for direct membership says no ([[05 - Groups and Membership]]).

### Part B: Keycloak federation

**B1.** Asha signed in to `lab14-app` with her directory password. Keycloak looked her up in LDAP as `svc-app`, verified the password by binding as her DN, imported a local user record linked to the entry, and issued an ID token with `preferred_username=asha`, her directory email, `email_verified: true` (because `trustEmail` is on) and `groups=['engineering']`. Only the direct group appears: with `preserve.group.inheritance: false`, Keycloak treats LDAP groups as flat, so `all-staff` and `vpn-users` do not show up for her, the same blind spot as A4. A wrong password produced Keycloak's generic "Invalid username or password."

**B2.** The imported user carries `LDAP_ID`, which is the `entryUUID` from A2 (the script prints both), and `LDAP_ENTRY_DN`. The only credential is `password` with `createdDate: -1` and a `federationLink`: a placeholder that points at the LDAP provider, not a stored hash. Keycloak never received a password it could keep, because in `READ_ONLY` mode it can only check one.

**B3.** Ravi added Asha to `it-admins` and deleted Mallory's entry. At the next login, Asha's ID token listed `it-admins`, and Mallory, who had signed in a moment earlier, was refused with the same generic message. Both took effect at once because the provider runs with `cachePolicy: NO_CACHE`: Keycloak asks the directory at every login. With the default cache policy, Keycloak may keep serving cached user data for a while (extension exercise 2). Two operational notes:

- Deleting Mallory's entry did not remove the `member: uid=mallory,…` value from `cn=contractors` in this directory (the image loads OpenLDAP's `refint` module but configures no referential integrity overlay), so that group now holds a dangling DN. `groupOfNames` must keep at least one `member`, so emptying a group needs care too.
- The run shows only that Mallory's next login failed. It did not test her existing Keycloak session, and tokens already issued to her are signed JWTs that stay valid until they expire whatever happens in the directory. Offboarding has to end sessions and revoke tokens as well ([[06 - Offboarding Done Completely]]).

### Part C: migration, and the hook that hands Asha's account to Aarav

The two runs differ only in the hook's lookup. The sync, the directory changes and the logins are identical.

**By typed email.** Aarav typed `asha@example.com` and his own password. Kratos found the identity with that identifier, which is still Asha's (the sync has not run since the change), saw `use_password_migration_hook`, and called the hook. The hook searched `(mail=asha@example.com)`, which now matches Aarav's entry, bound as `uid=aarav` with Aarav's password, and answered `password_match`. Kratos then did exactly what the contract says: it hashed the password it was given, stored it on Asha's identity, and issued a session. Aarav is now logged in as Asha (`username=asha`, her `external_id`), and Asha's account has Aarav's password. When Asha tried her own password a moment later, Kratos compared it with the stored hash, not with the directory, and refused her. Nothing in Kratos's or the hook's logs looks like an error.

**By `entryUUID`.** Aarav typed the same address and password. Kratos called the hook with Asha's identity's `external_id`; the hook found Asha's entry by `entryUUID` (whatever its `mail` is now), and the bind as `uid=asha` with Aarav's password failed with result code 49, so the hook answered `403` and Kratos refused Aarav. Asha typed the address Kratos knows her by and her directory password; the same lookup found her entry, the bind succeeded, and she got a session on her own identity. On her next login Kratos did not call the hook at all (`hook calls: 0`): it had stored its own bcrypt hash (`$2a$12$…`) and cleared `use_password_migration_hook`.

The general rule: once Kratos has decided *which identity* is logging in, the hook must verify the password *of that identity*, located by a key that cannot be reassigned. The typed identifier only told Kratos where to look; anything else it identifies in another system may belong to someone else by now. The same reasoning applies to Active Directory with `objectGUID` ([[05 - Identity Resolution]]).

What the fixed version still leaves to you:

- After the next sync, Asha's Kratos email should become `asha.rao@example.com` and Aarav should get his own identity. The sync must update traits by `external_id`, and it must not let Aarav's new identity collide with an address Kratos still holds for Asha (order the updates, or the create fails on the duplicate identifier).
- The hook receives every migrating user's password in clear text in the request body. Keep it on a private network with TLS, authenticate Kratos's calls (here an API key header), and never log the body.
- Migration is a one-way door: after the first login, a password change in the directory no longer reaches Kratos ([[09 - Sync vs Federation vs Authenticating Against LDAP]] showed the divergence).

## Expected browser behaviour

Part B has a browser-visible half. `run.sh` stops Keycloak right after part B and removes the directory at exit (`KEEP=1` keeps only its temporary directory), so start the directory and Keycloak by hand with the same commands (`ldap_start` from `lib.sh`, `kc_start` from `keycloak.sh`, then `keycloak_setup.py`), and open Keycloak's account console for realm `corp` in a fresh profile:

```bash
google-chrome --user-data-dir="$(mktemp -d)" http://localhost:24070/realms/corp/account
```

- Keycloak's login page for realm `corp` appears. Sign in as `asha` / `asha-secret`: the account console shows her name and email, read from the directory.
- Try `asha` with a wrong password: "Invalid username or password.", the same text the script printed.
- In the admin console (`http://localhost:24070/admin/`, `admin` / `admin-demo-only`), realm `corp`, **User federation** shows `example-corp-ldap`; **Users**, `asha`, **Attributes** shows `LDAP_ID` and `LDAP_ENTRY_DN`; **Groups** shows `engineering` (and `it-admins` after B3); **Credentials** lists the federated password entry from B2, not a stored hash.
- Part C has no browser half in this lab: the logins use Kratos's API flows. A browser login through a Kratos UI calls the same hook in the same way ([[Lab 07 - Kratos End to End]] shows the browser flows).

## How to verify success

- [ ] `./run.sh` matches the captured output apart from the random values listed above.
- [ ] A3 shows `Invalid credentials (49)` for the wrong password and `unwilling to perform (53)` for the empty one.
- [ ] B2's `LDAP_ID` equals the `entryUUID` printed in A2 of the same run.
- [ ] B3 shows `it-admins` in Asha's second token and Mallory refused after her entry was deleted.
- [ ] Part C (by-mail) shows Aarav with a session for `username=asha`; part C (by-id) shows Aarav refused, Asha accepted, and zero hook calls on her second login.
- [ ] You can explain why Kratos sends `external_id` only when `migrate_hook.config.body` is set.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `slapd did not start` | The image failed to build or the port is taken | `docker logs u35-lab14-ldap`; free port 24060; rebuild with `lib.sh`'s `ldap_build` |
| `No such object (32)` for a search you expected to work | Bound anonymously, or as an account the ACL does not allow to read | Bind as `svc-app`; check `olcAccess` |
| `Invalid credentials (49)` for the right password | Wrong DN (typo, wrong OU) rather than wrong password; LDAP does not say which | Search for the DN first, then bind with it ([[05 - Debugging LDAP Binds and Searches]]) |
| `ldap_modify: Object class violation (65) ... requires attribute 'member'` | Removing the last `member` of a `groupOfNames` | Keep a placeholder member, or use a group class that allows empty groups |
| Every federated login fails and Keycloak's log shows LDAP connection or bind errors | Keycloak cannot reach `ldap://127.0.0.1:24060`, or the bind DN or password is wrong | Test with `ldapwhoami` using the same DN and password; the admin console's provider page also has connection and authentication tests |
| Keycloak users have no groups | Group mapper `groups.dn`, object class or membership attribute does not match the directory | Compare with an `ldapsearch` of one group |
| Keycloak still shows a deleted user or old groups | Default cache policy | `NO_CACHE` for the lab; in production decide on a cache lifetime, and end sessions when offboarding |
| Kratos error "Password migration hook is not enabled but password migration is requested." | Identities have `use_password_migration_hook` but `migrate_hook.enabled` is false | Enable the hook |
| Kratos answers `502` "A third-party upstream service responded improperly" (or "could not be reached") | The hook returned a status other than 200 or 403 (or Kratos could not connect to it) | Return 200 or 403 only; see `password_migration_hook.go` |
| The right directory password is refused as "The provided credentials are invalid" and the hook log shows success | The hook answered 200 without the exact body `{"status":"password_match"}`; Kratos treats that as a wrong password | Return exactly that body |
| Every by-id login is refused and the hook log shows `no external_id -> 403` | `body` is not configured (Kratos then sends only identifier and password), or the sync did not set `external_id` | Configure `hooks/migrate.jsonnet`; check `GET /admin/identities/{id}` |

## Cleanup

`run.sh` stops Kratos, Keycloak and the hook, removes the directory container and deletes its temporary directory on exit (unless `KEEP=1`). After an interrupted run:

```bash
docker rm -f u35-lab14-ldap
pkill -f 'keycloak-26.8.2.*24070'; pkill -f 'tmp\..*/bridge hook'
rm -rf tmp.*
```

The image `iam-book/openldap:2.6.10` stays for the other directory demos.

## Extension exercises

1. **Nested groups in Keycloak.** Turn `preserve.group.inheritance` on and look at Asha's groups and the `groups` claim with `full.path: true`. Then compare with enabling OpenLDAP's `memberof` overlay ([[05 - Groups and Membership]]).
2. **Cache policy.** Set `cachePolicy` back to `DEFAULT` and repeat B3. Record how long Keycloak keeps serving the deleted user, and write the offboarding step that compensates.
3. **LDAPS.** Start the directory with certificates (the image's entrypoint enables `ldaps:///` when `/certs` is mounted, see `lib.sh`), point Keycloak at `ldaps://`, and capture the failure when the CA is not trusted.
4. **The sync after the rename.** Extend `bridge sync` to update traits by `external_id`, then run it after the directory change in part C. Make it handle the address that moved from Asha to Aarav without a duplicate-identifier error.
5. **Hash import instead of the hook.** Import the `{SSHA}` hashes for one user as [[09 - Sync vs Federation vs Authenticating Against LDAP]] did, and list what the sync account must be allowed to read for that to work.
6. **Injection.** Remove `ldap.EscapeFilter` from the by-mail path and log in with the identifier `*)(uid=*`. What does the hook search for? ([[08 - LDAP Injection and Directory Security]].)

## Key takeaways

- An application checks a directory password by searching for the person as a service account and binding as their DN; it must reject empty passwords itself, because an empty-password bind is an anonymous login by definition.
- The directory's stable identity is `entryUUID` (`objectGUID` in Active Directory). DNs and email addresses change and get reassigned.
- Keycloak's `READ_ONLY` federation verifies passwords by binding and never stores them; with `NO_CACHE`, directory changes apply at the next login, but existing sessions live on.
- Groups from LDAP are only as deep as your query: nested membership needs an explicit expansion.
- Kratos's password migration hook is told which identity is logging in only if you configure a `body`; then the hook can and must verify the password of that identity, found by `external_id`.
- A hook that resolves by the typed email hands an account to whoever owns that address in the directory today: after a routine address reassignment, Aarav became Asha.

## Common misconceptions

- **"Anonymous search is how apps find users."** Not on a directory with sane ACLs (A1).
- **"A bind with no error means the password was right."** An empty password produces an unauthenticated (anonymous) bind on servers that allow it (A3).
- **"LDAP groups tell you everything a user is in."** Only direct membership unless something expands nesting (A4, B1).
- **"Keycloak's LDAP federation copies passwords."** It stores a federation link, not a hash (B2).
- **"The migration hook just needs to check the password the user typed against the directory."** It must check it against the right entry, and the typed email may point at the wrong one (part C).
- **"After migration, the directory is still in charge of passwords."** Kratos stops asking after the first successful login (C, by-id step 4).

## Self-check questions

1. Why did the anonymous search for Asha return `No such object` rather than an empty result or an error about permissions?
2. Which value links Keycloak's imported user to the directory entry, and why is it better than the DN?
3. Asha is in `engineering`, which is in `all-staff`, which is in `vpn-users`. What did her ID token's `groups` claim contain, and why?
4. Why did Mallory's deletion stop her next login immediately, and what did it not stop?
5. In the by-mail run, which directory entry did the hook bind as when Aarav typed `asha@example.com`, and which Kratos identity received the session?
6. What does Kratos send to the migration hook without a `body` template, and why is that not enough for the by-id strategy?
7. After the fixed hook accepted Asha once, why would a password change in the directory no longer affect her Kratos login?

> [!success]- Answers
> 1. The ACL grants anonymous clients nothing below `dc=example,dc=com`, and OpenLDAP answers as if the base entry did not exist, so the client learns nothing about what is there.
> 2. `LDAP_ID`, which holds the entry's `entryUUID`. The DN changes on a rename or move; `entryUUID` never changes for the life of the entry.
> 3. Only `engineering`. The group mapper runs with inheritance off and loads groups whose `member` contains her DN, so groups reached through other groups are not included.
> 4. The federation provider runs with `NO_CACHE`, so Keycloak looked her up in the directory at login and found nothing. The deletion does not revoke tokens already issued (they are valid until they expire), and the run did not show it ending her existing Keycloak session.
> 5. `uid=aarav,ou=people,…`, because his entry now has `mail: asha@example.com`. The session was for Asha's identity (`username=asha`, her `external_id`), and Kratos stored Aarav's password as her hash.
> 6. Only `identifier` and `password` (the `Identity` field is not serialised). The by-id hook needs `external_id`, which is available only in the template context, so the `body` template must send it.
> 7. Migration replaces the hook flag with Kratos's own bcrypt hash; from then on Kratos compares passwords locally and never calls the hook or the directory for that identity.

## Exercises

1. Write the `ldapsearch` command that answers "is Asha allowed on the VPN?" in one request, using OpenLDAP's nested-group features or a server-side overlay, and state which you would rely on in production.
2. Draw the sequence of the by-mail takeover (Aarav, Kratos, hook, directory) and mark the one line of code that should have used a different key.
3. Write the migration runbook for Example Corp: sync, hook rollout, monitoring of hook calls, the cut-off date after which unmigrated users must reset their password, and how to switch the directory off.
4. List every account and secret this lab uses (`svc-app`, `svc-sync`, `cn=admin`, the hook key, Keycloak's bind credential) and the minimum directory rights each needs.

## What changed in your mental model?

Before: LDAP is a database of users and the password check is "bind and see". After: the directory is an authority with its own rules (ACLs, anonymous and unauthenticated binds, nested groups) and its own identity (the `entryUUID`), and every system that borrows from it must keep a stable link to that identity. Email addresses are labels that move between people. Federation keeps the directory in charge and inherits its freshness; migration hands authority over to Kratos one login at a time, and the hand-over is only safe if each step verifies the right person.

## Can you explain this to a teammate?

A teammate wrote the migration hook "the obvious way": search the directory by the email the user typed, then bind. Using part C of the output, explain in two minutes how a normal HR process (renaming an employee and reusing her old address) turned that into an account takeover, and what the two-line fix is.

## Red-team this design

> A company moves 5,000 employees from OpenLDAP to Kratos. The sync runs nightly and keys identities by `mail`. The migration hook binds anonymously, searches `(mail=<typed>)` without escaping, and treats "bind returned no error" as success. It logs each request body for debugging. Keycloak keeps federating the same directory for older apps with the default cache policy, and offboarding is "delete the LDAP entry".

What can go wrong?

> [!success]- Discussion
> - **Sync keyed by `mail`:** renames create duplicates and reassigned addresses attach a new hire to a leaver's identity. Key by `entryUUID` in `external_id`.
> - **Hook searching by typed email:** the takeover from part C, every time an address moves. Send `external_id` in the hook body and look up by `entryUUID`.
> - **Unescaped filter:** `*` or `)(…` in the identifier changes the search ([[08 - LDAP Injection and Directory Security]]); with "first match wins" it can pick any entry.
> - **"No error" as success:** an empty password is an unauthenticated bind, which a permissive directory accepts as an anonymous login. Kratos's own login form refuses empty passwords before calling the hook (captured in [[09 - Sync vs Federation vs Authenticating Against LDAP]]), but the same hook code reused by another caller would accept them. Reject empty passwords in the hook and require an authenticated bind.
> - **Anonymous search:** works only if the directory leaks its people to anyone; use a least-privilege service account.
> - **Logging request bodies:** the log becomes a list of clear-text passwords for every migrated user.
> - **Offboarding by deletion with cached federation:** Keycloak may keep serving the user, and neither Keycloak sessions nor Kratos sessions end. Disable in the directory, revoke sessions in Kratos (`DELETE /admin/identities/{id}/sessions`) and Keycloak, then delete ([[06 - Offboarding Done Completely]]).

## Common interview and system-design question

*"We are replacing an LDAP-backed login with a modern identity provider without forcing password resets. How?"* A strong answer compares the three paths (keep authenticating against LDAP, federate, migrate), and for migration describes a sync keyed by the directory's immutable ID (`entryUUID` or `objectGUID`), identities created without hashes and flagged for just-in-time migration, a hook that verifies the password of the identity the IdP already resolved (by that immutable ID, with escaped filters, least-privilege binds over TLS, empty-password rejection and no body logging), monitoring of hook calls as a migration progress metric, a cut-off with forced reset for stragglers, and a plan for which system owns password changes during and after the transition. Strong candidates mention address reassignment as the classic failure, and that importing hashes instead requires reading `userPassword`, the most sensitive attribute in the directory ([[09 - Sync vs Federation vs Authenticating Against LDAP]], [[10 - Threat Model - LDAP-Connected Enterprises]]).

## What to build next

Do [[Lab 15 - SCIM Provisioning]], which replaces the nightly LDAP sync with a push-based standard: the identity source tells your system about joiners, movers and leavers as they happen. For the threats around directories, read [[10 - Threat Model - LDAP-Connected Enterprises]].

**Next:** [[Lab 15 - SCIM Provisioning]]
