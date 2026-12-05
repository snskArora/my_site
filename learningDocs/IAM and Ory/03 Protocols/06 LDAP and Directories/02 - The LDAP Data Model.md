#iam-ory #protocols

# The LDAP data model

> [!abstract] What you will learn
> - What an entry is: attributes, values, object classes, and the difference between user and operational attributes.
> - How names work: relative distinguished names (RDNs), distinguished names (DNs), the common naming attributes `dc`, `ou`, `cn` and `uid`, and how RFC 4514 escapes special characters.
> - How the schema works: abstract, structural and auxiliary object classes, `MUST` and `MAY` attributes, attribute types, syntaxes and matching rules, and how to read the schema from a live server.
> - Why matching rules decide what "equal" means, for search filters and for DNs.
> - Why a DN is a path and not a stable identifier, and what to use instead (`entryUUID`, `objectGUID`).
> - How to lay out a directory tree for a company with people, groups and service accounts.

## The problem

[[01 - What a Directory Is]] showed a directory answering "who is `asha`?". To write an integration that works for years, you need to know what you are getting back. Is `uid=asha,ou=people,dc=example,dc=com` a stable key you can store in your database? Is `Asha Rao` equal to `ASHA RAO`? Can an entry have two email addresses? Why does the server refuse an entry that looks perfectly fine?

