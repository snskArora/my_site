#iam-ory #protocols

# LDAP operations and search filters

> [!abstract] What you will learn
> - The ten LDAP operations (bind, unbind, search, compare, add, delete, modify, modify DN, abandon, extended) and the result codes an integration must handle.
> - The parameters of a search: base DN, scope (`base`, `one`, `sub`), alias dereferencing, size and time limits, the attribute list and the special lists `1.1`, `*` and `+`.
> - Every filter form in RFC 4515 (equality, substring, presence, ordering, approximate, extensible, and, or, not), how to escape values, and the three-valued logic that makes `(!(x=y))` surprising.
> - Why a modify is all-or-nothing but a sequence of operations is not.
> - How to page through large results with the simple paged results control, and why size limits exist.
> - What referrals and continuation references are, and why most applications should not chase them.

## The problem

Every LDAP (Lightweight Directory Access Protocol) integration is a handful of operations with a handful of parameters, and most outages and security bugs come from getting one of them subtly wrong. A login integration with the wrong scope finds nobody. A sync job without paging silently stops at 1,000 users in Active Directory and deletes the rest from the target system. A filter that looks right returns everyone because of an unescaped `*`. A NOT filter returns nothing because the server could not evaluate the inner part. A provisioning job assumes "add user, then add to groups" happened together, and leaves a half-created account.

