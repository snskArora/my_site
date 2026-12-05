#iam-ory #protocols

# LDAP injection and directory security

> [!abstract] What you will learn
> - How LDAP filter injection works, what an attacker can and cannot do with it, and why a "found / not found" answer is enough to extract data.
> - Why filter values and DN values need different escaping (RFC 4515 and RFC 4514), and how to use `ldap.EscapeFilter` and `ldap.EscapeDN` in Go.
> - How a least-privilege access control list (ACL) for the application's bind account limits the damage of any injection that slips through.
> - How OpenLDAP's password policy overlay locks accounts after repeated failures, what it tells clients, and why lockout is itself a denial-of-service risk.
> - A checklist for securing a directory and the applications that use it.

## The problem

Every application that "logs in with LDAP" (the Lightweight Directory Access Protocol) builds search filters from user input: the login name from a form goes into `(uid=…)`. If the application pastes the input into the filter string, the user can change the filter's meaning, as with SQL injection. The OWASP (Open Worldwide Application Security Project) cheat sheet gives two reasons this is common: "The lack of safer, parameterized LDAP query interfaces" and "The widespread use of LDAP to authenticate users to systems" ([OWASP LDAP Injection Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/LDAP_Injection_Prevention_Cheat_Sheet.html), read 2026-11-29).

Directories hold more than login names: phone numbers, employee IDs, managers, group memberships, sometimes password hashes. And they are the target of password guessing, because one directory account opens every system that trusts it. This chapter attacks a toy application through its filter, then fixes it three ways: escaping, a tighter ACL for its bind account, and a password policy on the server.

## How filter injection works

A filter is a prefix-notation expression ([[03 - LDAP Operations and Search Filters]]). Suppose a staff-directory endpoint answers "is this person a current employee?" with:

```text
(&(uid=INPUT)(!(employeeType=contractor)))
```