Every one of those answers comes from the LDAP (Lightweight Directory Access Protocol) data model in [RFC 4512](https://www.rfc-editor.org/rfc/rfc4512) and the standard schema in [RFC 4519](https://www.rfc-editor.org/rfc/rfc4519). Integrations that skip it break in predictable ways: a user is renamed and loses all their group memberships, a case-sensitive comparison in application code disagrees with the server, or a sync job creates a duplicate account because it used the DN as a primary key.

## Entries, attributes and values

RFC 4512 defines an entry as "a set of attributes that hold information about the object that the entry represents" ([RFC 4512 §2.2](https://www.rfc-editor.org/rfc/rfc4512#section-2.2)). Each attribute has a type (`mail`, `cn`, `member`) and one or more values. Unless the schema marks a type `SINGLE-VALUE`, it can hold many values: a person can have two `mail` addresses, and a group has one `member` value per member.

Attributes come in two kinds:

- **User attributes** hold the information you put there: `cn`, `mail`, `title`, `member`.
- **Operational attributes** are maintained by the server: `createTimestamp`, `modifiersName`, `entryUUID`, `structuralObjectClass`, and in Active Directory `objectGUID`, `whenChanged` and many more. They are not returned unless you ask for them by name or ask for all of them with `+`.

The text format for entries is **LDIF** (LDAP Data Interchange Format, [RFC 2849](https://www.rfc-editor.org/rfc/rfc2849)): one `attribute: value` per line, a blank line between entries, and `attribute:: base64` for binary or non-ASCII values. Every demo in this sub-module seeds its directory from LDIF. Asha's entry in `demos/03-protocols/06-00-openldap/seed.ldif`, with some attributes (`givenName`, `displayName`, `employeeNumber`, `telephoneNumber`, `loginShell`) left out:

```ldif
dn: uid=asha,ou=people,dc=example,dc=com
objectClass: inetOrgPerson
objectClass: posixAccount
uid: asha
cn: Asha Rao
sn: Rao
mail: asha@example.com
title: Software Engineer
uidNumber: 10001
gidNumber: 5000
homeDirectory: /home/asha
userPassword: {SSHA}ZQ1+cP+Lx0rvUUP7CaZmuuOk9iWdiBUt
```

## Names: RDN and DN

Each entry is named relative to its parent. That local name is the **relative distinguished name (RDN)**: one or more `attribute=value` pairs taken from the entry itself. RFC 4512 says the RDN must be unique "among all immediate subordinates of the entry's immediate superior (i.e., all siblings)" ([RFC 4512 §2.3.1](https://www.rfc-editor.org/rfc/rfc4512#section-2.3.1)). The **distinguished name (DN)** is the RDN followed by the parent's DN, all the way to the root ([§2.3.2](https://www.rfc-editor.org/rfc/rfc4512#section-2.3.2)). It is a path, written leaf first:

```text
uid=asha , ou=people , dc=example , dc=com
└──RDN─┘   └─────────── parent's DN ───────┘
```

The attribute types you meet in almost every tree:

| Type | Stands for | Typical use |
|---|---|---|
| `dc` | domain component | One label of a DNS name: `dc=example,dc=com` for `example.com`. The usual root of a company tree ([RFC 4519 §2.4](https://www.rfc-editor.org/rfc/rfc4519#section-2.4)) |
| `o` | organization | An older style of root: `o=Example Corp` |
| `ou` | organizational unit | A container: `ou=people`, `ou=groups`, `ou=Sales` |
| `cn` | common name | A person's full name, or a group or service name: `cn=engineering` |
| `uid` | user identifier | A login name: `uid=asha` ([RFC 4519 §2.39](https://www.rfc-editor.org/rfc/rfc4519#section-2.39)) |
| `sn`, `givenName` | surname, given name | Name parts |
| `c`, `l`, `st` | country, locality, state | Geographic trees, rare in IAM |

An RDN can have more than one pair, joined by `+`, when no single value is unique among siblings: RFC 4512's example is `CN=Kurt Zeilenga+L=Redwood Shores`. Avoid **multi-valued RDNs** in your own designs, because many client libraries handle them badly.

### Escaping

DNs are text, so the characters that structure them have to be escaped inside values. [RFC 4514 §2.4](https://www.rfc-editor.org/rfc/rfc4514#section-2.4) lists what must be escaped: a space or `#` at the beginning of a value, a space at the end, the characters `"`, `+`, `,`, `;`, `<`, `>` and `\`, and the null character. Escapes are either a backslash before the character (`\,`) or a backslash and two hex digits (`\2C`). A person whose `cn` is `Rao, Asha` is written `cn=Rao\, Asha`. Building DNs by string concatenation from user input is an injection bug ([[08 - LDAP Injection and Directory Security]]); parse and build them with a library.

### Distinguished names in Active Directory

Active Directory uses the same model with different habits: users live under `CN=Users,DC=example,DC=com` or in `OU`s, the RDN of a user is `CN=<full name>` (so a DN contains a display name and changes when the name changes), and the login name is in `sAMAccountName` and `userPrincipalName`, not in the DN. [[06 - Active Directory for IAM Engineers]] covers it.

## The schema

The schema is the shared contract that tells every client and server what an entry may contain. It has three main parts.

**Attribute types** define a name, an OID (object identifier, a dotted number such as `2.5.4.3` for `cn`), a **syntax** (what values look like: Directory String, IA5 String, Integer, DN, Octet String), **matching rules** (how values are compared for equality, ordering and substrings), and flags such as `SINGLE-VALUE` or `NO-USER-MODIFICATION`.

**Object classes** group attributes into `MUST` (required) and `MAY` (allowed) lists, and form a hierarchy through `SUP` (superclass). There are three kinds ([RFC 4512 §2.4](https://www.rfc-editor.org/rfc/rfc4512#section-2.4)):

- **Abstract**: only a base for others. `top` is the root of every chain and requires `objectClass`.
- **Structural**: says what the entry *is*. RFC 4512, quoting X.501: "An object or alias entry is characterized by precisely one structural object class superclass chain which has a single structural object class as the most subordinate object class", and "The structural object class of an entry shall not be changed" ([§2.4.2](https://www.rfc-editor.org/rfc/rfc4512#section-2.4.2)). `person → organizationalPerson → inetOrgPerson` is one chain; `groupOfNames` is another.
- **Auxiliary**: adds attributes to an entry of any structural class. `posixAccount` adds Unix login attributes to a person. RFC 4512 says an entry can only use auxiliary classes allowed by a DIT content rule for its structural class, and that without such a rule "the entry cannot belong to any auxiliary object class" ([§2.4.3](https://www.rfc-editor.org/rfc/rfc4512#section-2.4.3)). OpenLDAP does not enforce that: the demo server publishes no content rules and still accepts an `inetOrgPerson` with `posixAccount`, which is what the demo directory relies on.

**The subschema subentry** is where a server publishes all of this. Every entry has an operational attribute `subschemaSubentry` pointing to it (in OpenLDAP, `cn=Subschema`), and its `objectClasses`, `attributeTypes`, `matchingRules` and `ldapSyntaxes` attributes hold the definitions in the format of [RFC 4512 §4.1](https://www.rfc-editor.org/rfc/rfc4512#section-4.1). Clients can read it at run time instead of hard-coding the schema.

The standard classes you will meet:

| Object class | Kind | Defined in | Used for |
|---|---|---|---|
| `person`, `organizationalPerson` | Structural | [RFC 4519 §3](https://www.rfc-editor.org/rfc/rfc4519#section-3) | People (`cn`, `sn` required) |
| `inetOrgPerson` | Structural | [RFC 2798](https://www.rfc-editor.org/rfc/rfc2798) | The usual class for people: adds `mail`, `uid`, `displayName`, `employeeNumber` and more |
| `posixAccount`, `shadowAccount` | Auxiliary | [RFC 2307](https://www.rfc-editor.org/rfc/rfc2307) | Unix accounts: `uidNumber`, `gidNumber`, `homeDirectory` |
| `groupOfNames`, `groupOfUniqueNames` | Structural | [RFC 4519 §3.5](https://www.rfc-editor.org/rfc/rfc4519#section-3.5), [§3.6](https://www.rfc-editor.org/rfc/rfc4519#section-3.6) | Groups of DNs ([[05 - Groups and Membership]]) |
| `posixGroup` | Structural in RFC 2307 | [RFC 2307](https://www.rfc-editor.org/rfc/rfc2307) | Unix groups listing `memberUid` login names |
| `organizationalUnit` | Structural | [RFC 4519 §3.11](https://www.rfc-editor.org/rfc/rfc4519#section-3.11) | Containers |
| `applicationProcess` | Structural | [RFC 4519 §3.1](https://www.rfc-editor.org/rfc/rfc4519#section-3.1) | Service accounts, combined with `simpleSecurityObject` for a password |
| `user`, `group`, `computer` | Structural | Microsoft's AD schema | Active Directory objects |

### Matching rules decide what "equal" means

Every comparison the server makes uses the attribute's matching rule, not byte equality. `cn` uses `caseIgnoreMatch`, so `Asha Rao` equals `ASHA RAO`, and RFC 4518 string preparation also folds insignificant spaces. `mail` uses `caseIgnoreIA5Match`. `telephoneNumber` uses `telephoneNumberMatch` ([RFC 4517 §4.2.29](https://www.rfc-editor.org/rfc/rfc4517#section-4.2.29)), whose string preparation removes all spaces and hyphens ([RFC 4518 §2.6.3](https://www.rfc-editor.org/rfc/rfc4518#section-2.6.3)). `userPassword` uses `octetStringMatch`, which is exact. DNs are compared with `distinguishedNameMatch`, which compares RDN by RDN using each attribute's own equality rule ([RFC 4517 §4.2.15](https://www.rfc-editor.org/rfc/rfc4517#section-4.2.15)).

The consequence for application code: if you compare names or DNs yourself with `==`, you will disagree with the server. Either let the server compare (search for the value) or normalise the same way the matching rule does.

## Laying out a tree

A common, boring and correct layout for a company:

```mermaid
flowchart TD
    root["dc=example,dc=com (organization)"]
    people["ou=people"]
    groups["ou=groups"]
    services["ou=services"]
    root --> people
    root --> groups
    root --> services
    people --> asha["uid=asha (inetOrgPerson + posixAccount)"]
    people --> mallory["uid=mallory (contractor)"]
    groups --> eng["cn=engineering (groupOfNames)"]
    groups --> dev["cn=developers (posixGroup)"]
    services --> svc["cn=svc-app (applicationProcess)"]
```

Guidelines that save pain later:

- **Keep the tree flat.** Put all people in one `ou=people`, not `ou=Engineering,ou=Bangalore,...`. Department and location are attributes; if they are part of the DN, every transfer is a rename, and renames break references (the demo shows this).
- **Name people by a stable login name** (`uid=asha`), or better by an immutable employee number, not by their full name, which changes on marriage or correction.
- **Separate service accounts** into their own branch, so access rules and audits can treat them differently from people.
- **Model groups as entries**, not as attributes on people, so that membership has one place to be managed.
- **Store a stable identifier** (`entryUUID`, AD `objectGUID`, or an employee number) in every system that copies directory data.

## Seeing it: names, schema and matching in a live directory

The demo uses the shared Example Corp directory from `demos/03-protocols/06-00-openldap/` ([[01 - What a Directory Is]] explains the image) and does six things: walks the tree with a Go program, reads object class and attribute type definitions from the subschema subentry, tests matching rules with filters, asks the server to accept six broken entries, parses DNs with escapes and a multi-valued RDN, and renames a user to see what happens to references.

`main.go` (Go 1.27.4, `github.com/go-ldap/ldap/v3` v3.4.15; the `tree` command recurses with one-level searches, `parse` and `equal` use the library's DN parser and need no server):

```go
package main

import (
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/go-ldap/ldap/v3"
)

func tree(conn *ldap.Conn, dn string, depth int) {
	res, err := conn.Search(ldap.NewSearchRequest(dn, ldap.ScopeSingleLevel, ldap.NeverDerefAliases,
		0, 0, false, "(objectClass=*)", []string{"structuralObjectClass"}, nil))
	if err != nil {
		log.Fatal(err)
	}
	for _, e := range res.Entries {
		rdn := strings.SplitN(e.DN, ",", 2)[0]
		fmt.Printf("%s%-*s %s\n", strings.Repeat("  ", depth), 30-2*depth, rdn, e.GetAttributeValue("structuralObjectClass"))
		tree(conn, e.DN, depth+1)
	}
}

func parse(s string) {
	dn, err := ldap.ParseDN(s)
	if err != nil {
		fmt.Printf("%q: error: %v\n", s, err)
		return
	}
	fmt.Printf("%q\n", s)
	for i, rdn := range dn.RDNs {
		var parts []string
		for _, a := range rdn.Attributes {
			parts = append(parts, fmt.Sprintf("%s=%q", a.Type, a.Value))
		}
		fmt.Printf("  RDN %d: %s\n", i, strings.Join(parts, " + "))
	}
}

func main() {
	switch os.Args[1] {
	case "tree":
		conn, err := ldap.DialURL(os.Args[2])
		if err != nil {
			log.Fatal(err)
		}
		defer conn.Close()
		if err := conn.Bind("cn=svc-app,ou=services,dc=example,dc=com", "svc-app-secret"); err != nil {
			log.Fatal(err)
		}
		fmt.Println("dc=example,dc=com")
		tree(conn, "dc=example,dc=com", 1)
	case "parse":
		for _, s := range os.Args[2:] {
			parse(s)
		}
	case "equal":
		a, _ := ldap.ParseDN(os.Args[2])
		b, _ := ldap.ParseDN(os.Args[3])
		fmt.Printf("Equal=%v  EqualFold=%v\n", a.Equal(b), a.EqualFold(b))
	}
}
```

`run.sh`:

```bash
#!/usr/bin/env bash
# Names, schema, matching rules and why a DN is not an identifier.
set -u
cd "$(dirname "$0")"
source ../06-00-openldap/lib.sh
NAME=u07-ldap-02 PORT=20711
ADMIN="-x -H ldap://localhost -D cn=admin,dc=example,dc=com -w admin-secret"
SVC="-x -H ldap://localhost -D cn=svc-app,ou=services,dc=example,dc=com -w svc-app-secret"
ldap_build && ldap_start $NAME $PORT || exit 1
go build -o bin/datamodel . || exit 1

echo "== 1. The tree (RDN and structural object class of every entry)"
./bin/datamodel tree "ldap://127.0.0.1:$PORT"

echo "== 2. Schema: the object classes a person entry is built from"
lx $NAME ldapsearch $SVC -LLL -o ldif_wrap=no -s base -b cn=Subschema objectClasses |
  grep -E "NAME '(top|person|organizationalPerson|inetOrgPerson|posixAccount)'" | cut -c1-230
echo "== 2b. Schema: three attribute types"
lx $NAME ldapsearch $SVC -LLL -o ldif_wrap=no -s base -b cn=Subschema attributeTypes |
  grep -E "NAME \\(? ?'(mail|displayName|telephoneNumber)'"

echo "== 3. Matching rules decide what 'equal' means"
for f in '(cn=ASHA RAO)' '(mail=ASHA@Example.COM)' '(telephoneNumber=+918055550101)' '(uidNumber=010001)'; do
  printf '%-34s -> ' "$f"; lx $NAME ldapsearch $SVC -LLL -b dc=example,dc=com "$f" dn | grep '^dn:' || echo "(no match)"
done
echo "== 3b. DN matching: a base search with a differently written DN"
lx $NAME ldapsearch $SVC -LLL -s base -b 'UID=Asha,OU=People,DC=Example,DC=Com' dn
./bin/datamodel equal 'uid=asha,ou=people,dc=example,dc=com' 'UID=Asha,OU=People,DC=Example,DC=Com'

echo "== 4. The schema says no"
try() { echo "-- $1"; printf "$2" | lx $NAME ldapadd $ADMIN 2>&1 | grep -v '^$'; }
try "inetOrgPerson without sn" 'dn: uid=test,ou=people,dc=example,dc=com\nobjectClass: inetOrgPerson\nuid: test\ncn: Test\n'
try "an attribute no schema defines" 'dn: uid=test,ou=people,dc=example,dc=com\nobjectClass: inetOrgPerson\nuid: test\ncn: Test\nsn: Test\nfavouriteColour: blue\n'
try "two values for a SINGLE-VALUE attribute" 'dn: uid=test,ou=people,dc=example,dc=com\nobjectClass: inetOrgPerson\nuid: test\ncn: Test\nsn: Test\ndisplayName: Test\ndisplayName: Tester\n'
try "two unrelated structural classes" 'dn: uid=test,ou=people,dc=example,dc=com\nobjectClass: inetOrgPerson\nobjectClass: groupOfNames\nuid: test\ncn: Test\nsn: Test\nmember: uid=asha,ou=people,dc=example,dc=com\n'
try "the parent entry does not exist" 'dn: uid=test,ou=contractors,dc=example,dc=com\nobjectClass: inetOrgPerson\nuid: test\ncn: Test\nsn: Test\n'
try "the RDN attribute left out of the attribute list" 'dn: uid=test,ou=people,dc=example,dc=com\nobjectClass: inetOrgPerson\ncn: Test\nsn: Test\n'
lx $NAME ldapsearch $ADMIN -LLL -s base -b uid=test,ou=people,dc=example,dc=com uid

echo "== 5. Parsing DNs: escapes and multi-valued RDNs (RFC 4514)"
./bin/datamodel parse 'cn=Rao\, Asha+employeeNumber=1001,ou=people,dc=example,dc=com' 'cn=R\26D\2C India,ou=groups,dc=example,dc=com'

echo "== 6. Operational attributes of Kabir's entry"
lx $NAME ldapsearch $ADMIN -LLL -b dc=example,dc=com '(uid=kabir)' entryUUID entryDN structuralObjectClass creatorsName createTimestamp
echo "== 6b. Rename Kabir: uid=kabir -> uid=kabir.shah"
printf 'dn: uid=kabir,ou=people,dc=example,dc=com\nchangetype: modrdn\nnewrdn: uid=kabir.shah\ndeleteoldrdn: 1\n' | lx $NAME ldapmodify $ADMIN | grep -v '^$'
lx $NAME ldapsearch $ADMIN -LLL -b dc=example,dc=com '(uid=kabir.shah)' entryUUID entryDN uid
echo "-- what still points at the old name"
lx $NAME ldapsearch $ADMIN -LLL -b ou=groups,dc=example,dc=com '(|(member=uid=kabir,ou=people,dc=example,dc=com)(memberUid=kabir))' member memberUid
ldap_stop $NAME
```

Output (OpenLDAP 2.6.10+dfsg-1, Go 1.27.4, go-ldap v3.4.15, captured 2026-11-29; a second run differed only in the random `entryUUID` and the `createTimestamp`, and in the order of the "adding new entry" line relative to the error, which go to different output streams; the object class lines in section 2 are cut at 230 characters):

```text
== 1. The tree (RDN and structural object class of every entry)
dc=example,dc=com
  ou=groups                    organizationalUnit
    cn=staff                   posixGroup
    cn=finance                 groupOfNames
    cn=all-staff               groupOfNames
    cn=it-admins               groupOfNames
    cn=vpn-users               groupOfNames
    cn=developers              posixGroup
    cn=contractors             groupOfNames
    cn=engineering             groupOfNames
  ou=people                    organizationalUnit
    uid=asha                   inetOrgPerson
    uid=ravi                   inetOrgPerson
    uid=kabir                  inetOrgPerson
    uid=meera                  inetOrgPerson
    uid=priya                  inetOrgPerson
    uid=mallory                inetOrgPerson
  ou=services                  organizationalUnit
    cn=svc-app                 applicationProcess
    cn=svc-sync                applicationProcess
== 2. Schema: the object classes a person entry is built from
objectClasses: ( 2.5.6.0 NAME 'top' DESC 'top of the superclass chain' ABSTRACT MUST objectClass )
objectClasses: ( 2.5.6.6 NAME 'person' DESC 'RFC2256: a person' SUP top STRUCTURAL MUST ( sn $ cn ) MAY ( userPassword $ telephoneNumber $ seeAlso $ description ) )
objectClasses: ( 2.5.6.7 NAME 'organizationalPerson' DESC 'RFC2256: an organizational person' SUP person STRUCTURAL MAY ( title $ x121Address $ registeredAddress $ destinationIndicator $ preferredDeliveryMethod $ telexNumber $ tel
objectClasses: ( 2.16.840.1.113730.3.2.2 NAME 'inetOrgPerson' DESC 'RFC2798: Internet Organizational Person' SUP organizationalPerson STRUCTURAL MAY ( audio $ businessCategory $ carLicense $ departmentNumber $ displayName $ employ
objectClasses: ( 1.3.6.1.1.1.2.0 NAME 'posixAccount' DESC 'Abstraction of an account with POSIX attributes' SUP top AUXILIARY MUST ( cn $ uid $ uidNumber $ gidNumber $ homeDirectory ) MAY ( userPassword $ loginShell $ gecos $ desc
== 2b. Schema: three attribute types
attributeTypes: ( 0.9.2342.19200300.100.1.3 NAME ( 'mail' 'rfc822Mailbox' ) DESC 'RFC1274: RFC822 Mailbox' EQUALITY caseIgnoreIA5Match SUBSTR caseIgnoreIA5SubstringsMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.26{256} )
attributeTypes: ( 2.5.4.20 NAME 'telephoneNumber' DESC 'RFC2256: Telephone Number' EQUALITY telephoneNumberMatch SUBSTR telephoneNumberSubstringsMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.50{32} )
attributeTypes: ( 2.16.840.1.113730.3.1.241 NAME 'displayName' DESC 'RFC2798: preferred name to be used when displaying entries' EQUALITY caseIgnoreMatch SUBSTR caseIgnoreSubstringsMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 SINGLE-VALUE )
== 3. Matching rules decide what 'equal' means
(cn=ASHA RAO)                      -> dn: uid=asha,ou=people,dc=example,dc=com
(mail=ASHA@Example.COM)            -> dn: uid=asha,ou=people,dc=example,dc=com
(telephoneNumber=+918055550101)    -> dn: uid=asha,ou=people,dc=example,dc=com
(uidNumber=010001)                 -> (no match)
== 3b. DN matching: a base search with a differently written DN
dn: uid=asha,ou=people,dc=example,dc=com

Equal=false  EqualFold=true
== 4. The schema says no
-- inetOrgPerson without sn
ldap_add: Object class violation (65)
	additional info: object class 'inetOrgPerson' requires attribute 'sn'
adding new entry "uid=test,ou=people,dc=example,dc=com"
-- an attribute no schema defines
ldap_add: Undefined attribute type (17)
	additional info: favouriteColour: attribute type undefined
adding new entry "uid=test,ou=people,dc=example,dc=com"
-- two values for a SINGLE-VALUE attribute
ldap_add: Constraint violation (19)
	additional info: displayName: multiple values provided
adding new entry "uid=test,ou=people,dc=example,dc=com"
-- two unrelated structural classes
ldap_add: Object class violation (65)
	additional info: invalid structural object class chain (inetOrgPerson/groupOfNames)
adding new entry "uid=test,ou=people,dc=example,dc=com"
-- the parent entry does not exist
ldap_add: No such object (32)
	matched DN: dc=example,dc=com
adding new entry "uid=test,ou=contractors,dc=example,dc=com"
-- the RDN attribute left out of the attribute list
adding new entry "uid=test,ou=people,dc=example,dc=com"
dn: uid=test,ou=people,dc=example,dc=com
uid: test

== 5. Parsing DNs: escapes and multi-valued RDNs (RFC 4514)
"cn=Rao\\, Asha+employeeNumber=1001,ou=people,dc=example,dc=com"
  RDN 0: cn="Rao, Asha" + employeeNumber="1001"
  RDN 1: ou="people"
  RDN 2: dc="example"
  RDN 3: dc="com"
"cn=R\\26D\\2C India,ou=groups,dc=example,dc=com"
  RDN 0: cn="R&D, India"
  RDN 1: ou="groups"
  RDN 2: dc="example"
  RDN 3: dc="com"
== 6. Operational attributes of Kabir's entry
dn: uid=kabir,ou=people,dc=example,dc=com
structuralObjectClass: inetOrgPerson
entryUUID: c8237f6e-7ff1-1041-88cb-d5ab61f806ff
creatorsName: cn=admin,dc=example,dc=com
createTimestamp: 20261129033618Z
entryDN: uid=kabir,ou=people,dc=example,dc=com

== 6b. Rename Kabir: uid=kabir -> uid=kabir.shah
modifying rdn of entry "uid=kabir,ou=people,dc=example,dc=com"
dn: uid=kabir.shah,ou=people,dc=example,dc=com
entryUUID: c8237f6e-7ff1-1041-88cb-d5ab61f806ff
uid: kabir.shah
entryDN: uid=kabir.shah,ou=people,dc=example,dc=com

-- what still points at the old name
dn: cn=engineering,ou=groups,dc=example,dc=com
member: uid=asha,ou=people,dc=example,dc=com
member: uid=kabir,ou=people,dc=example,dc=com

dn: cn=developers,ou=groups,dc=example,dc=com
memberUid: asha
memberUid: kabir
```

### Reading the output

**Section 1, the tree.** Every entry has exactly one structural object class, reported by the server in the operational attribute `structuralObjectClass`. Asha's entry also has the auxiliary class `posixAccount`, which does not appear here because it is not structural. The order of siblings is the server's, not alphabetical: LDAP does not promise any order unless you ask for server-side sorting (an optional control).

**Section 2, the schema from the server itself.** These are the definitions a client would read to learn what a person entry may hold. Read the `person` line from left to right: OID `2.5.6.6`, name, description, superclass `top`, kind `STRUCTURAL`, required attributes `sn` and `cn`, optional ones after `MAY`. `inetOrgPerson` adds only `MAY` attributes on top of `organizationalPerson`, which is why `sn` is still required for every person in the directory. `posixAccount` is `AUXILIARY` and requires `uid`, `uidNumber`, `gidNumber` and `homeDirectory`.

**Section 2b, attribute types.** `mail` has two names (`rfc822Mailbox` is the old one), compares case-insensitively and is limited to IA5 (ASCII) characters. `displayName` is `SINGLE-VALUE`. `telephoneNumber` has its own equality rule.

**Section 3, matching.** `(cn=ASHA RAO)` and `(mail=ASHA@Example.COM)` found Asha because those attributes compare case-insensitively. `(telephoneNumber=+918055550101)` found her although her stored value is `+91 80 5555 0101`, because `telephoneNumberMatch` ignores spaces. `(uidNumber=010001)` found nothing: the Integer syntax does not allow leading zeros ([RFC 4517 §3.3.16](https://www.rfc-editor.org/rfc/rfc4517#section-3.3.16) and the `number` rule in RFC 4512), so the assertion is invalid and matches nothing. None of this is visible from the data; it is all in the schema.

**Section 3b, DNs.** The server accepted `UID=Asha,OU=People,DC=Example,DC=Com` as Asha's DN, because each RDN is compared with its attribute's matching rule, and all of these are case-insensitive. The Go library's `DN.Equal` returned `false` for the same pair, and `EqualFold` returned `true`. The library cannot know the server's schema, so it offers both. Neither is exactly `distinguishedNameMatch`: an attribute with a case-sensitive matching rule would make `EqualFold` wrong. Compare DNs on the server, or normalise them with knowledge of the schema.

**Section 4, schema enforcement.** Five broken adds were refused with five different result codes: 65 `objectClassViolation` for a missing `MUST` attribute and for two unrelated structural classes; 17 `undefinedAttributeType` for an attribute the schema does not define; 19 `constraintViolation` for a second value of a `SINGLE-VALUE` attribute; 32 `noSuchObject` when the parent does not exist, with the "matched DN" telling you how far down the tree the server got, exactly as [RFC 4511 §4.7](https://www.rfc-editor.org/rfc/rfc4511#section-4.7) specifies. The sixth add, without a `uid` attribute in the list, *succeeded* and the entry has `uid: test`: RFC 4511 says the RDN attributes form part of the entry, and "Clients MAY or MAY NOT include the RDN attribute(s) in this list". Applications that provision users must handle every one of these codes; a sync job that ignores result 65 silently drops users.

**Section 5, escapes.** `cn=Rao\, Asha+employeeNumber=1001` is one RDN with two attribute-value pairs, and the escaped comma is part of the value. `cn=R\26D\2C India` uses hex escapes: `\26` is `&` (which needs no escaping, but may be escaped) and `\2C` is a comma.

**Section 6, a DN is not an identifier.** Kabir's entry has a server-assigned `entryUUID`, defined by [RFC 4530](https://www.rfc-editor.org/rfc/rfc4530) as an attribute that "holds a server-assigned Universally Unique Identifier (UUID) for the object. Directory clients may use this attribute to distinguish objects identified by a distinguished name or to locate an object after renaming". After the rename to `uid=kabir.shah`, his `entryUUID` is unchanged, his DN changed, and two references broke:

- The `engineering` group still lists `uid=kabir,ou=people,dc=example,dc=com`, a DN that no longer exists. Kabir has silently lost every permission that came from that group. Any application that stored his old DN as a key now points at nothing, or, worse, at a future employee who is given the login `kabir`.
- The `developers` POSIX group still lists `memberUid: kabir`, a login name that no longer exists.

[[05 - Groups and Membership]] shows the referential integrity overlay that fixes `member` values on rename and delete. The general lesson is for your own code: store `entryUUID` (in Active Directory, `objectGUID`) as the key for a directory object, and treat the DN as a current address.

## How it looks in Ory

Kratos has no LDAP data model, but every concept here has a counterpart you will map onto when users move from a directory into Kratos ([[09 - Sync vs Federation vs Authenticating Against LDAP]]):

| Directory | Kratos v26.2.0 |
|---|---|
| Schema (object classes, attribute types) | The identity JSON Schema, which declares traits and which trait is the login identifier ([[02 - Identity Schemas and Traits]]) |
| User attributes (`mail`, `cn`) | `traits`, editable by the user unless you restrict them |
| Attributes only administrators may change | `metadata_public` and `metadata_admin`, writable only through the admin API |
| `entryUUID` / `objectGUID` | The identity `id`, a UUID Kratos assigns, plus an optional `external_id` you can set to the directory's identifier |
| DN | No equivalent. Kratos identities are not in a tree, and the login identifier is a trait value |
| `userPassword` with `{SSHA}` | A password credential; Kratos can import `{SSHA}`, `{SSHA256}` and `{SSHA512}` hashes (`hash/hash_comparator.go`, `CompareSSHA`) |
| Groups | Nothing built in. Groups become Keto relationships or metadata ([[05 - Groups and Membership]]) |

The mapping rule that matters most: when you import directory users, store the directory's stable identifier (`entryUUID` or `objectGUID`) in the identity's optional `external_id` field, which Kratos documents in `identity/identity.go` as "used to link the identity to an external system. If set, the external ID must be unique across all identities." Never key on the DN alone, so that later syncs find the right identity after a rename.

## Failure modes

| Symptom | Likely cause |
|---|---|
| A renamed or moved user loses group memberships | Groups store member DNs; the rename did not update them (no referential integrity) |
| A sync job creates a duplicate user after a rename | The job used the DN as its key instead of `entryUUID` or `objectGUID` |
| Application says "user not found" but `ldapsearch` finds them | Application compares names or DNs with case-sensitive string equality |
| Adding users fails with result 65 | Missing `MUST` attribute (often `sn` for `inetOrgPerson`) or two structural classes |
| Adding users fails with result 17 | The attribute is not in the server's schema (a typo, or a schema that was never loaded) |
| A filter on a numeric attribute matches nothing | Wrong syntax in the assertion (leading zeros, spaces), or the attribute has no ordering rule for `>=` |
| DNs with commas or `+` in names break an application | The application builds or splits DNs with string operations instead of an RFC 4514 parser |

## Debugging

- **Read the schema from the server.** `ldapsearch -x -H ldap://host -b cn=Subschema -s base objectClasses attributeTypes` (in AD, read the `subschemaSubentry` value from the root DSE first). Check `MUST`, `MAY`, `SINGLE-VALUE` and the matching rules for the attributes you use.
- **Ask for operational attributes.** Add `+` to the attribute list to see `entryUUID`, `structuralObjectClass`, `modifyTimestamp` and `modifiersName`: who changed this, and when.
- **Search by the stable identifier** (`(entryUUID=…)`, or `(objectGUID=…)` with escaped bytes in AD) when a DN lookup fails after a reorganisation.
- **Let the server compare.** If you doubt whether two values are equal, search for one and see whether the other comes back.

## When to use which identifier

| Purpose | Use |
|---|---|
| Key for a directory object in your database | `entryUUID` (OpenLDAP and RFC 4530 servers) or `objectGUID` (Active Directory) |
| What the user types to log in | `uid`, `mail`, or in AD `sAMAccountName` or `userPrincipalName` |
| Fetching the entry right now | The DN, read fresh from a search |
| Joining directory data with HR | An immutable `employeeNumber`, if HR guarantees it |
| Display | `displayName` or `cn` |

## Key takeaways

- An entry is a set of attributes with one or more values; the schema decides which attributes are required, allowed, single-valued, and how their values compare.
- Names are hierarchical: an RDN is unique among siblings, and a DN is the path to the root. Escape special characters with RFC 4514 rules and a library, never by hand.
- Each entry has exactly one structural object class chain and any number of auxiliary classes.
- The server publishes its schema in the subschema subentry. Read it rather than guessing.
- Matching rules decide equality: names and mail are case-insensitive, telephone numbers ignore spaces, passwords are exact, and DNs compare RDN by RDN.
- A DN is a current address, not an identity. Store `entryUUID` or `objectGUID`.
- Keep the tree flat and put changeable facts (department, location) in attributes, not in the DN.

## Common misconceptions

- **"The DN is the user's ID."** It changes when the user is renamed or moved. Use `entryUUID` or `objectGUID`.
- **"Attribute values are case-sensitive, like JSON."** Most text attributes compare case-insensitively on the server. Your code must do the same or let the server compare.
- **"`uid` is the user's numeric ID."** `uid` is the login name; the Unix numeric ID is `uidNumber`.
- **"An entry can be a person and a group at the same time."** Two unrelated structural classes are refused (result 65).
- **"Every LDAP server has the same schema."** The standard classes are common, but Active Directory uses `user` and `sAMAccountName`, and every organisation adds its own attributes.

## Self-check questions

1. What is the difference between an RDN and a DN, and what must be unique?
2. Why did `(telephoneNumber=+918055550101)` match Asha's entry when her stored value contains spaces?
3. Name the result codes for a missing required attribute, an undefined attribute type, a second value of a single-valued attribute, and a missing parent.
4. What happened to Kabir's group membership after the rename, and what are two ways to prevent it?
5. Why did go-ldap's `DN.Equal` return `false` while the server accepted the differently cased DN?
6. Which identifier should a sync job store for each directory user, and why?

> [!success]- Answers
> 1. The RDN is the entry's name relative to its parent (one or more attribute-value pairs from the entry). The DN is the RDN plus the parent's DN, up to the root. The RDN must be unique among siblings, which makes the DN unique in the tree.
> 2. `telephoneNumber` uses the `telephoneNumberMatch` equality rule, which ignores spaces and hyphens when preparing values for comparison.
> 3. 65 `objectClassViolation`, 17 `undefinedAttributeType`, 19 `constraintViolation`, 32 `noSuchObject` (with the matched DN).
> 4. The `engineering` group kept the old DN `uid=kabir,…` as a member, so Kabir lost the group's permissions and the group points at a DN that no longer exists. Prevent it with the referential integrity overlay (or AD's built-in link maintenance), and by storing stable identifiers instead of DNs in applications.
> 5. The library compares values exactly unless asked to fold case, because it does not know the server's matching rules. The server uses each attribute's equality rule, and `uid`, `ou` and `dc` are case-insensitive.
> 6. `entryUUID` (or `objectGUID` in AD), because it is assigned by the server and never changes when the entry is renamed or moved; DNs and login names can change and be reused.

## Exercises

1. Add `departmentNumber: engineering` to Asha's entry and write a filter that finds all engineers by attribute rather than by OU. Then explain why this is better than `ou=engineering,ou=people`.
2. Read the full definitions of `groupOfNames` and `posixGroup` from the demo server's subschema. Which attributes does each require, and why can a single entry not be both?
3. Write a Go function that compares two DNs by fetching both entries with base searches and comparing their `entryUUID`. When is this the only correct comparison?
4. Rename `ou=services` to `ou=apps` with `modrdn` as `cn=admin`. Which of the demo's later bind commands would break, and what does that tell you about hard-coding service account DNs in application configuration?

## What changed in your mental model?

Before: an LDAP entry is a record with a string key, like a row in a table. After: an entry is a set of typed, often multi-valued attributes, governed by a schema the server publishes and enforces, and its name is a path that can change. Equality is defined by matching rules, not by bytes. Stable identity lives in `entryUUID` or `objectGUID`, and everything that refers to entries by DN is fragile unless the server maintains it.

## Can you explain this to a teammate?

A teammate's sync job uses the user's DN as the primary key in PostgreSQL and lower-cases it "to be safe". Using sections 3b and 6 of the demo output, explain in two minutes what will go wrong when users are renamed or moved, and what the job should store instead.

## Red-team this design

> A new directory for Example Corp places users under their department and city: `cn=Asha Rao,ou=Engineering,ou=Bangalore,dc=example,dc=com`. Applications store the DN as the user's ID. Groups are stored as a multi-valued `memberOf` attribute that administrators edit on each user. A sync script builds DNs as `"cn=" + fullName + ",ou=" + dept + ",ou=" + city + ",dc=example,dc=com"` and compares DNs with `strings.ToLower`.

What can go wrong?

> [!success]- Discussion
> - **Every transfer and name change is a rename.** Moving Asha to finance or correcting her name changes her DN, breaking every application key and every group reference.
> - **Display names in DNs** collide (two Asha Raos in one OU cannot both exist) and leak personal data into logs and references.
> - **Hand-edited `memberOf` on users** has no single place to see a group's members, and nothing keeps it consistent; use group entries with `member` and let the server compute `memberOf`.
> - **String-built DNs** break for names containing commas, plus signs or leading spaces, and open an injection path ([[08 - LDAP Injection and Directory Security]]). Use an RFC 4514 builder.
> - **`strings.ToLower` comparison** is not `distinguishedNameMatch`: it ignores escaping differences and attributes with case-sensitive rules. Compare by `entryUUID`, or on the server.
> - Fix: flat `ou=people` with `uid=<login>` or an employee number as RDN, department and city as attributes, groups as entries, and `entryUUID` as the application key.

## Common interview and system-design question

*"How would you design the directory tree for a 2,000-person company with offices in three cities?"* A strong answer keeps the tree flat (`ou=people`, `ou=groups`, `ou=services`, maybe `ou=devices`), names people by an immutable identifier, keeps department and location as attributes, models groups as entries with `member`, uses standard object classes (`inetOrgPerson`, `groupOfNames`, plus `posixAccount` if Linux is involved), adds custom attributes in a properly registered OID arc, and tells every consuming application to key on `entryUUID`. Strong candidates explain why OU-per-department causes renames, mention referential integrity, and separate service accounts for access control and auditing.

## What to build next

Add a `whois --uuid` mode to the tool from [[01 - What a Directory Is]]: look a user up by login name, print the DN and `entryUUID`, and add a second mode that finds the user again by `entryUUID` alone. Rename the user between the two calls and confirm the second mode still finds them. Then read [[03 - LDAP Operations and Search Filters]] to learn every operation and filter form the server accepts.

**Next:** [[03 - LDAP Operations and Search Filters]]
