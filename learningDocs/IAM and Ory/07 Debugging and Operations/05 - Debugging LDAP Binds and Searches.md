#iam-ory #ops #kratos

# Debugging LDAP binds and searches

> [!abstract] What you will learn
> - The four LDAP operations behind an application's "log in with your directory password" and the point where each one fails.
> - How to read an OpenLDAP `stats` log line by line: connections and operation numbers, bind methods, search base, scope and filter, result tags, error codes and entry counts.
> - Why LDAP errors hide information on purpose (49 for a wrong password and for a DN that does not exist, 32 for an entry you may not see), and which fields still tell you the truth: the DN the server received, `matchedDN`, `nentries`, and a `?` in the logged filter.
> - What an application should log so that "invalid username or password" stops being the only clue.
> - Reproducing an application's exact operation with `ldapsearch` and `ldapwhoami`, and asking OpenLDAP's own access-control engine with `slapacl` why an entry is invisible.
> - Seven runs of a real search-then-bind login against OpenLDAP 2.6.10, broken six ways, with the application's log next to the server's log for each.

## The problem

Every LDAP (Lightweight Directory Access Protocol) login failure looks the same to the user: "invalid username or password". Behind that one message sit at least six different faults: the application's own directory account is broken, the user does not exist where the application looks, the filter asks for attributes the directory does not have, access control hides the user, the password is wrong, or the application's configuration is malformed. They have different owners (the application team, the directory team, the user) and different fixes.

LDAP gives you less to work with than HTTP. The protocol is binary (ASN.1 BER, Abstract Syntax Notation One with Basic Encoding Rules), it should run inside TLS, so a packet capture shows nothing useful ([[04 - Binds, LDAPS and StartTLS]]), and servers deliberately return vague errors so that they do not leak whether an account exists. Debugging therefore leans on three things: what the application logs about each operation, what the directory server logs about the same operation, and reproducing the operation by hand with the same identity. This chapter practises all three. The protocol itself is covered in [[03 - LDAP Operations and Search Filters]] and [[04 - Binds, LDAPS and StartTLS]]; injection and access control in [[08 - LDAP Injection and Directory Security]].

## The anatomy of an LDAP login

```mermaid
sequenceDiagram
    participant A as app.example.com
    participant D as Directory (slapd)
    A->>D: 1. Bind as cn=svc-app with the service password
    D-->>A: 0 success, or 49 (wrong password OR no such DN)
    A->>D: 2. Search base ou=people, scope sub, filter (uid=asha), attributes 1.1
    D-->>A: entries + 0, or 32 with matchedDN (base missing or invisible), or 0 entries
    A->>D: 3. Bind as the DN found, with Asha's password
    D-->>A: 0, or 49 (wrong password, locked, expired)
    A->>D: 4. Bind again as cn=svc-app, then search ou=groups for (member=Asha's DN)
    D-->>A: groups
```

Each step answers a different question and fails for different reasons:

| Step | Question | Typical failures |
|---|---|---|
| 1. Service bind | Is the application's own account valid? | Stale password after a rotation, DN typo, account disabled or locked, TLS required (13) |
| 2. User search | Where is the user and what is their DN? | Wrong base (32), wrong scope, filter for attributes this directory does not have (0 entries), access control (32 or 0 entries), more than one match |
| 3. User bind | Is the password right? | Wrong password, lockout or expiry by password policy (49), empty password ([[04 - Binds, LDAPS and StartTLS]]) |
| 4. Groups | What may the user do? | Wrong group base or membership attribute, connection still bound as the user |