Characters with meaning in a filter are `(`, `)`, `*`, `\` and the NUL byte; RFC 4515 says they must be written as a backslash and two hex digits (`\28`, `\29`, `\2a`, `\5c`, `\00`) when they are part of a value ([RFC 4515 §3](https://www.rfc-editor.org/rfc/rfc4515#section-3)). If the application does not do this, the input can:

| Input | Resulting filter | Effect |
|---|---|---|
| `*` | `(&(uid=*)(!(employeeType=contractor)))` | Matches every non-contractor: enumeration |
| `r*` | `(&(uid=r*)(…))` | Prefix search: enumeration one letter at a time |
| `ravi)(title=IT*` | `(&(uid=ravi)(title=IT*)(…))` | Adds a condition: a yes/no question about Ravi's data |
| `mallory)(\|(uid=mallory` | Unbalanced | Tries to escape the `&`; depends on the library and server |

The third row is the dangerous one. The endpoint only says "found" or "not found", but by adding conditions an attacker can ask "does Ravi's phone number start with +9?", then "+91?", and read any attribute the application's bind account can search, one character at a time. This is **blind LDAP injection**.

Whether the fourth row works depends on the client and the server. Older published attacks relied on stacks that sent such a string to the server and on servers that evaluated only the first complete filter and ignored the rest, which let attackers turn `&` into `|`; this book did not reproduce that against a current server. Go's go-ldap compiles the filter on the client and rejects unbalanced or trailing input, as the demo shows. Do not rely on that: the first three rows are balanced and work everywhere.

### Two contexts, two escaping rules

| Context | Specials | Spec | Go |
|---|---|---|---|
| Filter value | `( ) * \ NUL` | RFC 4515 | `ldap.EscapeFilter` |
| DN (distinguished name) attribute value | `" + , ; < > \` and NUL, plus `#` or space at the start and space at the end | [RFC 4514 §2.4](https://www.rfc-editor.org/rfc/rfc4514#section-2.4) | `ldap.EscapeDN` |

OWASP: "LDAP distinguished names and LDAP search filters require different escaping rules, defined by RFC 4514 and RFC 4515, respectively. Avoid custom escaping code and use a library encoder for the correct context." A DN built from input (for a "direct bind" as `uid=INPUT,ou=people,…`, or for a modify) needs DN escaping; a filter needs filter escaping. Using one where the other belongs leaves holes.

## Seeing it: attacking and fixing a toy lookup

The demo reuses the shared OpenLDAP 2.6.10 image from [[01 - What a Directory Is]] (`demos/03-protocols/06-00-openldap/`), on `127.0.0.1:20781`. The toy app binds as `svc-app`, the application's service account, and implements the lookup above.

> [!warning] Toy code
> `lookup` with `escape=false` is deliberately vulnerable. Never build filters with `fmt.Sprintf` on raw input.

`main.go` (Go 1.27.4, go-ldap v3.4.15):

```go
// inject shows LDAP filter injection against a "does this staff member exist?" lookup, and the escaped fix.
package main

import (
	"fmt"
	"os"
	"strings"

	"github.com/go-ldap/ldap/v3"
)

const people = "ou=people,dc=example,dc=com"

// The template the toy app uses: find a user by uid, but never contractors.
const template = "(&(uid=%s)(!(employeeType=contractor)))"

var conn *ldap.Conn
var queries int

// lookup is the app's endpoint: it answers only "found" or "not found", plus the DNs for the demo.
func lookup(input string, escape bool) (bool, []string, string) {
	if escape {
		input = ldap.EscapeFilter(input)
	}
	filter := fmt.Sprintf(template, input)
	queries++
	r, err := conn.Search(ldap.NewSearchRequest(people, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 0, 0, false, filter, []string{"1.1"}, nil))
	if err != nil {
		return false, nil, filter + "  -> error: " + err.Error()
	}
	var dns []string
	for _, e := range r.Entries {
		dns = append(dns, strings.SplitN(e.DN, ",", 2)[0])
	}
	return len(dns) > 0, dns, filter
}

func show(input string, escape bool) {
	found, dns, filter := lookup(input, escape)
	fmt.Printf("  input %-32q filter %s\n    -> found=%v %v\n", input, filter, found, dns)
}

// extract recovers an attribute value one character at a time using only the found/not-found answer.
func extract(user, attr, alphabet string, escape bool) {
	queries = 0
	value := ""
	for len(value) < 40 {
		next := false
		for _, ch := range alphabet {
			guess := value + string(ch)
			if ok, _, _ := lookup(user+")("+attr+"="+guess+"*", escape); ok {
				value, next = guess, true
				break
			}
		}
		if !next {
			break
		}
	}
	if value == "" {
		fmt.Printf("  %s of %s: nothing recovered (%d queries)\n", attr, user, queries)
		return
	}
	fmt.Printf("  %s of %s: %q recovered with %d yes/no queries\n", attr, user, value, queries)
}

func main() {
	var err error
	conn, err = ldap.DialURL(os.Args[1])
	if err != nil {
		fmt.Println(err)
		os.Exit(1)
	}
	defer conn.Close()
	if err := conn.Bind("cn=svc-app,ou=services,dc=example,dc=com", "svc-app-secret"); err != nil {
		fmt.Println("bind:", err)
		os.Exit(1)
	}
	digits := "+0123456789"
	switch os.Args[2] {
	case "inject":
		fmt.Println("== 1. Intended use")
		show("asha", false)
		show("mallory", false)
		fmt.Println("== 2. Wildcard injection: enumerate everyone")
		show("*", false)
		show("r*", false)
		fmt.Println("== 3. Adding a condition: the endpoint becomes a yes/no oracle")
		show("ravi)(title=IT*", false)
		show("ravi)(title=Soft*", false)
		fmt.Println("== 4. Closing the filter early is rejected by go-ldap before anything is sent")
		show("mallory)(|(uid=mallory", false)
		show("x))(|(uid=mallory)", false)
		fmt.Println("== 5. Blind extraction through the oracle")
		extract("ravi", "telephoneNumber", digits, false)
		extract("ravi", "employeeNumber", digits, false)
		extract("ravi", "userPassword", "{}ABCDEFGHIJKLMNOPQRSTUVWXYZ", false)
		fmt.Println("== 6. The same inputs, escaped with ldap.EscapeFilter")
		show("*", true)
		show("ravi)(title=IT*", true)
		show("mallory)(|(uid=mallory", true)
		extract("ravi", "telephoneNumber", digits, true)
		fmt.Println("== 7. DN values need different escaping (ldap.EscapeDN)")
		for _, v := range []string{"Shah, Kabir", "asha,ou=services", "#admin", " ravi "} {
			fmt.Printf("  %-20q EscapeDN -> %-26q EscapeFilter -> %q\n", v, ldap.EscapeDN(v), ldap.EscapeFilter(v))
		}
	case "extract":
		extract("ravi", "telephoneNumber", digits, false)
		extract("ravi", "employeeNumber", digits, false)
		show("ravi", false)
	}
}
```

`run.sh` runs the attack, shows what `svc-app` can read, tightens its ACL, repeats the attack, and then turns on a password policy:

```bash
#!/usr/bin/env bash
# LDAP filter injection, escaping, a least-privilege ACL for the app's bind account, and ppolicy lockout.
set -u
cd "$(dirname "$0")"
source ../06-00-openldap/lib.sh
NAME=u07-ldap-08 PORT=20781
P=ou=people,dc=example,dc=com
SVC="cn=svc-app,ou=services,dc=example,dc=com"
ADMIN="-x -H ldap://localhost -D cn=admin,dc=example,dc=com -w admin-secret"
ldap_build && ldap_start $NAME $PORT || exit 1
go build -o bin/inject . || exit 1
q() { lx $NAME ldapsearch "$@" -LLL -o ldif_wrap=no 2>&1; }
cfg() { printf "$1" | ldap_config $NAME 2>&1 | grep -v '^$'; }

./bin/inject "ldap://127.0.0.1:$PORT" inject

echo "== 8. What the app's bind account can read today"
q -x -H ldap://localhost -D $SVC -w svc-app-secret -b uid=ravi,$P -s base
echo "== 9. Least privilege: svc-app may only see the attributes the lookup needs"
cfg "dn: olcDatabase={1}mdb,cn=config\nchangetype: modify\nadd: olcAccess\nolcAccess: {1}to dn.subtree=\"$P\" attrs=entry,objectClass,uid,cn,mail,employeeType by dn.exact=\"$SVC\" read by * break\nolcAccess: {2}to * by dn.exact=\"$SVC\" none by * break\n-\n"
lx $NAME ldapsearch -Q -Y EXTERNAL -H ldapi:/// -LLL -o ldif_wrap=no -b "olcDatabase={1}mdb,cn=config" olcAccess 2>/dev/null | grep olcAccess
q -x -H ldap://localhost -D $SVC -w svc-app-secret -b uid=ravi,$P -s base
echo "-- the same attack, after the ACL change:"
./bin/inject "ldap://127.0.0.1:$PORT" extract

echo "== 10. Password policy: lock an account after 3 failures (ppolicy overlay)"
printf 'dn: ou=policies,dc=example,dc=com\nobjectClass: organizationalUnit\nou: policies\n\ndn: cn=default,ou=policies,dc=example,dc=com\nobjectClass: organizationalRole\nobjectClass: pwdPolicy\ncn: default\npwdAttribute: userPassword\npwdMaxFailure: 3\npwdLockout: TRUE\npwdLockoutDuration: 300\npwdFailureCountInterval: 300\n' \
  | lx $NAME ldapadd $ADMIN 2>&1 | grep -v '^$'
cfg 'dn: olcOverlay=ppolicy,olcDatabase={1}mdb,cn=config\nchangetype: add\nobjectClass: olcOverlayConfig\nobjectClass: olcPPolicyConfig\nolcOverlay: ppolicy\nolcPPolicyDefault: cn=default,ou=policies,dc=example,dc=com\n'
for i in 1 2 3 4; do
  printf 'attempt %d, wrong password:   ' $i
  lx $NAME ldapwhoami -x -H ldap://localhost -e ppolicy -D uid=asha,$P -w guess$i 2>&1 | head -1
done
echo "-- now the correct password:"
lx $NAME ldapwhoami -x -H ldap://localhost -e ppolicy -D uid=asha,$P -w asha-secret 2>&1
echo "-- with olcPPolicyUseLockout the policy response control says why (an information leak, see slapo-ppolicy(5)):"
cfg 'dn: olcOverlay={0}ppolicy,olcDatabase={1}mdb,cn=config\nchangetype: modify\nreplace: olcPPolicyUseLockout\nolcPPolicyUseLockout: TRUE\n' >/dev/null
lx $NAME ldapwhoami -x -H ldap://localhost -e ppolicy -D uid=asha,$P -w asha-secret 2>&1
echo "-- what the server recorded (read as the admin):"
q $ADMIN -b uid=asha,$P -s base pwdFailureTime pwdAccountLockedTime | sed -E 's/[0-9]{14}(\.[0-9]+)?Z/<time>Z/'
echo "-- Ravi unlocks Asha by deleting pwdAccountLockedTime:"
printf "dn: uid=asha,$P\nchangetype: modify\ndelete: pwdAccountLockedTime\n" | lx $NAME ldapmodify $ADMIN 2>&1 | grep -v '^$'
lx $NAME ldapwhoami -x -H ldap://localhost -D uid=asha,$P -w asha-secret 2>&1
ldap_stop $NAME
```

Output (OpenLDAP 2.6.10 from Debian trixie, Go 1.27.4, go-ldap v3.4.15, docker CLI on rootless Podman 5.4.2, captured 2026-11-29; the script replaces timestamps with `<time>`, and a second run produced identical output):

```text
== 1. Intended use
  input "asha"                           filter (&(uid=asha)(!(employeeType=contractor)))
    -> found=true [uid=asha]
  input "mallory"                        filter (&(uid=mallory)(!(employeeType=contractor)))
    -> found=false []
== 2. Wildcard injection: enumerate everyone
  input "*"                              filter (&(uid=*)(!(employeeType=contractor)))
    -> found=true [uid=asha uid=ravi uid=kabir uid=meera uid=priya]
  input "r*"                             filter (&(uid=r*)(!(employeeType=contractor)))
    -> found=true [uid=ravi]
== 3. Adding a condition: the endpoint becomes a yes/no oracle
  input "ravi)(title=IT*"                filter (&(uid=ravi)(title=IT*)(!(employeeType=contractor)))
    -> found=true [uid=ravi]
  input "ravi)(title=Soft*"              filter (&(uid=ravi)(title=Soft*)(!(employeeType=contractor)))
    -> found=false []
== 4. Closing the filter early is rejected by go-ldap before anything is sent
  input "mallory)(|(uid=mallory"         filter (&(uid=mallory)(|(uid=mallory)(!(employeeType=contractor)))  -> error: LDAP Result Code 201 "Filter Compile Error": ldap: unexpected end of filter
    -> found=false []
  input "x))(|(uid=mallory)"             filter (&(uid=x))(|(uid=mallory))(!(employeeType=contractor)))  -> error: LDAP Result Code 201 "Filter Compile Error": ldap: finished compiling filter with extra at end: (|(uid=mallory))(!(employeeType=contractor)))
    -> found=false []
== 5. Blind extraction through the oracle
  telephoneNumber of ravi: "+918055550102" recovered with 77 yes/no queries
  employeeNumber of ravi: "1002" recovered with 22 yes/no queries
  userPassword of ravi: nothing recovered (28 queries)
== 6. The same inputs, escaped with ldap.EscapeFilter
  input "*"                              filter (&(uid=\2a)(!(employeeType=contractor)))
    -> found=false []
  input "ravi)(title=IT*"                filter (&(uid=ravi\29\28title=IT\2a)(!(employeeType=contractor)))
    -> found=false []
  input "mallory)(|(uid=mallory"         filter (&(uid=mallory\29\28|\28uid=mallory)(!(employeeType=contractor)))
    -> found=false []
  telephoneNumber of ravi: nothing recovered (11 queries)
== 7. DN values need different escaping (ldap.EscapeDN)
  "Shah, Kabir"        EscapeDN -> "Shah\\, Kabir"            EscapeFilter -> "Shah, Kabir"
  "asha,ou=services"   EscapeDN -> "asha\\,ou=services"       EscapeFilter -> "asha,ou=services"
  "#admin"             EscapeDN -> "\\#admin"                 EscapeFilter -> "#admin"
  " ravi "             EscapeDN -> "\\ ravi\\ "               EscapeFilter -> " ravi "
== 8. What the app's bind account can read today
dn: uid=ravi,ou=people,dc=example,dc=com
objectClass: inetOrgPerson
objectClass: posixAccount
uid: ravi
cn: Ravi Menon
sn: Menon
givenName: Ravi
displayName: Ravi Menon
mail: ravi@example.com
title: IT Administrator
employeeNumber: 1002
telephoneNumber: +91 80 5555 0102
uidNumber: 10002
gidNumber: 5000
homeDirectory: /home/ravi
loginShell: /bin/bash

== 9. Least privilege: svc-app may only see the attributes the lookup needs
modifying entry "olcDatabase={1}mdb,cn=config"
olcAccess: {0}to attrs=userPassword by self write by anonymous auth by * none
olcAccess: {1}to dn.subtree="ou=people,dc=example,dc=com" attrs=entry,objectClass,uid,cn,mail,employeeType by dn.exact="cn=svc-app,ou=services,dc=example,dc=com" read by * break
olcAccess: {2}to * by dn.exact="cn=svc-app,ou=services,dc=example,dc=com" none by * break
olcAccess: {3}to * by users read by * none
dn: uid=ravi,ou=people,dc=example,dc=com
objectClass: inetOrgPerson
objectClass: posixAccount
uid: ravi
cn: Ravi Menon
mail: ravi@example.com

-- the same attack, after the ACL change:
  telephoneNumber of ravi: nothing recovered (11 queries)
  employeeNumber of ravi: nothing recovered (11 queries)
  input "ravi"                           filter (&(uid=ravi)(!(employeeType=contractor)))
    -> found=true [uid=ravi]
== 10. Password policy: lock an account after 3 failures (ppolicy overlay)
adding new entry "ou=policies,dc=example,dc=com"
adding new entry "cn=default,ou=policies,dc=example,dc=com"
adding new entry "olcOverlay=ppolicy,olcDatabase={1}mdb,cn=config"
attempt 1, wrong password:   ldap_bind: Invalid credentials (49)
attempt 2, wrong password:   ldap_bind: Invalid credentials (49)
attempt 3, wrong password:   ldap_bind: Invalid credentials (49)
attempt 4, wrong password:   ldap_bind: Invalid credentials (49)
-- now the correct password:
ldap_bind: Invalid credentials (49)
-- with olcPPolicyUseLockout the policy response control says why (an information leak, see slapo-ppolicy(5)):
ldap_bind: Invalid credentials (49); Account locked
-- what the server recorded (read as the admin):
dn: uid=asha,ou=people,dc=example,dc=com
pwdFailureTime: <time>Z
pwdFailureTime: <time>Z
pwdFailureTime: <time>Z
pwdAccountLockedTime: <time>Z

-- Ravi unlocks Asha by deleting pwdAccountLockedTime:
modifying entry "uid=asha,ou=people,dc=example,dc=com"
dn:uid=asha,ou=people,dc=example,dc=com
```

### Reading the output

**Section 1, intended use.** Asha is found; Mallory, a contractor, is not. The endpoint works as designed.

**Section 2, wildcard.** The input `*` returned all five non-contractors and `r*` found Ravi. Even if the real endpoint returned only "found", `a*`, `b*`, … would enumerate every login name in a few hundred requests.

**Section 3, the oracle.** `ravi)(title=IT*` closed the `uid` assertion and added a new one. The filter is perfectly balanced, so no library or server can tell it from a legitimate one. `found=true` for `IT*` and `false` for `Soft*` means the attacker now knows Ravi's title starts with "IT".

**Section 4, unbalanced attempts.** Both attempts to break out of the `&` were rejected by go-ldap's filter compiler ("unexpected end of filter", "finished compiling filter with extra at end"), and nothing was sent to the server. A useful property of this library, not a defence to rely on.

**Section 5, blind extraction.**
- Ravi's telephone number came back as `+918055550102` in 77 queries, and his employee number in 22, using nothing but the found/not-found answer.
- The phone number has no spaces because `telephoneNumber` uses `telephoneNumberSubstringsMatch` ([RFC 4517 §4.2.30](https://www.rfc-editor.org/rfc/rfc4517#section-4.2.30)), which applies "telephoneNumber Insignificant Character Handling" ([RFC 4518 §2.6.3](https://www.rfc-editor.org/rfc/rfc4518#section-2.6.3)): spaces and hyphens are removed before comparing. In a first version of this demo the alphabet included a space, every guess with an extra space also matched, and the loop never ended. Matching rules shape what an attacker can learn.
- `userPassword` yielded nothing: the shared configuration's ACL gives everyone except the entry's owner `none` on it (only anonymous `auth` to allow binds), and an assertion on an attribute you may not search evaluates to Undefined, which never matches. Access control is what stopped this one, not the application.

**Section 6, escaped.** With `ldap.EscapeFilter`, `*` became `\2a`, the parentheses became `\28` and `\29`, and every input was searched for literally as a `uid`. Nothing matched, the extraction stopped after the first round of 11 queries, and the unbalanced input no longer caused an error, because it is just a strange user name.

**Section 7, DN escaping.** `EscapeDN` backslash-escapes the comma, the leading `#` and the leading and trailing spaces; `EscapeFilter` leaves all of them alone because they are not special in filters. `asha,ou=services` passed to a DN template unescaped would change which entry the DN names.

**Section 8, what the bind account sees.** Before any change, `svc-app` could read Ravi's whole entry except his password: phone number, employee number, home directory. Any injection, or any compromise of `svc-app`'s password, exposes all of this for every user. The configuration's general rule `to * by users read` is common, and it is why.

**Section 9, least privilege.** Two rules inserted before the general one restrict `svc-app` to `entry`, `objectClass`, `uid`, `cn`, `mail` and `employeeType` under `ou=people`, and to nothing anywhere else (`by * break` hands every other identity on to the next rule). Read back, Ravi's entry shows only `uid`, `cn` and `mail` (plus `objectClass`). The same extraction now recovered nothing, while the legitimate lookup for `ravi` still works. The lookup needs `employeeType` for the contractor condition, so that attribute stays searchable, and an attacker can still learn who is a contractor; ACLs bound the damage, escaping removes the hole.

**Section 10, password policy.**
- After three wrong passwords, Asha's account was locked (`pwdAccountLockedTime` set), and the fourth attempt and then her correct password both returned `Invalid credentials (49)`.
- The admin's view shows three `pwdFailureTime` values: once the account was locked, the fourth failure was not recorded.
- By default the server does not say *why* the bind failed. The slapo-ppolicy man page: "A client will always receive an LDAP InvalidCredentials response when Binding to a locked account", and the `ppolicy_use_lockout` option (`olcPPolicyUseLockout`) adds the AccountLocked code to the policy response control, but "sending the AccountLocked error code provides useful information to an attacker; sites that are sensitive to security issues should not enable this" ([slapo-ppolicy(5)](https://www.openldap.org/software/man.cgi?query=slapo-ppolicy)). With it enabled, `ldapwhoami -e ppolicy` printed `Account locked`.
- Ravi unlocked Asha by deleting `pwdAccountLockedTime`, and her next bind succeeded. Without that, the lock expires after `pwdLockoutDuration` (300 seconds here).

Lockout cuts both ways: Mallory could not guess Asha's password, but by sending three wrong passwords she locked Asha out. Prefer delays that grow with failures and per-source rate limits in front of the directory, and keep lockout thresholds high enough not to become a denial-of-service tool.

## Hardening a directory

Beyond injection, the directory itself needs the controls covered in earlier chapters:

| Control | Why | Where |
|---|---|---|
| TLS (Transport Layer Security) on every connection, `-ZZ` or LDAPS, with certificate checks | Simple binds send passwords | [[04 - Binds, LDAPS and StartTLS]] |
| Reject empty passwords in the application | Unauthenticated binds succeed as anonymous | [[04 - Binds, LDAPS and StartTLS]] |
| No anonymous search (`to * by users read by * none`, or `olcRequires authc`) | Anonymous enumeration of the whole directory | [[01 - What a Directory Is]] |
| One bind account per application, with ACLs limited to its needs | Injection and credential leaks expose only what that app needs | This chapter |
| `userPassword` unreadable except for `auth` | Hash export enables offline cracking | This chapter, section 5 |
| Size and time limits for non-admin identities (`olcLimits`) | Stops bulk dumps and expensive searches | [[03 - LDAP Operations and Search Filters]] |
| Password policy with lockout or throttling | Online guessing | This chapter |
| Logging binds and searches (`olcLogLevel stats`), alerting on failures and on wide searches | Detecting guessing and enumeration | Debugging section |
| Rotate service account passwords; prefer client certificates (SASL EXTERNAL, a Simple Authentication and Security Layer mechanism) | Static secrets leak | [[04 - Binds, LDAPS and StartTLS]] |

The OWASP cheat sheet lists least privilege and allow-list input validation as additional defences on top of escaping, and adds: "Authenticated LDAP bind establishes an authenticated authorization state; it does not prevent user input from changing a search filter constructed by the application" and "reject empty passwords before binding".

## How it looks in Ory

Kratos, Hydra and Keto do not speak LDAP, so there is no LDAP filter inside Ory to inject into. LDAP code appears around Ory in the integration code you write: a password migration hook that verifies passwords against a directory, or a sync job that reads users from it ([[09 - Sync vs Federation vs Authenticating Against LDAP]]). That code takes an identifier typed on Kratos's login page and must escape it with `ldap.EscapeFilter` (or `EscapeDN` for a direct bind), reject empty passwords, and use a bind account limited to the attributes it needs.

For password guessing on Kratos's own login, a search of the Kratos v26.2.0 source for "lockout" found no account-lockout setting; plan rate limiting at the proxy or ingress in front of Kratos, and treat repeated failures as an alerting signal.

> [!question] Verify against current documentation
> Check the current Kratos configuration reference and Ory Network features for login rate limiting or lockout before relying on this.

## In the homelab

The homelab runs no directory, so there is nothing to harden today. If one is added (see the decision item in [[09 - Sync vs Federation vs Authenticating Against LDAP]]), this chapter's checklist applies from day one: LDAPS only, no anonymous search, one ACL-restricted bind account per consumer, and a password policy.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Login form accepts `*` as a user name, or a "user lookup" returns many users | Unescaped filter input |
| Search errors such as "Bad search filter" or a filter compile error on odd user names | Unescaped input with parentheses; it is a bug and a probe |
| Users with commas or `+` in their names cannot log in, or change the wrong entry | DN built from input without `EscapeDN`, or filter escaping used for DNs |
| A whole team is locked out at once | Password spraying or a misconfigured service retrying an old password, with a low `pwdMaxFailure` |
| Users get "invalid credentials" with the correct password | Account locked; check `pwdAccountLockedTime` |
| Attackers can tell locked accounts from wrong passwords | `olcPPolicyUseLockout` enabled, or the app passes server details to the user |
| Service account can read everything | No per-account ACL; the general `by users read` rule applies |

## Debugging

- **Log the final filter string** (not the user's password) in development and look for unescaped parentheses and asterisks in it.
- **Test with hostile names:** `*`, `)(`, `\`, `a,b`, `#x`, leading and trailing spaces, and non-ASCII.
- **Check what a bind account can see:** `ldapsearch -D <account> -W -b <base> -s base` on a sample entry, as in section 8; repeat after every ACL change.
- **Read the ACLs** from `cn=config` (`olcAccess` on the database) and remember they are evaluated in order: the first matching `to` clause wins unless it ends with `break`.
- **For lockouts,** read `pwdFailureTime`, `pwdAccountLockedTime` and `pwdChangedTime` as the admin, and look for the source of failures in slapd's `stats` log (`conn=… op=… BIND dn=… ` followed by `RESULT … err=49`).

## When to use which defence

| Risk | Primary defence | Additional |
|---|---|---|
| Filter injection | `ldap.EscapeFilter` on every value | Allow-list validation of identifiers; least-privilege bind account |
| DN injection | `ldap.EscapeDN`, or better, search for the DN instead of building it | Same |
| Data exposure through a bind account | Per-account ACLs and size limits | Separate accounts per application |
| Password guessing against the directory | Rate limiting and throttling in front; ppolicy lockout with a sensible threshold | Monitoring and alerts on failures |
| Hash theft | `userPassword` readable by no one | Strong hash schemes (see [[09 - Sync vs Federation vs Authenticating Against LDAP]]) |

## Key takeaways

- Unescaped input in a filter lets attackers enumerate entries with `*` and read attributes one character at a time through any yes/no answer.
- Balanced injections cannot be detected by the library or the server; only escaping prevents them.
- Filters and DNs have different special characters; use `EscapeFilter` and `EscapeDN` for the right context.
- The bind account's ACL decides what an injection or a stolen service password can reveal; give each application only what it needs.
- ppolicy lockout stops online guessing but enables denial of service, and should not reveal "account locked" to clients.
- Directory hardening is a set of layers: TLS, no anonymous access, empty-password checks, per-account ACLs, limits, policies and logging.

## Common misconceptions

- **"Our endpoint only says yes or no, so injection can't leak data."** A yes/no oracle leaks any searchable attribute.
- **"Binding as a service account makes the search safe."** OWASP: authentication does not stop input from changing the filter.
- **"Escaping is the same everywhere."** Filters and DNs have different rules.
- **"The library rejected my injection, so we're safe."** It rejected unbalanced input; balanced injections passed.
- **"Account lockout is always good."** It turns password guessing into a way to lock people out.

## Self-check questions

1. Which characters must be escaped in a filter value, and how?
2. Why could the demo extract Ravi's employee number but not his password, before the ACL change?
3. Why did the recovered phone number contain no spaces?
4. What did the ACL change in section 9 achieve, and what could an attacker still learn afterwards?
5. Why did Asha's correct password fail in section 10, and why is the default "Invalid credentials" answer preferable?
6. A teammate escapes user input with `EscapeFilter` and then builds `uid=<input>,ou=people,dc=example,dc=com` for a direct bind. What is wrong?

> [!success]- Answers
> 1. `(`, `)`, `*`, `\` and NUL, written as `\28`, `\29`, `\2a`, `\5c` and `\00` (RFC 4515). In Go, `ldap.EscapeFilter`.
> 2. `svc-app` could search `employeeNumber` (the general `by users read` rule), but `userPassword` was readable by no one except its owner, so assertions on it evaluated to Undefined and never matched.
> 3. `telephoneNumber` uses telephone-number matching, which ignores spaces and hyphens when comparing.
> 4. `svc-app` could no longer read or search phone numbers, employee numbers and other attributes, so the extraction recovered nothing. The attacker could still enumerate `uid`, `cn` and `mail`, and learn who is a contractor through `employeeType`, which the lookup needs.
> 5. Three failures locked the account, and a locked account rejects even the correct password until it is unlocked or the lockout expires. The generic answer avoids telling an attacker which accounts exist and are locked.
> 6. DN values need DN escaping: `EscapeFilter` leaves `,`, `+` and `#` untouched, so input like `asha,ou=services` changes the DN. Use `EscapeDN`, or search for the user and bind with the DN returned.

## Exercises

1. Add an allow-list check (`^[a-z][a-z0-9.-]{0,31}$`) for the user name before the lookup, and rerun sections 2 to 5 with `escape=false`. Which attacks does it stop, and why do you still want escaping?
2. Add `olcLimits: dn.exact="cn=svc-app,ou=services,dc=example,dc=com" size=5` to the database and repeat the `*` search. What does the client see?
3. Change the ppolicy to `pwdMaxFailure: 0` (no lockout) and add `pwdMinDelay: 2` and `pwdMaxDelay: 30` (exponential delay after failures, available in OpenLDAP 2.6 ppolicy). Time four failed binds.
4. Write an injection test for a Go function that builds a filter, with the hostile names from the Debugging section, that fails if any of them changes the number of entries returned.

## What changed in your mental model?

Before: LDAP injection is a niche variant of SQL injection that needs a broken filter to work. After: well-formed injected conditions turn any yes/no endpoint into a data extraction oracle, the library cannot tell them from legitimate filters, and the only fixes are context-correct escaping plus a bind account that cannot see more than it needs. And the server-side defences against guessing (lockout) need as much care as the application code, because they can be turned against users.

## Can you explain this to a teammate?

A teammate says: "Our self-service 'forgot password' page only answers 'if this account exists, we sent an email', so LDAP injection can't hurt us." Using sections 3 and 5 of the demo output, explain in two minutes why it can, and which two changes stop it.

## Red-team this design

> An internal "who is on call?" page lets anyone on the intranet type a name. It builds `(&(cn=*INPUT*)(objectClass=person))`, binds with the directory's `cn=admin` account because "it always works", returns the first 50 matches with phone numbers, and logs every query with the full filter. The directory has a ppolicy with `pwdMaxFailure: 3` and `olcPPolicyUseLockout: TRUE`, and the same `cn=admin` password is stored in the page's Git repository.

What can go wrong?

> [!success]- Discussion
> - **No escaping:** `*)(userPassword=*` or `*)(employeeNumber=1*` turn the page into an oracle; `*` dumps everyone.
> - **`cn=admin` as bind account:** slapd.access(5) warns "the rootdn can always read and write EVERYTHING!", so injection can read `userPassword` hashes (filters on it work for the admin); the stored password in Git hands an attacker full write access to the directory.
> - **50 results with phone numbers to anyone on the intranet:** bulk data exposure even without injection; needs authentication and limits.
> - **Logging full filters:** fine for filters, but injected filters may contain guessed secrets; logs need access control and retention.
> - **Lockout of 3 with `UseLockout`:** anyone can lock out on-call engineers during an incident by guessing their passwords three times, and the server tells them it worked.
> - Better: escape input, a dedicated read-only account with ACLs for `cn`, `mail` and an on-call phone attribute only, authentication for the page, size limits, the admin password rotated and removed from Git, and a higher lockout threshold with throttling and `UseLockout` off.

## Common interview and system-design question

*"How would you prevent LDAP injection in a login service, and what else would you do to secure the directory behind it?"* A strong answer: escape every value with a library encoder for the right context (filter or DN), validate identifiers against an allow-list, never build filters with string formatting, reject empty passwords, and search for the DN rather than building it. Then defence in depth: a dedicated bind account with ACLs limited to the attributes the service needs, `userPassword` readable by nobody, size and time limits, TLS with certificate validation, rate limiting and throttling for logins with alerting, and a lockout policy that does not leak state. Strong candidates explain blind extraction and why balanced injections are undetectable by the server.

## What to build next

Write a small Go package `safefilter` that builds filters from a typed tree (`And(Eq("uid", input), Not(Eq("employeeType", "contractor")))`) and escapes every value, so the application never handles filter strings, then port the demo's lookup to it and rerun the attack. Then read [[09 - Sync vs Federation vs Authenticating Against LDAP]], where a Kratos password migration hook needs exactly this.

**Next:** [[09 - Sync vs Federation vs Authenticating Against LDAP]]