This chapter goes through the protocol operations defined in [RFC 4511](https://www.rfc-editor.org/rfc/rfc4511) and the filter language defined in [RFC 4515](https://www.rfc-editor.org/rfc/rfc4515), and runs each against a real server.

## The operations

An LDAP session is one TCP connection carrying a sequence of request and response messages. Each request has a message ID; the responses carry the same ID ([RFC 4511 §4.1.1](https://www.rfc-editor.org/rfc/rfc4511#section-4.1.1)), so a client can have several operations outstanding on one connection.

| Operation | What it does | RFC 4511 | Typical IAM use |
|---|---|---|---|
| Bind | Authenticates the connection as a DN (distinguished name, an entry's full name) with a password (simple) or through SASL (Simple Authentication and Security Layer) | [§4.2](https://www.rfc-editor.org/rfc/rfc4511#section-4.2) | Service account login; checking a user's password ([[04 - Binds, LDAPS and StartTLS]]) |
| Unbind | Tells the server the client is done, then closes | [§4.3](https://www.rfc-editor.org/rfc/rfc4511#section-4.3) | End of a session |
| Search | Finds entries under a base DN that match a filter, returning chosen attributes | [§4.5](https://www.rfc-editor.org/rfc/rfc4511#section-4.5) | Finding a user by login name, listing groups |
| Compare | Asks whether an entry has a given attribute value; answer is true or false | [§4.10](https://www.rfc-editor.org/rfc/rfc4511#section-4.10) | Checking one value without reading it |
| Add | Creates an entry; the parent must exist | [§4.7](https://www.rfc-editor.org/rfc/rfc4511#section-4.7) | Provisioning a joiner |
| Delete | Removes a leaf entry | [§4.8](https://www.rfc-editor.org/rfc/rfc4511#section-4.8) | Removing a leaver |
| Modify | Applies a list of add, delete and replace changes to one entry, atomically | [§4.6](https://www.rfc-editor.org/rfc/rfc4511#section-4.6) | Changing attributes, group membership |
| Modify DN | Renames an entry or moves it under a new parent | [§4.9](https://www.rfc-editor.org/rfc/rfc4511#section-4.9) | Renames and moves ([[02 - The LDAP Data Model]]) |
| Abandon | Asks the server to stop an outstanding operation; no response | [§4.11](https://www.rfc-editor.org/rfc/rfc4511#section-4.11) | Cancelling a long search |
| Extended | A named operation identified by an OID (object identifier) | [§4.12](https://www.rfc-editor.org/rfc/rfc4511#section-4.12) | StartTLS, Password Modify ([RFC 3062](https://www.rfc-editor.org/rfc/rfc3062)), "Who am I?" ([RFC 4532](https://www.rfc-editor.org/rfc/rfc4532)) |

**Controls** extend any operation: a request control is attached to a request (paging, server-side sorting, "manage DSA IT"), and a response control comes back with the result. Each has an OID and a criticality flag; a server that does not support a *critical* control must refuse the operation rather than ignore it ([RFC 4511 §4.1.11](https://www.rfc-editor.org/rfc/rfc4511#section-4.1.11)). The root DSE lists supported controls in `supportedControl`.

### Result codes worth knowing

Every response carries a result code from [RFC 4511 Appendix A](https://www.rfc-editor.org/rfc/rfc4511#appendix-A). Handle at least these:

| Code | Name | Meaning for your code |
|---|---|---|
| 0 | `success` | Done |
| 4 | `sizeLimitExceeded` | More entries matched than the limit allowed; you got a partial result |
| 5, 6 | `compareFalse`, `compareTrue` | The answer to a Compare, not an error |
| 10 | `referral` | The entry is held by another server; a URL is attached |
| 16 | `noSuchAttribute` | A modify tried to delete a value that is not there |
| 19 | `constraintViolation` | Schema or policy constraint, for example single-valued, or a password policy rule |
| 32 | `noSuchObject` | The base or target DN does not exist, or you may not see it |
| 49 | `invalidCredentials` | Wrong password, unknown DN, or a locked account on some servers |
| 50 | `insufficientAccessRights` | Access control said no |
| 53 | `unwillingToPerform` | The server refuses on principle, for example an unauthenticated bind |
| 65 | `objectClassViolation` | The entry would break the schema |
| 66 | `notAllowedOnNonLeaf` | Delete or rename of an entry that has children |
| 68 | `entryAlreadyExists` | Add of an existing DN |

## Search, parameter by parameter

A search request has eight fields ([RFC 4511 §4.5.1](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1)):

- **baseObject**: the DN to start from.
- **scope**: `baseObject` (only the base entry), `singleLevel` (only its immediate children, often written `one`) or `wholeSubtree` (the base and everything below, `sub`).
- **derefAliases**: whether to follow alias entries. Use `never` unless you use aliases deliberately.
- **sizeLimit**: the maximum number of entries to return; zero means no client-requested limit. RFC 4511 adds that "Servers may also enforce a maximum number of entries to return" ([§4.5.1.4](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.4)). OpenLDAP's default is 500 (`olcSizeLimit`); Active Directory's `MaxPageSize` defaults to 1,000 ([[06 - Active Directory for IAM Engineers]]).
- **timeLimit**: the maximum seconds the server should spend.
- **typesOnly**: return attribute names without values.
- **filter**: which entries match (below).
- **attributes**: which attributes to return. An empty list or `*` means all user attributes; `+` means all operational attributes (an extension most servers support); the special OID `1.1` alone means no attributes, which is the efficient way to ask "which entries match?" ([§4.5.1.8](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.8)).

The server answers with zero or more `SearchResultEntry` messages, zero or more `SearchResultReference` messages (continuation references, below), and one final `SearchResultDone` carrying the result code.

## Filters

A filter is a tree of conditions, written in the string form of RFC 4515 with prefix notation and parentheses around every item:

| Form | Example | True when |
|---|---|---|
| Equality | `(uid=asha)` | Some value equals the assertion under the attribute's equality matching rule |
| Substring | `(cn=K*)`, `(mail=*@example.com)`, `(cn=a*r*o)` | Some value matches the pattern under the substring rule |
| Presence | `(mail=*)` | The entry has the attribute at all |
| Greater or equal, less or equal | `(uidNumber>=10004)` | Ordering rule says so. There is no `>` or `<` |
| Approximate | `(cn~=Asha Rau)` | A server-defined "sounds like" algorithm says so ([§4.5.1.7.6](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.7.6)) |
| Extensible | `(cn:caseExactMatch:=Asha Rao)`, `(ou:dn:=services)` | A named matching rule says so, optionally also testing the RDN values in the entry's DN (`:dn`) |
| And, or, not | `(&(a)(b))`, `(\|(a)(b))`, `(!(a))` | Boolean combinations |

### Escaping

The characters `*`, `(`, `)`, `\` and NUL have meaning in a filter string, so inside a value they must be written as a backslash and two hex digits: `\2a`, `\28`, `\29`, `\5c`, `\00` ([RFC 4515 §3](https://www.rfc-editor.org/rfc/rfc4515#section-3)). RFC 4515's own example: a filter for a `cn` containing a literal asterisk is `(cn=*\2a*)`. Any filter built from user input without this escaping is injectable; [[08 - LDAP Injection and Directory Security]] shows the attacks.

### Three-valued logic

RFC 4511 requires servers to evaluate filters with three values, TRUE, FALSE and Undefined, and to return only entries for which the filter is TRUE ([§4.5.1.7](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.7)). An item is Undefined when "the server would not be able to determine whether the assertion value matches an entry", for example an unknown attribute type, an attribute without the needed matching rule, or an invalid assertion value. NOT does not rescue it: "A filter of the 'not' choice is TRUE if the filter being negated is FALSE, FALSE if it is TRUE, and Undefined if it is Undefined." And servers "MUST NOT return errors" for these cases. A typo in an attribute name therefore produces an empty result, not an error, and a negation of it is empty too. An attribute that is merely *absent* from an entry makes an equality item FALSE, not Undefined, so `(!(employeeType=contractor))` matches people who have no `employeeType` at all.

## Atomicity: one modify, yes; several operations, no

A modify request carries a list of changes to one entry, and "The entire list of modifications MUST be performed in the order they are listed as a single atomic operation" ([RFC 4511 §4.6](https://www.rfc-editor.org/rfc/rfc4511#section-4.6)). If any change fails, none is applied. Two separate operations, such as adding a user and then adding them to a group, are independent: the second can fail after the first succeeded. Write provisioning so that every step can be retried and a reconciler can finish half-done work ([[04 - Provisioning Strategies]]).

## Paging

A search for 20,000 users would hit the server's size limit and hold one giant result in memory on both sides. The **simple paged results control** (OID `1.2.840.113556.1.4.319`, [RFC 2696](https://www.rfc-editor.org/rfc/rfc2696), an Informational RFC written by engineers from Microsoft and Netscape and supported by almost every server) splits it: the client asks for a page size, the server returns that many entries and an opaque cookie, and the client repeats the same search with the cookie until "The cookie MUST be set to an empty value if there are no more entries to return" ([RFC 2696 §3](https://www.rfc-editor.org/rfc/rfc2696#section-3)). A sync job that does not page is a sync job that silently stops at the server's limit.

## Referrals

One directory server can hold only part of the tree and point to another server for the rest. When a search reaches such a point, the server returns a **continuation reference** (a `SearchResultReference` with LDAP URLs) for that subtree. When the base DN itself is held elsewhere, the operation fails with result 10, `referral`, and a URL ([RFC 4511 §4.1.10](https://www.rfc-editor.org/rfc/rfc4511#section-4.1.10), [§4.5.3](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.3)). The client may follow them by opening a new connection to the named server. RFC 4511 requires clients that follow references to protect against loops: "They MUST NOT repeatedly contact the same server for the same request with the same parameters."

> [!warning] Trap: chasing referrals
> Following a referral means connecting to a server named by the directory's data, often with the same credentials. Most applications should turn referral chasing off, search the right server directly (in Active Directory, the global catalog for forest-wide searches), and treat a referral as a configuration error. Microsoft documents both halves of the problem for Active Directory: a subtree search returns "referrals to any subordinate domains that are direct descendants of the directory server domain", and with chasing on, "If the referral is to an object in a different domain or forest, the underlying LDAP API will attempt to use the current credentials to bind to the target of the referral" ([Referrals, Microsoft Learn](https://learn.microsoft.com/en-us/windows/win32/ad/referrals), read 2026-11-29). [[06 - Active Directory for IAM Engineers]] covers the global catalog and shows the references a domain controller returns.

## Seeing it: every operation and filter against a live server

The demo uses the shared Example Corp directory ([[01 - What a Directory Is]]). One Go program binds twice, once as the read-only service account `svc-app` and once as the administrator, and walks through scopes, fourteen filters, a size limit, paging, compare, a sequence of writes with their result codes, a referral, and the "Who am I?" extended operation.

`main.go` (Go 1.27.4, `github.com/go-ldap/ldap/v3` v3.4.15):

```go
package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/go-ldap/ldap/v3"
)

const base = "dc=example,dc=com"

func dial(dn, pw string) *ldap.Conn {
	c, err := ldap.DialURL(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	if err := c.Bind(dn, pw); err != nil {
		log.Fatal(err)
	}
	return c
}

func code(err error) string {
	if err == nil {
		return "0 success"
	}
	var le *ldap.Error
	if errors.As(err, &le) {
		return fmt.Sprintf("%d %s", le.ResultCode, ldap.LDAPResultCodeMap[le.ResultCode])
	}
	return err.Error()
}

func rdns(entries []*ldap.Entry) string {
	var out []string
	for _, e := range entries {
		out = append(out, strings.SplitN(e.DN, ",", 2)[0])
	}
	if len(out) == 0 {
		return "(none)"
	}
	return strings.Join(out, " ")
}

func search(c *ldap.Conn, b string, scope int, filter string, size int, attrs ...string) (*ldap.SearchResult, error) {
	return c.Search(ldap.NewSearchRequest(b, scope, ldap.NeverDerefAliases, size, 0, false, filter, attrs, nil))
}

func main() {
	svc := dial("cn=svc-app,ou=services,dc=example,dc=com", "svc-app-secret")
	defer svc.Close()
	admin := dial("cn=admin,dc=example,dc=com", "admin-secret")
	defer admin.Close()

	fmt.Println("== 1. Scope, from base ou=people")
	for _, s := range []int{ldap.ScopeBaseObject, ldap.ScopeSingleLevel, ldap.ScopeWholeSubtree} {
		res, err := search(svc, "ou=people,"+base, s, "(objectClass=*)", 0, "1.1")
		fmt.Printf("%-10s %d entries  %s\n", ldap.ScopeMap[s], len(res.Entries), code(err))
	}

	fmt.Println("== 2. Filters (base dc=example,dc=com, scope sub)")
	for _, f := range []string{
		"(uid=asha)",
		"(cn=K*)",
		"(uidNumber>=10004)",
		"(cn~=Asha Rau)",
		"(&(objectClass=inetOrgPerson)(title=Software Engineer))",
		"(|(uid=asha)(uid=ravi))",
		"(&(objectClass=inetOrgPerson)(!(employeeType=contractor)))",
		"(&(objectClass=inetOrgPerson)(!(uidNumber=abc)))",
		"(&(objectClass=inetOrgPerson)(!(uidNumber=10001)))",
		"(ou:dn:=services)",
		"(cn:caseExactMatch:=asha rao)",
		"(cn:caseExactMatch:=Asha Rao)",
		"(cn=*\\2a*)",
		"(uid=asha",
	} {
		res, err := search(svc, base, ldap.ScopeWholeSubtree, f, 0, "1.1")
		if err != nil {
			fmt.Printf("%-58s -> %s\n", f, code(err))
			continue
		}
		fmt.Printf("%-58s -> %s\n", f, rdns(res.Entries))
	}

	fmt.Println("== 3. Size limit 2 on a search that matches 6 people")
	res, err := search(svc, "ou=people,"+base, ldap.ScopeSingleLevel, "(objectClass=inetOrgPerson)", 2, "1.1")
	fmt.Printf("got %d entries, result %s\n", len(res.Entries), code(err))

	fmt.Println("== 4. Simple paged results control (RFC 2696), page size 2")
	paging := ldap.NewControlPaging(2)
	for page := 1; ; page++ {
		req := ldap.NewSearchRequest("ou=people,"+base, ldap.ScopeSingleLevel, ldap.NeverDerefAliases, 0, 0, false,
			"(objectClass=inetOrgPerson)", []string{"1.1"}, []ldap.Control{paging})
		r, err := svc.Search(req)
		if err != nil {
			log.Fatal(err)
		}
		ctrl, _ := ldap.FindControl(r.Controls, ldap.ControlTypePaging).(*ldap.ControlPaging)
		fmt.Printf("page %d: %-24s cookie=%d bytes\n", page, rdns(r.Entries), len(ctrl.Cookie))
		if len(ctrl.Cookie) == 0 {
			break
		}
		paging.SetCookie(ctrl.Cookie)
	}

	fmt.Println("== 5. Compare")
	for _, c := range [][3]string{
		{"uid=asha,ou=people," + base, "title", "Software Engineer"},
		{"uid=asha,ou=people," + base, "title", "CEO"},
		{"uid=asha,ou=people," + base, "userPassword", "asha-secret"},
	} {
		ok, err := svc.Compare(c[0], c[1], c[2])
		result := code(err)
		if err == nil && ok {
			result = "6 compareTrue"
		} else if err == nil {
			result = "5 compareFalse"
		}
		fmt.Printf("compare %s %s=%q -> %s\n", strings.SplitN(c[0], ",", 2)[0], c[1], c[2], result)
	}

	fmt.Println("== 6. Writes as cn=admin")
	zoya := "uid=zoya,ou=people," + base
	add := ldap.NewAddRequest(zoya, nil)
	add.Attribute("objectClass", []string{"inetOrgPerson"})
	add.Attribute("cn", []string{"Zoya Khan"})
	add.Attribute("sn", []string{"Khan"})
	add.Attribute("title", []string{"Intern"})
	fmt.Println("add", strings.SplitN(zoya, ",", 2)[0], "->", code(admin.Add(add)))
	fmt.Println("add again                ->", code(admin.Add(add)))

	m := ldap.NewModifyRequest(zoya, nil)
	m.Replace("title", []string{"Software Engineer"})
	m.Delete("telephoneNumber", []string{"+91 80 5555 0199"})
	fmt.Println("modify: replace title + delete a phone number she does not have ->", code(admin.Modify(m)))
	r2, _ := search(admin, zoya, ldap.ScopeBaseObject, "(objectClass=*)", 0, "title")
	fmt.Println("  title is still:", r2.Entries[0].GetAttributeValue("title"))

	m = ldap.NewModifyRequest(zoya, nil)
	m.Replace("title", []string{"Software Engineer"})
	m.Add("mail", []string{"zoya@example.com"})
	fmt.Println("modify: replace title + add mail ->", code(admin.Modify(m)))

	fmt.Println("modrdn uid=zoya -> uid=zoya.khan ->", code(admin.ModifyDN(ldap.NewModifyDNRequest(zoya, "uid=zoya.khan", true, ""))))
	fmt.Println("delete ou=people (has children) ->", code(admin.Del(ldap.NewDelRequest("ou=people,"+base, nil))))
	fmt.Println("delete uid=zoya.khan ->", code(admin.Del(ldap.NewDelRequest("uid=zoya.khan,ou=people,"+base, nil))))

	fmt.Println("== 7. Referrals")
	ref := ldap.NewAddRequest("ou=partners,"+base, []ldap.Control{ldap.NewControlManageDsaIT(true)})
	ref.Attribute("objectClass", []string{"referral", "extensibleObject"})
	ref.Attribute("ou", []string{"partners"})
	ref.Attribute("ref", []string{"ldap://ldap.partner.example.net/ou=people,dc=partner,dc=example,dc=net"})
	fmt.Println("add referral entry ou=partners (ManageDsaIT) ->", code(admin.Add(ref)))
	r3, err := search(svc, base, ldap.ScopeSingleLevel, "(objectClass=*)", 0, "1.1")
	fmt.Printf("one-level search of %s -> entries: %s; references: %v; %s\n", base, rdns(r3.Entries), r3.Referrals, code(err))
	_, err = search(svc, "uid=someone,ou=partners,"+base, ldap.ScopeBaseObject, "(objectClass=*)", 0, "1.1")
	fmt.Println("base search below ou=partners ->", code(err))
	if le, ok := err.(*ldap.Error); ok && le.Packet != nil && len(le.Packet.Children) > 1 {
		resp := le.Packet.Children[1]
		if len(resp.Children) > 3 {
			fmt.Println("  referral URL:", resp.Children[3].Children[0].Value)
		}
	}

	fmt.Println("== 8. Who am I? (RFC 4532)")
	who, err := svc.WhoAmI(nil)
	fmt.Println("authzid:", who.AuthzID, code(err))
}
```

`run.sh`:

```bash
#!/usr/bin/env bash
# Every LDAP operation and the main filter forms, with their result codes.
set -u
cd "$(dirname "$0")"
source ../06-00-openldap/lib.sh
NAME=u07-ldap-03 PORT=20721
ldap_build && ldap_start $NAME $PORT || exit 1
go build -o bin/operations . || exit 1
./bin/operations "ldap://127.0.0.1:$PORT"
echo "== 9. The same referral, seen by ldapsearch"
lx $NAME ldapsearch -x -H ldap://localhost -D cn=svc-app,ou=services,dc=example,dc=com -w svc-app-secret \
  -o ldif_wrap=no -b dc=example,dc=com -s one '(objectClass=organizationalUnit)' 1.1 | grep -E '^(dn|ref|# search|result|# numRef)'
ldap_stop $NAME
```

Output (OpenLDAP 2.6.10+dfsg-1, Go 1.27.4, go-ldap v3.4.15, captured 2026-11-29; two consecutive runs produced identical output, because the directory is reloaded from LDIF on every start and nothing in this output is random):

```text
== 1. Scope, from base ou=people
Base Object 1 entries  0 success
Single Level 6 entries  0 success
Whole Subtree 7 entries  0 success
== 2. Filters (base dc=example,dc=com, scope sub)
(uid=asha)                                                 -> uid=asha
(cn=K*)                                                    -> uid=kabir
(uidNumber>=10004)                                         -> uid=meera uid=priya uid=mallory
(cn~=Asha Rau)                                             -> uid=asha
(&(objectClass=inetOrgPerson)(title=Software Engineer))    -> uid=asha uid=kabir
(|(uid=asha)(uid=ravi))                                    -> uid=asha uid=ravi
(&(objectClass=inetOrgPerson)(!(employeeType=contractor))) -> uid=asha uid=ravi uid=kabir uid=meera uid=priya
(&(objectClass=inetOrgPerson)(!(uidNumber=abc)))           -> (none)
(&(objectClass=inetOrgPerson)(!(uidNumber=10001)))         -> uid=ravi uid=kabir uid=meera uid=priya uid=mallory
(ou:dn:=services)                                          -> ou=services cn=svc-app cn=svc-sync
(cn:caseExactMatch:=asha rao)                              -> (none)
(cn:caseExactMatch:=Asha Rao)                              -> uid=asha
(cn=*\2a*)                                                 -> (none)
(uid=asha                                                  -> 201 Filter Compile Error
== 3. Size limit 2 on a search that matches 6 people
got 2 entries, result 4 Size Limit Exceeded
== 4. Simple paged results control (RFC 2696), page size 2
page 1: uid=asha uid=ravi        cookie=8 bytes
page 2: uid=kabir uid=meera      cookie=8 bytes
page 3: uid=priya uid=mallory    cookie=0 bytes
== 5. Compare
compare uid=asha title="Software Engineer" -> 6 compareTrue
compare uid=asha title="CEO" -> 5 compareFalse
compare uid=asha userPassword="asha-secret" -> 50 Insufficient Access Rights
== 6. Writes as cn=admin
add uid=zoya -> 0 success
add again                -> 68 Entry Already Exists
modify: replace title + delete a phone number she does not have -> 16 No Such Attribute
  title is still: Intern
modify: replace title + add mail -> 0 success
modrdn uid=zoya -> uid=zoya.khan -> 0 success
delete ou=people (has children) -> 66 Not Allowed On Non Leaf
delete uid=zoya.khan -> 0 success
== 7. Referrals
add referral entry ou=partners (ManageDsaIT) -> 0 success
one-level search of dc=example,dc=com -> entries: ou=groups ou=people ou=services; references: [ldap://ldap.partner.example.net/ou=people,dc=partner,dc=example,dc=net??base]; 0 success
base search below ou=partners -> 10 Referral
  referral URL: ldap://ldap.partner.example.net/uid=someone,ou=people,dc=partner,dc=example,dc=net??base
== 8. Who am I? (RFC 4532)
authzid: dn:cn=svc-app,ou=services,dc=example,dc=com 0 success
== 9. The same referral, seen by ldapsearch
dn: ou=people,dc=example,dc=com
dn: ou=groups,dc=example,dc=com
dn: ou=services,dc=example,dc=com
# search reference
ref: ldap://ldap.partner.example.net/ou=people,dc=partner,dc=example,dc=net??base
# search result
result: 0 Success
# numReferences: 1
```

### Reading the output

**Section 1, scope.** From `ou=people`, `base` returned only the OU itself, `one` returned the six people below it, and `sub` returned seven: the OU plus the six. A login integration configured with `one` on `dc=example,dc=com` finds nobody, because the people are two levels down; one configured with `sub` on `dc=example,dc=com` searches service accounts too. Choose the narrowest base and scope that covers the users.

**Section 2, filters, line by line.**
- `(cn=K*)` is a substring filter with only an initial part.
- `(uidNumber>=10004)` uses the integer ordering rule. A `>=` on an attribute without an ordering rule would be Undefined and match nothing.
- `(cn~=Asha Rau)` matched `Asha Rao`. Approximate matching is "locally-defined", so OpenLDAP's phonetic algorithm accepts it; another server might treat it as equality. Never use `~=` for security decisions.
- The NOT over `employeeType=contractor` returned five people, including those with no `employeeType` at all: for them the inner item is FALSE, so the NOT is TRUE.
- The NOT over `(uidNumber=abc)` returned *nobody*. `abc` is not a valid Integer, so the inner item is Undefined for every entry, and NOT Undefined is Undefined. The server returned no error, exactly as RFC 4511 requires. Compare the next line, where `(uidNumber=10001)` is valid and the NOT returned the other five.
- `(ou:dn:=services)` is an extensible match with `:dn`: it matched the entries whose DN contains `ou=services`, including the OU itself, without any `ou` attribute on the service accounts.
- `(cn:caseExactMatch:=…)` overrides the attribute's default case-insensitive rule with an exact one, so only the correctly capitalised value matched.
- `(cn=*\2a*)` looks for a literal asterisk in `cn` and found none. Without the escape, `(cn=***)` would be a presence-like filter matching everyone.
- `(uid=asha` never reached the server. Code 201 is not an LDAP result code; it is go-ldap's own "filter compile error", raised while encoding the filter into BER (Basic Encoding Rules, LDAP's binary wire format). Malformed filters are caught by the client, so they never appear in server logs.

**Section 3, size limit.** The search asked for at most two entries. The server returned two and then result 4, `sizeLimitExceeded`. Code that treats any non-zero result as "no results", or ignores it, is wrong in both directions: the two entries are real, and the rest exist.

**Section 4, paging.** Three requests, each returning two entries and a cookie, until the server sent an empty cookie. The cookie is opaque (8 bytes from OpenLDAP); never parse it, and send it back on the same connection, because some servers tie it to the connection. OpenLDAP does: a check on 2026-12-04 (the same server and library) that sent the page-1 cookie on a second connection got result 2, `protocolError`, "paged results cookie is invalid".

**Section 5, compare.** The server answered with result codes 6 (`compareTrue`) and 5 (`compareFalse`), which go-ldap turns into a boolean. Comparing `userPassword` failed with 50, because the access rule gives the service account no access at all to passwords (`by * none` in `config.ldif`). That is the right rule: a compare on `userPassword` is a password-guessing oracle, and some servers that allow it can also be asked to compare against a stored hash.

**Section 6, writes.**
- A second add of the same DN failed with 68.
- The first modify had two changes: replace `title`, and delete a `telephoneNumber` value Zoya does not have. The delete failed with 16, `noSuchAttribute`, and the title is still `Intern`: the replace was rolled back, because the change list is one atomic operation.
- The second modify, with two valid changes, succeeded as a unit.
- `modrdn` renamed her; deleting `ou=people` failed with 66 because it has children, as RFC 4511 §4.8 requires ("Only leaf entries … can be deleted with this operation"); deleting Zoya succeeded.
- None of these operations was atomic with respect to the others. A crash between the add and the second modify would leave Zoya with the title `Intern` and no mail address.

**Section 7, referrals.** Adding a referral object needed the `ManageDsaIT` control ([RFC 3296](https://www.rfc-editor.org/rfc/rfc3296)), which tells the server to treat the referral entry as a normal entry instead of acting on it. Then:
- A one-level search from the root returned the three real OUs and one continuation reference for `ou=partners`. The URL ends in `??base`, because RFC 4511 §4.5.3 says that "If the originating search scope was singleLevel, the <scope> part of the LDAP URL will be 'base'".
- A base search for an entry *below* the referral point failed with result 10, and the server rewrote the URL to the target name on the partner server, `uid=someone,ou=people,dc=partner,dc=example,dc=net`.
- The service account's credentials would be sent to `ldap.partner.example.net` by any client set to chase referrals automatically.

**Section 8, "Who am I?".** The extended operation returned the identity the server associated with the connection, in the `dn:` form of an authorization identity. It is the quickest way to check which identity a connection is really bound as, especially after SASL binds ([[04 - Binds, LDAPS and StartTLS]]).

## How it looks in Ory

Ory does not speak LDAP, but the same design problems reappear in its HTTP admin APIs, and the habits transfer:

- **Paging.** Kratos's `GET /admin/identities` and Hydra's list endpoints are paginated with page tokens returned in `Link` headers. A sync job from a directory into Kratos needs both the RFC 2696 loop on the LDAP side and the page-token loop on the Kratos side ([[10 - Admin APIs and Identity Management]]).
- **Atomicity.** Creating a Kratos identity is one atomic request, but creating it and then writing Keto relationships for its groups is two systems and two requests. The same retry-and-reconcile discipline applies ([[09 - Sync vs Federation vs Authenticating Against LDAP]]).
- **Filters.** Kratos's admin list supports a few exact filters (for example `ids` and `credentials_identifier`) and one experimental similarity filter (`preview_credentials_identifier_similar`, documented in `identity/handler.go` as one that "WILL BE REMOVED"), not a filter language. Look users up by identifier, never by building a query string from input.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Login finds no users | Base DN too low or too high, or scope `one` where the users are deeper; or a filter attribute typo, which evaluates to Undefined without an error |
| Sync stops at exactly 500 or 1,000 users | No paging; the server's size limit (OpenLDAP 500, AD `MaxPageSize` 1,000) cut the result |
| Sync deletes users from the target system | It treated a `sizeLimitExceeded` partial result as the full list |
| A NOT filter returns nothing | The negated item is Undefined (unknown attribute, invalid value) |
| Search returns everyone | Unescaped `*` or filter injection from user input |
| Searches hang or fail at the domain root in AD | Referral chasing to other partitions; disable chasing, use a narrower base, or use the global catalog |
| Half-provisioned accounts | Several operations assumed to be one transaction |
| Paging fails on the second page | The cookie was sent on a different connection, or the search parameters changed between pages |

## Debugging

- **Echo the exact search.** Log base, scope, filter and attribute list for every search your application sends (with values redacted if needed), and replay it with `ldapsearch -x -H … -b BASE -s SCOPE 'FILTER' attrs`.
- **Use `1.1` to count.** `ldapsearch … 1.1 | grep -c '^dn:'` tells you how many entries match without transferring attributes.
- **Read the result code, not just the entries.** `ldapsearch` prints `result: 4 Size limit exceeded` at the end; many libraries return both entries and an error.
- **Test the filter pieces separately.** If `(&(a)(b)(!(c)))` returns nothing, run `(a)`, `(b)` and `(c)` alone to find the Undefined or FALSE part.
- **Check the server log** for the filter as the server parsed it (OpenLDAP logs `filter="…"` at the `stats` level, as in [[01 - What a Directory Is]]).

## When to use which search

| Need | Use |
|---|---|
| Does this DN exist, and read it | Base search on the DN with filter `(objectClass=*)` |
| Find a user by login name | Subtree search under the people OU with an escaped equality filter on the login attribute, size limit 2 (more than one match is an error) |
| List every user | Subtree search with the paged results control |
| Check one value without reading attributes | Compare, if access rules allow it |
| Find which identity a connection is bound as | "Who am I?" extended operation |
| Search across an AD forest | The global catalog (port 3268 or 3269), not referral chasing |

## Key takeaways

- LDAP has ten operations; search, bind, modify and add do most of the work, and controls and extended operations add the rest.
- A search is base DN plus scope plus filter plus attribute list. Pick the narrowest base and scope, and ask for `1.1` when you only need DNs.
- Filters use prefix notation and three-valued logic. Unknown attributes and invalid values make items Undefined, silently, and NOT does not fix it.
- Escape `*`, `(`, `)`, `\` and NUL in filter values as `\2a`, `\28`, `\29`, `\5c`, `\00`.
- One modify is atomic; a sequence of operations is not. Make provisioning retryable.
- Page with RFC 2696 and treat `sizeLimitExceeded` as a partial result, never as the full list.
- Referrals point to other servers; most applications should not chase them.

## Common misconceptions

- **"A filter with a typo returns an error."** It returns zero entries and success.
- **"`(!(attr=value))` returns everything that doesn't match."** It returns entries where the inner item is FALSE, not those where it is Undefined.
- **"`>` and `<` work in LDAP filters."** Only `>=` and `<=` exist, and only for attributes with an ordering rule.
- **"If I got some entries, I got all of them."** Check the result code for 4, and page.
- **"Adding a user and their groups is one change."** It is several operations, each atomic only on its own.
- **"Approximate match is fuzzy search."** It is server-defined and may be plain equality; don't rely on it.

## Self-check questions

1. Why did a one-level search from `ou=people` return 6 entries and a subtree search 7?
2. Explain, with RFC 4511's three-valued logic, why `(&(objectClass=inetOrgPerson)(!(uidNumber=abc)))` returned nothing.
3. In section 6, why was Zoya's title still `Intern` after the first modify?
4. What must a client do with the paged results cookie, and how does it know it has reached the last page?
5. Why is following referrals automatically a security concern?
6. Which characters must be escaped in a filter value, and how is `*` written?

> [!success]- Answers
> 1. `one` returns only the immediate children of the base; `sub` returns the base entry itself plus everything below it, so the OU is the seventh entry.
> 2. `abc` is not a valid Integer, so `(uidNumber=abc)` is Undefined for every entry. NOT of Undefined is Undefined, and AND with an Undefined part is Undefined (or FALSE), so no entry evaluates to TRUE. The server must not return an error.
> 3. The modify contained two changes, and the second (deleting a phone number she did not have) failed with `noSuchAttribute`. The whole change list is one atomic operation, so the title replacement was not applied either.
> 4. Send the cookie back unchanged with the next request, using the same search parameters and usually the same connection. The last page is the one whose response control carries an empty cookie.
> 5. The referral URL comes from directory data and names another server; an automatic chaser connects there, possibly with the same bind credentials, and may loop. Search the right server directly instead.
> 6. `*`, `(`, `)`, `\` and NUL, written as `\2a`, `\28`, `\29`, `\5c` and `\00`. A literal asterisk is `\2a`.

## Exercises

1. Add a filter to the demo that finds people whose `mail` ends in `@example.com` but who are not in the `engineering` group, using `(member=…)` on the group side in a second search. Why can't LDAP do this in one search?
2. Change the paging loop to use page size 4 and print the server's size estimate from the control. What does OpenLDAP return, and what does RFC 2696 allow it to return?
3. Rewrite the Zoya provisioning as a function that can be run any number of times with the same result (idempotent): handle 68 on add, and use a modify that converges the attributes. Kill the program between the add and the modify and run it again.
4. Set the search time limit to 1 second and the size limit to 0, then search with a filter on an unindexed attribute (`(description=*x*)`). Read the server log to see whether OpenLDAP warns about an unindexed search.

## What changed in your mental model?

Before: an LDAP query is like a SQL `SELECT` that either works or errors. After: a search is a precisely parameterised operation (base, scope, filter, attributes, limits) evaluated with three-valued logic, where many mistakes produce an empty but successful result. Results can be partial (size limits) or point elsewhere (referrals), and writes are atomic per operation only. Robust integrations page, escape, check result codes and retry.

## Can you explain this to a teammate?

A teammate's nightly sync reports "1,000 users synced, 1,400 users deactivated" after the company grew past 1,000 people. Using sections 3 and 4 of the demo output, explain in two minutes what happened and what the fix is.

## Red-team this design

> An internal people-search API at `api.example.com/people?q=` builds the filter `(|(cn=*` + q + `*)(mail=*` + q + `*))`, searches `dc=example,dc=com` with scope `sub` and no size limit as a service account that can read every attribute, follows referrals automatically, and returns all attributes of every match. The nightly offboarding job lists users with `(employeeType=leaver)` without paging and deletes their accounts in downstream systems, then removes them from groups in the directory in a second pass.

What can go wrong?

> [!success]- Discussion
> - **Filter injection:** `q` is not escaped, so `*)(userPassword=*` or `*)(objectClass=*` changes the filter's meaning, and `q=*` lists everyone ([[08 - LDAP Injection and Directory Security]]).
> - **Over-broad scope and attributes:** searching from the root with `sub` includes service accounts, and returning all attributes leaks phone numbers, employee numbers and anything else the service account can read. Return a fixed attribute list, search under `ou=people`.
> - **No size limit or paging:** one request can return the whole directory, or hit the server limit and return a partial list without anyone noticing.
> - **Referral chasing** sends the service account's credentials to whatever server a referral names.
> - **Offboarding without paging** misses leavers beyond the first page; worse, a partial list treated as complete can drive the wrong decisions. The two-pass design is not atomic, so a failure leaves accounts deleted downstream but still in groups, or the reverse.

## Common interview and system-design question

*"How would you write a job that syncs 50,000 users and their groups from Active Directory into another system every night?"* A strong answer pages with RFC 2696 (or uses AD's DirSync or USN-based change tracking for deltas), keys users on `objectGUID`, requests only the needed attributes, treats size-limit and referral results as errors, makes every write idempotent, reconciles instead of trusting a single pass, and never deletes downstream accounts based on a result it cannot prove is complete. Strong candidates mention that member lists of very large groups need ranged retrieval in AD ([[06 - Active Directory for IAM Engineers]]) and that delta sync must still handle renames and moves.

## What to build next

Turn the `whois` tool into `whois --all`: list every person with the paged results control and print a count, then add `--changed-since <timestamp>` using a filter on `modifyTimestamp>=…` (Generalized Time syntax). Test it by modifying one entry and confirming only that entry appears. Then read [[04 - Binds, LDAPS and StartTLS]], because every operation in this chapter ran over a connection whose bind password crossed the network in plain text.

**Next:** [[04 - Binds, LDAPS and StartTLS]]