Two protocol rules matter for reading the logs. First, a bind resets the connection: "Upon receipt of a Bind request, the server immediately moves the session to an anonymous authorization state. If the Bind request is successful, the session is moved to the requested authentication state ... Otherwise, the session remains in an anonymous state" ([RFC 4513 §4](https://www.rfc-editor.org/rfc/rfc4513#section-4)). A failed user bind on a pooled connection leaves it anonymous, not bound as the service account. Second, errors are allowed to lie: the result-code descriptions "do not fully account for result code substitutions used to prevent unauthorized disclosures (such as substitution of noSuchObject for insufficientAccessRights, or invalidCredentials for insufficientAccessRights)" ([RFC 4511 Appendix A](https://www.rfc-editor.org/rfc/rfc4511#appendix-A)).

## Reading an OpenLDAP stats log

OpenLDAP's `stats` log level logs "connections/operations/results" ([OpenLDAP 2.6 Administrator's Guide, Table 5.1](https://www.openldap.org/doc/admin26/slapdconf2.html), read 2026-11-29). One login produces a dozen lines; each line carries `conn=` (the connection number, unique per server run) and `op=` (the operation number within that connection), which is how you follow one client through a busy log.

| Log fragment | Meaning |
|---|---|
| `conn=1001 fd=12 ACCEPT from IP=10.88.0.78:50946` | A new TCP connection and the client's address (behind a proxy or container network, the proxy's address) |
| `BIND dn="..." method=128` | A bind request and the DN exactly as the client sent it. `128` is `0x80`, the BER tag of the `simple` choice; `163` is `0xA3`, `sasl` ([RFC 4511 §4.2](https://www.rfc-editor.org/rfc/rfc4511#section-4.2)) |
| `BIND dn="..." mech=SIMPLE bind_ssf=0 ssf=0` | Logged only when the bind succeeds. `ssf` is the security strength factor of the connection: 0 means no TLS ([[04 - Binds, LDAPS and StartTLS]]) |
| `BIND anonymous mech=implicit` | The reset to anonymous at the start of a second bind on the same connection |
| `RESULT tag=97 err=49 text=` | The result. `tag=97` is `0x61`, a BindResponse (`[APPLICATION 1]`); `err` is the result code; `text` is the diagnostic message, often empty |
| `SRCH base="..." scope=2 deref=0 filter="..."` | A search: `scope` 0 base, 1 one level, 2 subtree ([RFC 4511 §4.5.1.2](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.2)), and the filter as the server parsed it |
| `SRCH attr=1.1` | Requested attributes; `1.1` means "no attributes, just DNs" |
| `SEARCH RESULT tag=101 err=0 nentries=1` | `tag=101` is `0x65`, SearchResultDone (`[APPLICATION 5]`); `nentries` is how many entries were returned |
| `EXT oid=1.3.6.1.4.1.4203.1.11.3` + `WHOAMI` | The "Who am I?" extended operation |
| `fd=12 closed (connection lost)` | The client dropped the TCP connection without an Unbind request |

> [!info] Standard versus implementation
> Result codes, tags, scopes and the meaning of `matchedDN` come from RFC 4511 and are the same on every server. The log format, `ssf`, the `?` marker for unknown filter attributes and `slapacl` are OpenLDAP's. Active Directory is more talkative in one place: a failed bind carries a Windows error code in the diagnostic message, such as `data 52e` (unknown user or wrong password) or `data 533` (account disabled), which you must not show to users ([[06 - Active Directory for IAM Engineers]]).

## Seeing it: one login, broken six ways

The demo starts the shared Example Corp directory from [[01 - What a Directory Is]] (`demos/03-protocols/06-00-openldap/`: OpenLDAP 2.6.10 on Debian trixie, built locally, with the access rules "users read everything except passwords, anonymous sees nothing") on `127.0.0.1:22720`. `ldaplogin` (Go 1.27.4, `github.com/go-ldap/ldap/v3` v3.4.15) is the LDAP half of an application's login: service bind, user search with an escaped username, user bind, "Who am I?", rebind as the service account, group search. Its configuration is taken from flags, so each scenario breaks one setting. It logs what you want your own integration to log: the operation, its parameters, the result code with its name, `matchedDN`, the server's diagnostic message, and an equivalent `ldapsearch` command line. After each run, `run.sh` prints the slapd log lines that the run produced, with timestamps, thread IDs and timings removed.

`main.go`:

```go
// Command ldaplogin is the LDAP part of an application's login: bind as the
// service account, search for the user, bind as the user, look up groups.
// It logs every step the way you want your own integration to log it: the
// operation, its parameters, the result code, the matched DN and the
// server's diagnostic message, plus an equivalent ldapsearch command line.
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/go-ldap/ldap/v3"
)

var scopes = map[string]int{"base": ldap.ScopeBaseObject, "one": ldap.ScopeSingleLevel, "sub": ldap.ScopeWholeSubtree}

func describe(err error) string {
	var le *ldap.Error
	if !errors.As(err, &le) {
		return "client error: " + err.Error()
	}
	diag := le.Err.Error()
	if diag == "" {
		diag = "(none)"
	}
	return fmt.Sprintf("result %d %s, matchedDN %q, diagnostic %q", le.ResultCode, ldap.LDAPResultCodeMap[le.ResultCode], le.MatchedDN, diag)
}

func main() {
	url := flag.String("url", "ldap://127.0.0.1:22720", "directory URL")
	bindDN := flag.String("bind-dn", "cn=svc-app,ou=services,dc=example,dc=com", "service account DN (empty: no bind)")
	bindPW := flag.String("bind-pw", "svc-app-secret", "service account password")
	base := flag.String("base", "ou=people,dc=example,dc=com", "user search base")
	scope := flag.String("scope", "sub", "user search scope: base, one, sub")
	tmpl := flag.String("filter", "(&(objectClass=inetOrgPerson)(uid=%s))", "user filter template, %s is the escaped username")
	groupBase := flag.String("group-base", "ou=groups,dc=example,dc=com", "group search base")
	user := flag.String("user", "asha", "username typed at the login form")
	password := flag.String("password", "asha-secret", "password typed at the login form")
	flag.Parse()
	say := func(f string, a ...any) { fmt.Printf("  [app] "+f+"\n", a...) }
	fail := func(f string, a ...any) { say("LOGIN FAILED: "+f, a...); os.Exit(0) }

	if *password == "" {
		fail("empty password refused before any bind")
	}
	conn, err := ldap.DialURL(*url)
	if err != nil {
		fail("connect %s: %v", *url, err)
	}
	defer conn.Close()

	if *bindDN == "" {
		say("no service account configured: searching anonymously")
	} else if err := conn.Bind(*bindDN, *bindPW); err != nil {
		fail("service bind as %q: %s", *bindDN, describe(err))
	} else {
		say("service bind as %q: ok", *bindDN)
	}

	filter := strings.ReplaceAll(*tmpl, "%s", ldap.EscapeFilter(*user))
	auth := "-x"
	if *bindDN != "" {
		auth = fmt.Sprintf("-x -D '%s' -w '<service password>'", *bindDN)
	}
	say("search base %q scope %s filter %s", *base, *scope, filter)
	say("  same as: ldapsearch %s -H %s -b '%s' -s %s '%s' 1.1", auth, *url, *base, *scope, filter)
	res, err := conn.Search(ldap.NewSearchRequest(*base, scopes[*scope], ldap.NeverDerefAliases, 2, 5, false,
		filter, []string{"1.1"}, nil))
	if err != nil {
		fail("user search: %s", describe(err))
	}
	switch len(res.Entries) {
	case 0:
		fail("user search returned 0 entries; the user sees \"invalid username or password\"")
	case 1:
	default:
		fail("user search returned %d entries; refusing an ambiguous login", len(res.Entries))
	}
	dn := res.Entries[0].DN
	say("user search: 1 entry, %s", dn)

	if err := conn.Bind(dn, *password); err != nil {
		fail("user bind as %q: %s", dn, describe(err))
	}
	say("user bind as %q: ok", dn)
	who, err := conn.WhoAmI(nil)
	if err == nil {
		say("server says the connection is now %q", who.AuthzID)
	}

	if *bindDN != "" {
		if err := conn.Bind(*bindDN, *bindPW); err != nil {
			fail("rebind as service account: %s", describe(err))
		}
	}
	gf := fmt.Sprintf("(&(objectClass=groupOfNames)(member=%s))", ldap.EscapeFilter(dn))
	gr, err := conn.Search(ldap.NewSearchRequest(*groupBase, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 0, 5, false,
		gf, []string{"cn"}, nil))
	if err != nil {
		fail("group search: %s", describe(err))
	}
	var groups []string
	for _, e := range gr.Entries {
		groups = append(groups, e.GetAttributeValue("cn"))
	}
	say("LOGIN OK as %s, groups %v", *user, groups)
}
```

> [!warning] Toy code
> The demo talks plain LDAP on loopback to keep the logs short. A real integration uses LDAPS or required StartTLS with certificate verification ([[04 - Binds, LDAPS and StartTLS]]), and never prints passwords: note that the `ldapsearch` hint prints a placeholder, not the service password.

`run.sh` (Docker, or the `docker` CLI on Podman's socket: Podman users run `export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock` first):

```bash
#!/usr/bin/env bash
# An application's LDAP login (service bind, user search, user bind, group search) against OpenLDAP,
# broken six ways, with what the application logged next to what slapd logged for the same operations.
# Docker or Podman (export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock), Go 1.27.
set -u
cd "$(dirname "$0")"
source ../../03-protocols/06-00-openldap/lib.sh
NAME=u22-ldap-05 PORT=22720
URL=ldap://127.0.0.1:$PORT
ldap_build && ldap_start $NAME $PORT || exit 1
trap 'ldap_stop $NAME' EXIT
go build -o bin/ldaplogin . || exit 1
SEEN=0
slapd_log() { # new slapd log lines since the last call, without timestamp and thread
  local all; all=$($DOCKER logs $NAME 2>&1 | grep 'conn=')
  echo "  slapd:"
  echo "$all" | tail -n +$((SEEN + 1)) | sed -E 's/^[0-9a-f]+\.[0-9a-f]+ 0x[0-9a-f]+ /    /; s/ IP=[0-9.]+:[0-9]+ / IP=<client> /; s/(qtime|etime)=[0-9.]+ ?//g' || echo "    (nothing)"
  SEEN=$(echo "$all" | wc -l)
}
login() { echo; echo "== $1"; shift; ./bin/ldaplogin -url $URL "$@"; slapd_log; }
slapd_log > /dev/null
echo "OpenLDAP $($DOCKER exec $NAME slapd -VV 2>&1 | grep -o 'slapd [0-9.]*'), go-ldap v3.4.15, $(go version | cut -d' ' -f3)"

login "1. ok: Asha logs in, then mistypes her password"
./bin/ldaplogin -url $URL -password wrong-password; slapd_log
login "2. svc-password: the service account password in the app's config is stale" -bind-pw old-secret
login "3. svc-dn: the service account DN has a typo" -bind-dn "cn=svc_app,ou=services,dc=example,dc=com"
login "4. base: the search base names an OU that does not exist" -base "ou=staff,dc=example,dc=com"
login "5. anonymous: the service account was left empty, so the app searches anonymously" -bind-dn ""
echo "  slapacl, asking the server's own ACL engine (inside the container):"
acl() { lx $NAME slapacl -F /etc/ldap/slapd.d "$@" 2>&1 | grep -v '^authcDN' | sed 's/^/    /'; }
echo "    may anonymous search the base?"; acl -b ou=people,dc=example,dc=com entry/search
echo "    why not? (-d acl, trimmed)"; acl -d acl -b ou=people,dc=example,dc=com entry/search | grep -E 'acl_get|check a_dn_pat|applying|denied'
echo "    and svc-app?"; acl -D cn=svc-app,ou=services,dc=example,dc=com -b ou=people,dc=example,dc=com entry/search
login "6. ad-filter: the user filter was copied from an Active Directory setup" -filter "(&(objectClass=user)(sAMAccountName=%s))"
login "7. template: the filter template lost its closing parenthesis" -filter "(&(objectClass=inetOrgPerson)(uid=%s)"

echo; echo "== Reproducing scenario 4 by hand: ldapsearch prints the matched DN"
lx $NAME ldapsearch -x -H ldap://localhost -D cn=svc-app,ou=services,dc=example,dc=com -w svc-app-secret \
  -b ou=staff,dc=example,dc=com -s sub '(uid=asha)' 1.1 2>&1 | grep -E '^(result|matchedDN|text)'
echo "== Testing a bind by hand: ldapwhoami"
lx $NAME ldapwhoami -x -H ldap://localhost -D cn=svc-app,ou=services,dc=example,dc=com -w old-secret 2>&1
lx $NAME ldapwhoami -x -H ldap://localhost -D cn=svc-app,ou=services,dc=example,dc=com -w svc-app-secret 2>&1
```

Output (OpenLDAP 2.6.10 from Debian trixie in rootless Podman 5.4.2, go-ldap v3.4.15, Go 1.27.4, captured 2026-11-29). Two consecutive runs produced byte-identical output after the script removed client ports, timestamps, thread IDs and timings; connection numbers repeat because each run starts a fresh container.

```text
OpenLDAP slapd 2.6.10, go-ldap v3.4.15, go1.27.4

== 1. ok: Asha logs in, then mistypes her password
  [app] service bind as "cn=svc-app,ou=services,dc=example,dc=com": ok
  [app] search base "ou=people,dc=example,dc=com" scope sub filter (&(objectClass=inetOrgPerson)(uid=asha))
  [app]   same as: ldapsearch -x -D 'cn=svc-app,ou=services,dc=example,dc=com' -w '<service password>' -H ldap://127.0.0.1:22720 -b 'ou=people,dc=example,dc=com' -s sub '(&(objectClass=inetOrgPerson)(uid=asha))' 1.1
  [app] user search: 1 entry, uid=asha,ou=people,dc=example,dc=com
  [app] user bind as "uid=asha,ou=people,dc=example,dc=com": ok
  [app] server says the connection is now "dn:uid=asha,ou=people,dc=example,dc=com"
  [app] LOGIN OK as asha, groups [engineering]
  slapd:
    conn=1001 fd=12 ACCEPT from IP=<client> (IP=0.0.0.0:389)
    conn=1001 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
    conn=1001 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
    conn=1001 op=0 RESULT tag=97 err=0 text=
    conn=1001 op=1 SRCH base="ou=people,dc=example,dc=com" scope=2 deref=0 filter="(&(objectClass=inetOrgPerson)(uid=asha))"
    conn=1001 op=1 SRCH attr=1.1
    conn=1001 op=1 SEARCH RESULT tag=101 err=0 nentries=1 text=
    conn=1001 op=2 BIND anonymous mech=implicit bind_ssf=0 ssf=0
    conn=1001 op=2 BIND dn="uid=asha,ou=people,dc=example,dc=com" method=128
    conn=1001 op=2 BIND dn="uid=asha,ou=people,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
    conn=1001 op=2 RESULT tag=97 err=0 text=
    conn=1001 op=3 EXT oid=1.3.6.1.4.1.4203.1.11.3
    conn=1001 op=3 WHOAMI
    conn=1001 op=3 RESULT oid= err=0 text=
    conn=1001 op=4 BIND anonymous mech=implicit bind_ssf=0 ssf=0
    conn=1001 op=4 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
    conn=1001 op=4 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
    conn=1001 op=4 RESULT tag=97 err=0 text=
    conn=1001 op=5 SRCH base="ou=groups,dc=example,dc=com" scope=2 deref=0 filter="(&(objectClass=groupOfNames)(member=uid=asha,ou=people,dc=example,dc=com))"
    conn=1001 op=5 SRCH attr=cn
    conn=1001 op=5 SEARCH RESULT tag=101 err=0 nentries=1 text=
    conn=1001 fd=12 closed (connection lost)
  [app] service bind as "cn=svc-app,ou=services,dc=example,dc=com": ok
  [app] search base "ou=people,dc=example,dc=com" scope sub filter (&(objectClass=inetOrgPerson)(uid=asha))
  [app]   same as: ldapsearch -x -D 'cn=svc-app,ou=services,dc=example,dc=com' -w '<service password>' -H ldap://127.0.0.1:22720 -b 'ou=people,dc=example,dc=com' -s sub '(&(objectClass=inetOrgPerson)(uid=asha))' 1.1
  [app] user search: 1 entry, uid=asha,ou=people,dc=example,dc=com
  [app] LOGIN FAILED: user bind as "uid=asha,ou=people,dc=example,dc=com": result 49 Invalid Credentials, matchedDN "", diagnostic "(none)"
  slapd:
    conn=1002 fd=12 ACCEPT from IP=<client> (IP=0.0.0.0:389)
    conn=1002 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
    conn=1002 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
    conn=1002 op=0 RESULT tag=97 err=0 text=
    conn=1002 op=1 SRCH base="ou=people,dc=example,dc=com" scope=2 deref=0 filter="(&(objectClass=inetOrgPerson)(uid=asha))"
    conn=1002 op=1 SRCH attr=1.1
    conn=1002 op=1 SEARCH RESULT tag=101 err=0 nentries=1 text=
    conn=1002 op=2 BIND anonymous mech=implicit bind_ssf=0 ssf=0
    conn=1002 op=2 BIND dn="uid=asha,ou=people,dc=example,dc=com" method=128
    conn=1002 op=2 RESULT tag=97 err=49 text=
    conn=1002 fd=12 closed (connection lost)

== 2. svc-password: the service account password in the app's config is stale
  [app] LOGIN FAILED: service bind as "cn=svc-app,ou=services,dc=example,dc=com": result 49 Invalid Credentials, matchedDN "", diagnostic "(none)"
  slapd:
    conn=1003 fd=12 ACCEPT from IP=<client> (IP=0.0.0.0:389)
    conn=1003 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
    conn=1003 op=0 RESULT tag=97 err=49 text=
    conn=1003 fd=12 closed (connection lost)

== 3. svc-dn: the service account DN has a typo
  [app] LOGIN FAILED: service bind as "cn=svc_app,ou=services,dc=example,dc=com": result 49 Invalid Credentials, matchedDN "", diagnostic "(none)"
  slapd:
    conn=1004 fd=12 ACCEPT from IP=<client> (IP=0.0.0.0:389)
    conn=1004 op=0 BIND dn="cn=svc_app,ou=services,dc=example,dc=com" method=128
    conn=1004 op=0 RESULT tag=97 err=49 text=
    conn=1004 fd=12 closed (connection lost)

== 4. base: the search base names an OU that does not exist
  [app] service bind as "cn=svc-app,ou=services,dc=example,dc=com": ok
  [app] search base "ou=staff,dc=example,dc=com" scope sub filter (&(objectClass=inetOrgPerson)(uid=asha))
  [app]   same as: ldapsearch -x -D 'cn=svc-app,ou=services,dc=example,dc=com' -w '<service password>' -H ldap://127.0.0.1:22720 -b 'ou=staff,dc=example,dc=com' -s sub '(&(objectClass=inetOrgPerson)(uid=asha))' 1.1
  [app] LOGIN FAILED: user search: result 32 No Such Object, matchedDN "dc=example,dc=com", diagnostic "(none)"
  slapd:
    conn=1005 fd=12 ACCEPT from IP=<client> (IP=0.0.0.0:389)
    conn=1005 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
    conn=1005 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
    conn=1005 op=0 RESULT tag=97 err=0 text=
    conn=1005 op=1 SRCH base="ou=staff,dc=example,dc=com" scope=2 deref=0 filter="(&(objectClass=inetOrgPerson)(uid=asha))"
    conn=1005 op=1 SRCH attr=1.1
    conn=1005 op=1 SEARCH RESULT tag=101 err=32 nentries=0 text=
    conn=1005 fd=12 closed (connection lost)

== 5. anonymous: the service account was left empty, so the app searches anonymously
  [app] no service account configured: searching anonymously
  [app] search base "ou=people,dc=example,dc=com" scope sub filter (&(objectClass=inetOrgPerson)(uid=asha))
  [app]   same as: ldapsearch -x -H ldap://127.0.0.1:22720 -b 'ou=people,dc=example,dc=com' -s sub '(&(objectClass=inetOrgPerson)(uid=asha))' 1.1
  [app] LOGIN FAILED: user search: result 32 No Such Object, matchedDN "", diagnostic "(none)"
  slapd:
    conn=1006 fd=12 ACCEPT from IP=<client> (IP=0.0.0.0:389)
    conn=1006 op=0 SRCH base="ou=people,dc=example,dc=com" scope=2 deref=0 filter="(&(objectClass=inetOrgPerson)(uid=asha))"
    conn=1006 op=0 SRCH attr=1.1
    conn=1006 op=0 SEARCH RESULT tag=101 err=32 nentries=0 text=
    conn=1006 fd=12 closed (connection lost)
  slapacl, asking the server's own ACL engine (inside the container):
    may anonymous search the base?
    search access to entry: DENIED
    why not? (-d acl, trimmed)
    => acl_get: [2] attr entry
    <= check a_dn_pat: users
    <= check a_dn_pat: *
    <= acl_mask: [2] applying none(=0) (stop)
    => slap_access_allowed: search access denied by none(=0)
    and svc-app?
    search access to entry: ALLOWED

== 6. ad-filter: the user filter was copied from an Active Directory setup
  [app] service bind as "cn=svc-app,ou=services,dc=example,dc=com": ok
  [app] search base "ou=people,dc=example,dc=com" scope sub filter (&(objectClass=user)(sAMAccountName=asha))
  [app]   same as: ldapsearch -x -D 'cn=svc-app,ou=services,dc=example,dc=com' -w '<service password>' -H ldap://127.0.0.1:22720 -b 'ou=people,dc=example,dc=com' -s sub '(&(objectClass=user)(sAMAccountName=asha))' 1.1
  [app] LOGIN FAILED: user search returned 0 entries; the user sees "invalid username or password"
  slapd:
    conn=1007 fd=12 ACCEPT from IP=<client> (IP=0.0.0.0:389)
    conn=1007 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
    conn=1007 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
    conn=1007 op=0 RESULT tag=97 err=0 text=
    conn=1007 op=1 SRCH base="ou=people,dc=example,dc=com" scope=2 deref=0 filter="(&(?objectClass=user)(?sAMAccountName=asha))"
    conn=1007 op=1 SRCH attr=1.1
    conn=1007 op=1 SEARCH RESULT tag=101 err=0 nentries=0 text=
    conn=1007 fd=12 closed (connection lost)

== 7. template: the filter template lost its closing parenthesis
  [app] service bind as "cn=svc-app,ou=services,dc=example,dc=com": ok
  [app] search base "ou=people,dc=example,dc=com" scope sub filter (&(objectClass=inetOrgPerson)(uid=asha)
  [app]   same as: ldapsearch -x -D 'cn=svc-app,ou=services,dc=example,dc=com' -w '<service password>' -H ldap://127.0.0.1:22720 -b 'ou=people,dc=example,dc=com' -s sub '(&(objectClass=inetOrgPerson)(uid=asha)' 1.1
  [app] LOGIN FAILED: user search: result 201 Filter Compile Error, matchedDN "", diagnostic "ldap: unexpected end of filter"
  slapd:
    conn=1008 fd=12 ACCEPT from IP=<client> (IP=0.0.0.0:389)
    conn=1008 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
    conn=1008 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
    conn=1008 op=0 RESULT tag=97 err=0 text=
    conn=1008 fd=12 closed (connection lost)

== Reproducing scenario 4 by hand: ldapsearch prints the matched DN
result: 32 No such object
matchedDN: dc=example,dc=com
== Testing a bind by hand: ldapwhoami
ldap_bind: Invalid credentials (49)
dn:cn=svc-app,ou=services,dc=example,dc=com
```

### Reading the output

**Scenario 1 (`ok`): the reference log.** One connection, six operations, all numbered. `op=0` binds as `svc-app` (`method=128`, simple; `ssf=0`, no TLS). `op=1` searches `ou=people` with `scope=2` (subtree) and the escaped filter, asks for `1.1` (DNs only) and gets `nentries=1`. `op=2` starts with `BIND anonymous mech=implicit`: the reset of RFC 4513 §4 at the start of a new bind, then the bind as Asha's DN succeeds. `op=3` is "Who am I?", which confirms the server now treats the connection as `dn:uid=asha,...`. `op=4` rebinds as `svc-app`, so the group search in `op=5` runs with the service account's rights, not Asha's. Then `closed (connection lost)`: go-ldap's `Close` (and this program's `os.Exit`) end the TCP connection without an Unbind request, which slapd logs that way. Harmless here; a burst of them in production points at clients crashing or a load balancer cutting idle connections.

**The second login in scenario 1 (wrong password)** is identical up to `op=2`, which ends `RESULT tag=97 err=49 text=`. Note what is missing: there is no `mech=SIMPLE` line, because slapd writes that line only for a successful bind, and no text. The application's log says the same thing in its own words: the user search found exactly one entry, so the user exists and the password is wrong (or the account is locked or expired, which a password policy also reports as 49; see [[08 - LDAP Injection and Directory Security]] for the policy response control that can say which).

**Scenarios 2 and 3: two different faults, the same 49.** A stale service password and a service DN with an underscore instead of a hyphen both produced `result 49 Invalid Credentials` with no diagnostic. OpenLDAP does not say whether `cn=svc_app,...` exists; RFC 4511 Appendix A explicitly allows `invalidCredentials` to stand in for other conditions. The one place the difference shows is the DN in the server's `BIND dn="..."` line, which is exactly what the client sent. Compare it character by character with the real entry: typos, a different OU, `CN=` versus `uid=`, trailing spaces from a configuration file, a DN copied from Active Directory with a different base. Then test the bind on its own with `ldapwhoami`, as the last lines of the output do: 49 with the old password, `dn:cn=svc-app,...` with the right one. A failing service bind breaks every login at once, so this is the usual cause of "nobody can log in since the password rotation".

**Scenario 4 (`base`): `matchedDN` names the part that exists.** The search base `ou=staff,dc=example,dc=com` returned 32 `noSuchObject` with `matchedDN "dc=example,dc=com"`. RFC 4511 §4.1.9 defines it: "the matchedDN field is set (subject to access controls) to the name of the last entry ... used in finding the target (or base) object". In plain words: the server found `dc=example,dc=com` and nothing called `ou=staff` below it. `ldapsearch` prints the same field when you reproduce the search by hand. Many applications throw `matchedDN` away and log only "No Such Object", which sends people looking for a missing user instead of a misconfigured base.

**Scenario 5 (`anonymous`): 32 for a base that exists.** With the service account left empty, the application searched without binding, as anonymous. The base `ou=people,dc=example,dc=com` certainly exists (scenario 1 searched it), yet the server answered 32 `noSuchObject` with an empty `matchedDN`. That is the disclosure substitution of RFC 4511 Appendix A: anonymous may not even know the entry is there. In the server log, the giveaway is a `SRCH` with **no `BIND` before it** on that connection. `slapacl` asks slapd's own access-control engine directly, using the server's configuration: "search access to entry: DENIED" for anonymous, "ALLOWED" for `svc-app`, and with `-d acl` it shows the decision: rule `[2]` (this database's rule `to * by users read by * none`) checked `users` (not matched: anonymous is not a user), then `*`, and applied `none`. `slapacl` reads the configuration and data files, so run it on the directory server; it answers "what would the ACLs allow" without needing the identity's password. Two variations of the same fault: a service account whose password field is empty in a secrets manager (a good client refuses to send an empty password, [[04 - Binds, LDAPS and StartTLS]]), and a pooled connection left anonymous by a failed user bind.

> [!tip] Why not just turn on ACL logging?
> OpenLDAP's `olcLogLevel` controls what goes to syslog ("the level at which log statements and operation statistics should be sent to syslog", Administrator's Guide §5.2.1.2). In this image slapd runs in the foreground with `-d stats`, which fixes what reaches the container log; while writing this chapter, setting `olcLogLevel: stats acl` at runtime added no ACL lines to it. `slapacl -d acl` gives the same decision trace for one question, without restarting the server or flooding a production log.

**Scenario 6 (`ad-filter`): success, zero entries, and a `?`.** The filter `(&(objectClass=user)(sAMAccountName=asha))` is what many Active Directory integrations use ([[06 - Active Directory for IAM Engineers]]). Against OpenLDAP it returned `err=0 nentries=0`: a successful search that found nothing, so the user saw "invalid username or password". The server log shows why: `filter="(&(?objectClass=user)(?sAMAccountName=asha))"`. OpenLDAP 2.6.10 prints each filter item it could not evaluate with a `?` in front. Neither `sAMAccountName` (an attribute type this schema does not define) nor `objectClass=user` (an object class that does not exist here) can match, and RFC 4511 §4.5.1.7 says such items evaluate to Undefined and "Servers MUST NOT return errors if attribute descriptions or matching rule ids are not recognized". So the server will never tell you the filter is wrong. It just matches nothing. Typical sources: a configuration copied between AD and OpenLDAP, a typo in an attribute name (`mial`), or an attribute from a schema that is not loaded.

**Scenario 7 (`template`): the server never saw the search.** The filter template lost its closing parenthesis. go-ldap refused to encode it: result `201 Filter Compile Error`, "ldap: unexpected end of filter". Codes 200 and above are go-ldap's own client-side codes (`ErrorNetwork = 200`, `ErrorFilterCompile = 201`, `ErrorEmptyPassword = 206` in `error.go`); no server ever sends them. The server log confirms it: a successful bind and then nothing until the connection closes. When the application reports a search error and the server log has no `SRCH` line for that connection, the problem is in the client: filter syntax, a timeout, a dropped connection. `ldapsearch` reports the same mistake as `ldap_search_ext: Bad search filter (-7)`, again a client-side, negative code.

**Putting the scenarios side by side:**

| Scenario | The user saw | Application log | Server log | Owner |
|---|---|---|---|---|
| 1b wrong password | invalid password | user bind 49 after 1 entry found | `BIND dn="uid=asha,..."` err=49 | User |
| 2 stale service password | invalid password (everyone) | service bind 49 | `BIND dn="cn=svc-app,..."` err=49 | Application config |
| 3 service DN typo | invalid password (everyone) | service bind 49 | `BIND dn="cn=svc_app,..."` err=49 | Application config |
| 4 wrong base | invalid password (everyone) | search 32, matchedDN `dc=example,dc=com` | `SRCH base="ou=staff,..."` err=32 | Application config |
| 5 no service account | invalid password (everyone) | search 32, empty matchedDN | `SRCH` with no `BIND` before it, err=32 | Application config |
| 6 AD filter on OpenLDAP | invalid password (everyone) | 0 entries | `filter="(&(?objectClass=user)(?sAMAccountName=asha))"` nentries=0 | Application config |
| 7 broken template | error (everyone) | client code 201 | bind, then nothing | Application config |

Six of the seven look identical to the user, and only one of them is the user's fault. The application log decides the owner if it logs what `ldaplogin` logs.

## How it looks in Ory

Ory Kratos, Hydra, Keto and Oathkeeper never speak LDAP. A directory reaches the Ory stack in one of two ways ([[09 - Sync vs Federation vs Authenticating Against LDAP]]):

- **Through Kratos's password migration hook.** Kratos POSTs the identifier and password to a webhook you write, which checks them with exactly the search-then-bind of this chapter. Kratos's contract (`selfservice/hook/password_migration_hook.go`, v26.2.0) is narrow: HTTP 200 with `{"status": "password_match"}` is a match, 403 means invalid credentials, and any other status becomes an error for the user ([[09 - Sync vs Federation vs Authenticating Against LDAP]]). Translating LDAP results correctly is the hook's job: 49 on the user bind, or zero entries from the search, should become 403; a failing service bind, 32 on the base, a client-side error or an unreachable directory must not, because they are outages, not wrong passwords. A hook that maps everything to 403 hides a broken configuration behind "wrong password" for every user. Log each LDAP step in the hook the way `ldaplogin` does, and Kratos's own logs ([[06 - Reading Ory Logs and Errors]]) will show only the HTTP status the hook returned.
- **Through an identity provider in front of the directory,** such as Keycloak user federation, which Kratos then trusts over OpenID Connect ([[Lab 14 - LDAP with OpenLDAP]]). The LDAP debugging then happens in the IdP's LDAP settings and logs, with the same three tools: what the IdP logs, what slapd logs, and reproducing the IdP's bind DN, base and filter with `ldapsearch`.

## Failure modes

| Symptom | Where to look | Likely cause | Fix |
|---|---|---|---|
| Every login fails after a password rotation | Service bind: err=49 on the service DN | Application still has the old service password | Update the secret; alert on service-bind failures separately from user failures |
| Every login fails after a config change, err=49 | `BIND dn="..."` in the server log | DN typo, wrong OU, wrong attribute in the RDN | Copy the DN from an `ldapsearch` result, not from documentation |
| Every login fails, search err=32 with a non-empty matchedDN | `SRCH base=` and matchedDN | Base DN wrong; matchedDN is the part that exists | Fix the base |
| Search err=32 on a base that exists, or 0 entries where `ldapsearch` as admin finds some | ACLs; is there a `BIND` before the `SRCH`? | Anonymous search or a service account without read access | Bind properly; check with `slapacl -D <service DN>` |
| Search succeeds with 0 entries for everyone | Logged filter; `?` before items | Attribute or object class this directory does not have | Use attributes from this directory's schema |
| Search succeeds with 0 entries for some users | Base and scope | Users live in another OU, or scope `one` where `sub` is needed | Widen the base or scope deliberately; add the second OU |
| More than one entry for a username | Search result | Filter matches several entries (non-unique attribute, missing `objectClass`) | Refuse the login; make the filter match a unique attribute |
| Correct password, err=49 | User bind | Account locked or password expired by policy, or the search returned a different person's DN | Read the password policy response control or attributes ([[08 - LDAP Injection and Directory Security]]) |
| Searches after a login return wrong or no data | Which identity the connection holds (`WHOAMI`) | Pooled connection still bound as the user, or anonymous after a failed user bind | Rebind as the service account, or use separate connections for user binds |
| Error with no matching server log line | Client logs | Filter syntax (client codes 200 and above, or negative `ldapsearch` codes), timeouts, network | Fix the client; check connectivity and timeouts |
| err=13 `confidentialityRequired` | Bind on plain LDAP | Server requires TLS | Use LDAPS or required StartTLS ([[04 - Binds, LDAPS and StartTLS]]) |

## Debugging

1. **Find the failing step.** Service bind, user search, user bind or group search. If the application cannot tell you, fix its logging first: operation, DN or base, scope, filter, result code and name, `matchedDN`, diagnostic message, number of entries. Never log passwords.
2. **Find the connection in the server log.** Match the time and client address to an `ACCEPT` line, then follow its `conn=` number. Read the DN, base and filter exactly as the server received them.
3. **Classify by result.** 49 on the service bind: the application's credentials. 49 on the user bind after exactly one entry: the user's password or policy. 32 with a `matchedDN`: the base. 32 without one, or no `BIND` before the `SRCH`: access control or a missing bind. `err=0 nentries=0`: the filter, the base or the scope. Nothing in the server log: the client.
4. **Reproduce with the same identity.** `ldapwhoami -x -D <dn> -W` for binds; `ldapsearch -x -D <service DN> -W -b <base> -s <scope> '<filter>' 1.1` for searches, with the application's exact values. Over TLS, add `-ZZ` or use `ldaps://` so the reproduction matches production ([[04 - Binds, LDAPS and StartTLS]]).
5. **Ask the ACL engine.** On an OpenLDAP server, `slapacl -D <identity> -b <entry> entry/search uid/read`; add `-d acl` to see which rule decided.
6. **Check the schema.** A `?` in the logged filter, or an attribute name that works on one directory but not another, means the filter cannot match. Read the directory's schema (`ldapsearch -b cn=subschema -s base '(objectClass=*)' attributeTypes`) rather than guessing.
7. **Only then look at the wire.** With TLS, a packet capture shows nothing; with plain LDAP it shows passwords. Prefer logs ([[04 - Binds, LDAPS and StartTLS]] shows what a capture contains).

## When to use which tool

| Question | Tool |
|---|---|
| Which step failed and with what code? | The application's log, if it logs like `ldaplogin`; otherwise a debug build or a reproduction |
| What did the server actually receive? | slapd `stats` log (`conn=`, `op=`, `BIND dn=`, `SRCH base= filter=`) |
| Does this DN and password work at all? | `ldapwhoami -x -D <dn> -W` (add `-ZZ` for StartTLS) |
| Does the application's search find the user? | `ldapsearch` with the application's bind DN, base, scope and filter |
| Why can this identity not see that entry? | `slapacl -D <identity> -b <entry> ... -d acl` on the server |
| Is the TLS layer the problem? | `openssl s_client` as in [[04 - Binds, LDAPS and StartTLS]] |
| Is it Active Directory? | The `data` code in the bind's diagnostic message, then the domain controller's own logs ([[06 - Active Directory for IAM Engineers]]) |

## Key takeaways

- An LDAP login is four operations: service bind, user search, user bind, group search. Find which one failed before anything else.
- LDAP errors are deliberately vague: 49 does not say whether the DN exists, and 32 can mean "you may not see it". The DN in the server log, `matchedDN`, `nentries` and the missing `BIND` before a `SRCH` still tell the truth.
- An unknown attribute in a filter is not an error: the item is Undefined, the search succeeds with zero entries, and OpenLDAP marks the item with `?` in its log.
- Codes from 200 up in go-ldap, and negative codes in `ldapsearch`, come from the client; if the server log has no line for the operation, debug the client.
- Every bind resets the connection to anonymous first; a failed user bind leaves a pooled connection anonymous.
- Reproduce with the application's exact identity, base, scope and filter, and ask `slapacl` about access control instead of guessing.
- In the Ory stack, LDAP lives in your password migration hook or in an IdP; the hook must map LDAP results to Kratos's contract without turning outages into "wrong password".

## Common misconceptions

- **"49 means the user typed the wrong password."** It means some bind failed: possibly the application's own service account, possibly a DN that does not exist, possibly a locked account.
- **"No Such Object means the user does not exist."** It is about the search base (or an entry the client may not see), and `matchedDN` tells you which part was found.
- **"If the filter were wrong, the server would say so."** Unknown attributes are Undefined by specification; the server returns success with zero entries.
- **"The server log shows everything."** It shows what reached the server. Filter syntax errors, timeouts and connection failures stay in the client.
- **"After a failed user bind, the connection is still the service account."** It is anonymous: the bind reset it first.
- **"Turning on ACL logging is the way to debug ACLs."** On many deployments that means a restart and a flood of lines; `slapacl` answers one precise question offline.

## Self-check questions

1. In scenario 1, why does `op=2` start with `BIND anonymous mech=implicit`, and what does that imply for a connection pool?
2. Scenarios 2 and 3 produced the same result code. Which line of which log tells them apart?
3. What does `matchedDN "dc=example,dc=com"` tell you in scenario 4, and why is it empty in scenario 5?
4. Scenario 6's search "succeeded". Why did the server not report an error, and how does its log reveal the problem?
5. An application reports "filter compile error" and the directory team finds nothing in their logs. Who is right, and what do you look at?
6. How does `slapacl` help in scenario 5, and why does it not need the identity's password?

> [!success]- Answers
> 1. A bind request first moves the session to the anonymous state and only then to the new identity if the bind succeeds (RFC 4513 §4); slapd logs that reset. A pooled connection whose user bind fails is left anonymous, so the next request on it runs without the service account's rights unless the application rebinds.
> 2. The `BIND dn="..."` line in the slapd log: `cn=svc-app,...` with err=49 (wrong password for a real DN) versus `cn=svc_app,...` with err=49 (a DN that does not exist). The application log also shows the DN it used, if it logs it.
> 3. The server found `dc=example,dc=com` but nothing called `ou=staff` beneath it, so the base is wrong below that point. In scenario 5 the client is anonymous and may not see `ou=people` at all; matchedDN is "subject to access controls" (RFC 4511 §4.1.9), so the server reveals nothing, and the 32 itself is a substitution for "insufficient access".
> 4. RFC 4511 §4.5.1.7: filter items with unrecognized attribute descriptions evaluate to Undefined, and servers "MUST NOT return errors" for them. OpenLDAP logged the filter as `(&(?objectClass=user)(?sAMAccountName=asha))`, marking each item it could not evaluate.
> 5. Probably both: a filter compile error is raised by the client library before anything is sent (go-ldap code 201, `ldapsearch` -7), so the server never sees the search. Look at the filter template in the application's configuration and the client's log.
> 6. It evaluates slapd's configured access rules for a given identity, entry and access level, and with `-d acl` shows which rule decided. It reads the server's configuration and database files directly, so it runs on the directory server and asks "what would the ACLs allow this DN", without authenticating as it.

## Exercises

1. Run the demo. Then add a scenario with `-scope one` and predict the result before running it. Then one with `-base ou=people,dc=example,dc=com -user priya` and explain the result from the seed data.
2. Make the filter match several entries (for example `(&(objectClass=inetOrgPerson)(title=Software*))` with any username) and confirm that `ldaplogin` refuses the login. Why is refusing correct?
3. Remove the rebind before the group search in `main.go` and change the ACLs (as in [[08 - LDAP Injection and Directory Security]]) so that users cannot read `ou=groups`. What does the login log now, and what does slapd log for `op=4`?
4. Use `slapacl` to answer: may `svc-app` read `userPassword` on Asha's entry? May Asha? May anonymous use it for `auth`? Explain each from the database's ACL.
5. Add the password policy from [[08 - LDAP Injection and Directory Security]], lock Asha's account, and make `ldaplogin` request the password policy control so it can log "account locked" instead of plain 49. Should the application tell the user?

## What changed in your mental model?

Before: an LDAP login either works or says "invalid credentials". After: it is four operations, each with its own failure modes and owner, and the vague error codes are designed to hide information from attackers, not from you. The truth is in the server's record of what it received: the exact DN, the base and its `matchedDN`, the filter as parsed (with `?` marking items that can never match), the number of entries, and whether a bind happened at all. And the fastest debugging tool is often not a log at all but a reproduction: the same identity, base, scope and filter in `ldapsearch`, and `slapacl` for access control.

## Can you explain this to a teammate?

A teammate says: "Since this morning nobody can log in to the wiki, but the LDAP team says the directory is fine and their logs show successful searches." Using scenarios 2, 4 and 6, explain in two minutes which three configuration faults fit "successful searches but nobody can log in" (or don't), what you would grep for in the slapd log, and which single `ldapsearch` command settles it.

## Red-team this design

> To reduce support load, the team's LDAP login library catches every LDAP error and returns "invalid username or password", logs nothing (to avoid logging personal data), and falls back to an anonymous search if the service bind fails, "so logins keep working during password rotations". Connections are pooled, and the user bind is done on a pooled connection that is returned to the pool afterwards.

What can go wrong?

> [!success]- Discussion
> - **One message for every failure** hides outages: a stale service password or a wrong base makes every login fail while support tells each user to reset a password that was never the problem. Users reset passwords, lock themselves out, and the real fault survives.
> - **Logging nothing** removes the operation, DN, base and result code, which carry no password and are what you debug with. Log those; leave out passwords and, if needed, hash the username.
> - **Anonymous fallback** either fails (as in scenario 5, with a misleading 32) or, on directories that allow anonymous reads, silently exposes the directory and runs with different rights. It also masks the rotation failure that should have paged someone.
> - **Pooled user binds** leave connections bound as the last user (or anonymous after a failed bind, RFC 4513 §4), so later searches run with the wrong identity: data leaks to the wrong user, or mysterious empty results.
> - **Better design:** distinct errors internally (service bind failure, base not found, user not found, wrong password, policy, client error), one generic message to the user, structured logs with the LDAP fields, an alert on service-bind failures, no anonymous fallback, and a separate short-lived connection (or an explicit rebind) for each user bind.

## Common interview and system-design question

*"Users say LDAP login 'sometimes' fails with invalid credentials. How do you debug it?"* A strong answer splits the login into its operations (service bind, user search, user bind, group lookup) and asks which one fails, from the application's logs or by adding them. It reads the directory's log for the same connection: the DN the server received, the search base and scope, the filter as parsed, the result code, `matchedDN` and the entry count. It explains that 49 does not distinguish a wrong password from a missing DN, that 32 can be an access-control substitution, and that an unknown attribute gives success with zero entries. For "sometimes", it looks for what varies: users in a second OU outside the base, non-unique attributes returning several entries, password policy lockouts, several directory servers with different data or ACLs, and pooled connections left bound as another user or anonymous. Strong candidates reproduce with `ldapsearch` and `ldapwhoami` using the application's exact identity, mention `slapacl` or the AD equivalent, insist on TLS, and never log passwords.

## What to build next

Do exercise 5: making the client request the password policy control turns the most ambiguous code, 49, into a precise one, and forces the product decision of what to tell users. Then continue with [[06 - Reading Ory Logs and Errors]], where the same discipline (follow one request through the server's own record) applies to Kratos, Hydra, Keto and Oathkeeper.

**Next:** [[06 - Reading Ory Logs and Errors]]
