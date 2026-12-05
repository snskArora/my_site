#iam-ory #protocols

# Groups and membership

> [!abstract] What you will learn
> - How LDAP (Lightweight Directory Access Protocol) groups are modelled: `groupOfNames` and `groupOfUniqueNames` list member DNs, `posixGroup` lists login names, and Active Directory groups add scopes and types.
> - What `memberOf` is: a reverse index the server computes or maintains, not data you write, and why it can be missing or stale.
> - How nested groups work, the three ways to expand them (client recursion, OpenLDAP's `dynlist`, Active Directory's in-chain matching rule), and how to guard against cycles.
> - Why POSIX groups behave differently: login names instead of DNs, case-sensitive matching, and the primary group that is not listed as a member.
> - What happens to memberships when a user is deleted or renamed, and how referential integrity fixes it.
> - How directory groups map onto applications and onto Ory (Keto relationships, Kratos metadata, claims).

## The problem

Applications rarely care who Asha is; they care what she is allowed to do. In directory-backed systems the answer is almost always "whatever her groups allow": `vpn-users` may connect to the VPN, `it-admins` may open the admin console, `developers` may log in to build servers. Getting the group answer wrong is an authorization bug. Integrations get it wrong in recurring ways: they read `memberOf` on a server that does not maintain it and conclude Asha is in no groups; they read only direct groups and miss that `vpn-users` contains `all-staff` which contains `engineering`; they follow nesting without a cycle check and hang; or they keep granting access to a deleted user's DN (distinguished name) because nothing cleaned up the group.

## Kinds of groups

### `groupOfNames` and `groupOfUniqueNames`

The standard group object class lists members by DN. Its definition in [RFC 4519 §3.5](https://www.rfc-editor.org/rfc/rfc4519#section-3.5) is `MUST ( member $ cn )`: a group must have at least one member. `groupOfUniqueNames` ([§3.6](https://www.rfc-editor.org/rfc/rfc4519#section-3.6)) is the same idea with `uniqueMember` values, which may carry an optional unique identifier after the DN. Because `member` is DN-valued, a member can be a person, another group (nesting), or anything else with a DN. The demo directory's `all-staff` group, from `seed.ldif` (its `description` line left out):

```ldif
dn: cn=all-staff,ou=groups,dc=example,dc=com
objectClass: groupOfNames
cn: all-staff
member: cn=engineering,ou=groups,dc=example,dc=com
member: cn=it-admins,ou=groups,dc=example,dc=com
member: cn=finance,ou=groups,dc=example,dc=com
member: uid=priya,ou=people,dc=example,dc=com
```

The "must have a member" rule is a real operational nuisance: you cannot create an empty group, and you cannot remove the last member. Directories work around it with a placeholder member (often the group owner or a dummy DN).

### `posixGroup`

Unix systems need numeric group IDs. [RFC 2307](https://www.rfc-editor.org/rfc/rfc2307) defines `posixGroup` with `MUST ( cn $ gidNumber )` and an optional `memberUid`, which holds **login names, not DNs**, and is compared with `caseExactIA5Match`, so `Asha` and `asha` are different members. A user's **primary group** is not listed in any `memberUid`; it is the group whose `gidNumber` equals the user's own `gidNumber` attribute. RFC 2307 makes `posixGroup` structural, so one entry cannot be both a `posixGroup` and a `groupOfNames`. The later draft known as RFC 2307bis ([draft-howard-rfc2307bis-02](https://datatracker.ietf.org/doc/html/draft-howard-rfc2307bis-02), an expired Internet-Draft, never an RFC) makes `posixGroup` auxiliary so that a group can carry both DN members and a `gidNumber`. Many directories use it; check which schema yours has.

### Active Directory groups

Active Directory groups are `group` objects with DN-valued `member` attributes like `groupOfNames`, plus two properties encoded in the `groupType` bit field:

- **Type:** a *security* group can appear in access control lists and in the user's access token; a *distribution* group is only for email ("Distribution groups aren't security enabled, so you can't include them in DACLs", [Microsoft Learn: Active Directory security groups](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/understand-security-groups), read 2026-11-29).
- **Scope:** *global* (members from the same domain, usable anywhere in the forest), *domain local* (members from anywhere, usable in its own domain) and *universal* (members from any domain in the forest, usable anywhere). The same page has the full table of possible members per scope.

Active Directory (AD) also has the **primary group** problem: every user has a `primaryGroupID` (513, Domain Users, by default), and that membership does not appear in the group's `member` or the user's `memberOf`. [[06 - Active Directory for IAM Engineers]] shows it.

## `memberOf`: the reverse index

Asking "which groups is Asha in?" with only `member` attributes means searching all groups for `(member=uid=asha,ou=people,dc=example,dc=com)`. Most servers can also give you the answer on Asha's own entry, in a `memberOf` attribute. It is important to know where that value comes from:

- **Active Directory** maintains `memberOf` automatically as the back link of `member`. It is computed by the directory; you cannot write it directly ([Microsoft Learn: Is-Member-Of-DL attribute](https://learn.microsoft.com/en-us/windows/win32/adschema/a-memberof)).
- **OpenLDAP** has no `memberOf` unless you configure an overlay. The **memberof overlay** stores `memberOf` values on member entries whenever a group changes through the protocol ([slapo-memberof(5)](https://www.openldap.org/software/man.cgi?query=slapo-memberof&sektion=5&manpath=OpenLDAP+2.6-Release)). Its man page adds that "the dynlist overlay can also provide this functionality and may be suitable for less demanding environments". The **dynlist overlay** computes `memberOf` at search time instead of storing it, and with a trailing `*` in its configuration "the member and memberOf values will be populated recursively, for nested groups" ([slapo-dynlist(5)](https://www.openldap.org/software/man.cgi?query=slapo-dynlist&sektion=5&manpath=OpenLDAP+2.6-Release)).
- **389 Directory Server and others** have their own plug-ins with similar choices.

`memberOf` is an operational attribute in OpenLDAP, so it is only returned when requested by name.

## Nested groups

Nesting makes groups manageable: `vpn-users` contains `all-staff` and `contractors`, `all-staff` contains the department groups, and HR changes only the department groups. It also makes "is Asha in `vpn-users`?" a graph question. There are three ways to answer it:

1. **Client-side recursion.** Search for groups containing the user, then groups containing those groups, and so on. Works everywhere, costs one search per level, and needs a visited set to stop cycles.
2. **Server-side expansion in OpenLDAP** with the `dynlist` overlay's recursive `memberOf`. One search, but it is computed on every read; the man page notes that nesting "is only supported for Search operations, not Compares".
3. **Active Directory's `LDAP_MATCHING_RULE_IN_CHAIN`** (object identifier, OID, `1.2.840.113556.1.4.1941`), an extensible matching rule that "walks the chain of ancestry in objects all the way to the root until it finds a match" ([Microsoft Learn: Search Filter Syntax](https://learn.microsoft.com/en-us/windows/win32/adsi/search-filter-syntax)). `(member:1.2.840.113556.1.4.1941:=<user DN>)` finds every group the user is in at any depth; `(memberOf:1.2.840.113556.1.4.1941:=<group DN>)` finds every member at any depth. Microsoft warns that "Some such queries on subtrees may be more processor intensive, such as chasing links with a high fan-out". AD also exposes `tokenGroups`, a computed attribute of security identifiers (SIDs) with "the list of SIDs due to a transitive group membership expansion operation" ([Microsoft Learn: Token-Groups](https://learn.microsoft.com/en-us/windows/win32/adschema/a-tokengroups)), which includes the primary group.

```mermaid
flowchart BT
    asha["uid=asha"] --> eng["cn=engineering"]
    kabir["uid=kabir"] --> eng
    ravi["uid=ravi"] --> it["cn=it-admins"]
    meera["uid=meera"] --> fin["cn=finance"]
    eng --> all["cn=all-staff"]
    it --> all
    fin --> all
    priya["uid=priya"] --> all
    mallory["uid=mallory"] --> con["cn=contractors"]
    all --> vpn["cn=vpn-users"]
    con --> vpn
```

## Deletes, renames and referential integrity

A `member` value is a DN stored in another entry. When the member is deleted or renamed, nothing in the core protocol updates it. [[02 - The LDAP Data Model]] showed a renamed user losing his group. The fix is server-side **referential integrity**: OpenLDAP's refint overlay ([slapo-refint(5)](https://www.openldap.org/software/man.cgi?query=slapo-refint&sektion=5&manpath=OpenLDAP+2.6-Release)) rewrites or removes the configured DN-valued attributes when the target entry is renamed or deleted, and its `refint_nothing` option specifies "an arbitrary value to be used as a placeholder when the last value would otherwise be deleted from an attribute", which is exactly the `groupOfNames` problem. Active Directory maintains linked attributes such as `member` itself. POSIX `memberUid` values are plain strings, so no DN-based integrity mechanism can fix them.

## Seeing it: membership in OpenLDAP

The demo uses the shared Example Corp directory ([[01 - What a Directory Is]]), whose groups are exactly the diagram above, and walks through direct membership, the memberof overlay, client-side nested expansion with a cycle, server-side nested `memberOf` with dynlist, POSIX groups, and deletes with and without referential integrity. Overlays are added and removed at run time through `cn=config`, as an administrator would.

`main.go` expands nesting on the client (Go 1.27.4, go-ldap v3.4.15). `up` walks from a member to every group above it, keeping the current path to detect cycles and a seen set to avoid counting a group twice; `down` walks from a group to every person below it:

```go
// groups expands nested group membership on the client side, with cycle detection.
package main

import (
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/go-ldap/ldap/v3"
)

var conn *ldap.Conn

func short(dn string) string { return strings.SplitN(dn, ",", 2)[0] }

// up prints every group that contains dn, directly or through other groups.
func up(dn string, depth int, path map[string]bool, seen map[string]bool) {
	res, err := conn.Search(ldap.NewSearchRequest("ou=groups,dc=example,dc=com", ldap.ScopeSingleLevel,
		ldap.NeverDerefAliases, 0, 0, false, "(&(objectClass=groupOfNames)(member="+ldap.EscapeFilter(dn)+"))",
		[]string{"1.1"}, nil))
	if err != nil {
		log.Fatal(err)
	}
	for _, g := range res.Entries {
		key := strings.ToLower(g.DN)
		switch {
		case path[key]:
			fmt.Printf("%s%s  (cycle: already on this path, stopping)\n", strings.Repeat("  ", depth), short(g.DN))
			continue
		case seen[key]:
			fmt.Printf("%s%s  (already counted)\n", strings.Repeat("  ", depth), short(g.DN))
			continue
		}
		seen[key] = true
		fmt.Printf("%s%s\n", strings.Repeat("  ", depth), short(g.DN))
		path[key] = true
		up(g.DN, depth+1, path, seen)
		delete(path, key)
	}
}

// down prints every person in a group, expanding nested groups.
func down(group string, depth int, seen map[string]bool, people map[string]bool) {
	res, err := conn.Search(ldap.NewSearchRequest(group, ldap.ScopeBaseObject, ldap.NeverDerefAliases,
		0, 0, false, "(objectClass=groupOfNames)", []string{"member"}, nil))
	if err != nil || len(res.Entries) == 0 {
		return
	}
	for _, m := range res.Entries[0].GetAttributeValues("member") {
		key := strings.ToLower(m)
		if strings.HasPrefix(key, "cn=") && strings.Contains(key, ",ou=groups,") {
			if seen[key] {
				fmt.Printf("%s%s  (seen, skipping)\n", strings.Repeat("  ", depth), short(m))
				continue
			}
			seen[key] = true
			fmt.Printf("%s%s\n", strings.Repeat("  ", depth), short(m))
			down(m, depth+1, seen, people)
			continue
		}
		people[short(m)] = true
		fmt.Printf("%s%s\n", strings.Repeat("  ", depth), short(m))
	}
}

func main() {
	var err error
	conn, err = ldap.DialURL(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	defer conn.Close()
	if err := conn.Bind("cn=svc-app,ou=services,dc=example,dc=com", "svc-app-secret"); err != nil {
		log.Fatal(err)
	}
	switch os.Args[2] {
	case "up":
		fmt.Println(short(os.Args[3]), "is in:")
		up(os.Args[3], 1, map[string]bool{}, map[string]bool{})
	case "down":
		people := map[string]bool{}
		fmt.Println(short(os.Args[3]), "contains:")
		down(os.Args[3], 1, map[string]bool{strings.ToLower(os.Args[3]): true}, people)
		fmt.Println("distinct people:", len(people))
	}
}
```

> [!info] Simplifications in the demo code
> The code decides "is this member a group?" from the DN (`cn=…,ou=groups,…`) and compares DNs case-insensitively with `strings.ToLower`. That is good enough for this directory's layout and schema; production code should read the member's `objectClass` and compare DNs as [[02 - The LDAP Data Model]] explains.

`run.sh` (`q` runs `ldapsearch` as the administrator, `mod` runs `ldapmodify`, `cfg` changes `cn=config` over the local socket):

```bash
#!/usr/bin/env bash
# groupOfNames, memberOf (overlay and dynlist), nested groups, POSIX groups, referential integrity.
set -u
cd "$(dirname "$0")"
source ../06-00-openldap/lib.sh
NAME=u07-ldap-05 PORT=20741
P=ou=people,dc=example,dc=com G=ou=groups,dc=example,dc=com
ADMIN="-x -H ldap://localhost -D cn=admin,dc=example,dc=com -w admin-secret"
ldap_build && ldap_start $NAME $PORT || exit 1
go build -o bin/groups . || exit 1
q() { lx $NAME ldapsearch $ADMIN -LLL -o ldif_wrap=no "$@"; }
mod() { printf "$1" | lx $NAME ldapmodify $ADMIN 2>&1 | grep -v '^$'; }
cfg() { printf "$1" | ldap_config $NAME 2>&1 | grep -v '^$'; }

echo "== 1. Direct membership: which groups list Asha's DN as a member?"
q -b $G "(member=uid=asha,$P)" cn
echo "== 1b. Asha's entry has no memberOf yet"
q -b uid=asha,$P -s base memberOf

echo "== 2. Enable the memberof overlay"
cfg 'dn: olcOverlay=memberof,olcDatabase={1}mdb,cn=config\nchangetype: add\nobjectClass: olcOverlayConfig\nobjectClass: olcMemberOfConfig\nolcOverlay: memberof\nolcMemberOfRefInt: TRUE\n'
echo "-- Asha (loaded with slapadd before the overlay existed):"
q -b uid=asha,$P -s base memberOf
echo "-- add Asha to finance through the protocol, then read again:"
mod "dn: cn=finance,$G\nchangetype: modify\nadd: member\nmember: uid=asha,$P\n"
q -b uid=asha,$P -s base memberOf
mod "dn: cn=finance,$G\nchangetype: modify\ndelete: member\nmember: uid=asha,$P\n"
cfg 'dn: olcOverlay={0}memberof,olcDatabase={1}mdb,cn=config\nchangetype: delete\n'

echo "== 3. Nested groups, expanded by the client"
./bin/groups "ldap://127.0.0.1:$PORT" up "uid=asha,$P"
./bin/groups "ldap://127.0.0.1:$PORT" down "cn=vpn-users,$G"
echo "-- now make a cycle: vpn-users becomes a member of engineering"
mod "dn: cn=engineering,$G\nchangetype: modify\nadd: member\nmember: cn=vpn-users,$G\n"
./bin/groups "ldap://127.0.0.1:$PORT" up "uid=asha,$P"
mod "dn: cn=engineering,$G\nchangetype: modify\ndelete: member\nmember: cn=vpn-users,$G\n"

echo "== 4. Nested memberOf computed by the server (dynlist overlay)"
cfg 'dn: olcOverlay=dynlist,olcDatabase={1}mdb,cn=config\nchangetype: add\nobjectClass: olcOverlayConfig\nobjectClass: olcDynListConfig\nolcOverlay: dynlist\nolcDynListAttrSet: groupOfURLs memberURL member+memberOf@groupOfNames*\n'
q -b uid=asha,$P -s base memberOf
echo "-- every person in vpn-users, directly or nested, in one search:"
q -b $P "(memberOf=cn=vpn-users,$G)" 1.1
echo "-- every person in it-admins:"
q -b $P "(memberOf=cn=it-admins,$G)" 1.1

echo "== 5. POSIX groups: memberUid holds login names, the primary group is gidNumber"
q -b $G "(&(objectClass=posixGroup)(|(memberUid=asha)(gidNumber=5000)))" cn gidNumber memberUid
q -b uid=asha,$P -s base uidNumber gidNumber

echo "== 6. Deleting a user without referential integrity"
mod "dn: uid=kabir,$P\nchangetype: delete\n"
q -b cn=engineering,$G -s base member
q -b cn=developers,$G -s base memberUid
echo "== 6b. With the refint overlay (and a placeholder for emptied groups)"
cfg 'dn: olcOverlay=refint,olcDatabase={1}mdb,cn=config\nchangetype: add\nobjectClass: olcOverlayConfig\nobjectClass: olcRefintConfig\nolcOverlay: refint\nolcRefintAttribute: member\nolcRefintNothing: cn=admin,dc=example,dc=com\n'
echo "-- delete Ravi, the only member of it-admins:"
mod "dn: uid=ravi,$P\nchangetype: delete\n"
q -b cn=it-admins,$G -s base member
echo "-- removing the last member of a groupOfNames by hand still fails:"
mod "dn: cn=finance,$G\nchangetype: modify\ndelete: member\nmember: uid=meera,$P\n"
ldap_stop $NAME
```

Output (OpenLDAP 2.6.10+dfsg-1, Go 1.27.4, go-ldap v3.4.15, docker CLI v29.6.1 against rootless Podman 5.4.2, captured 2026-11-29; three runs produced identical output, except that the final error's two lines can swap order because they go to different streams):

```text
== 1. Direct membership: which groups list Asha's DN as a member?
dn: cn=engineering,ou=groups,dc=example,dc=com
cn: engineering

== 1b. Asha's entry has no memberOf yet
dn: uid=asha,ou=people,dc=example,dc=com

== 2. Enable the memberof overlay
adding new entry "olcOverlay=memberof,olcDatabase={1}mdb,cn=config"
-- Asha (loaded with slapadd before the overlay existed):
dn: uid=asha,ou=people,dc=example,dc=com

-- add Asha to finance through the protocol, then read again:
modifying entry "cn=finance,ou=groups,dc=example,dc=com"
dn: uid=asha,ou=people,dc=example,dc=com
memberOf: cn=finance,ou=groups,dc=example,dc=com

modifying entry "cn=finance,ou=groups,dc=example,dc=com"
deleting entry "olcOverlay={0}memberof,olcDatabase={1}mdb,cn=config"
== 3. Nested groups, expanded by the client
uid=asha is in:
  cn=engineering
    cn=all-staff
      cn=vpn-users
cn=vpn-users contains:
  cn=all-staff
    cn=engineering
      uid=asha
      uid=kabir
    cn=it-admins
      uid=ravi
    cn=finance
      uid=meera
    uid=priya
  cn=contractors
    uid=mallory
distinct people: 6
-- now make a cycle: vpn-users becomes a member of engineering
modifying entry "cn=engineering,ou=groups,dc=example,dc=com"
uid=asha is in:
  cn=engineering
    cn=all-staff
      cn=vpn-users
        cn=engineering  (cycle: already on this path, stopping)
modifying entry "cn=engineering,ou=groups,dc=example,dc=com"
== 4. Nested memberOf computed by the server (dynlist overlay)
adding new entry "olcOverlay=dynlist,olcDatabase={1}mdb,cn=config"
dn: uid=asha,ou=people,dc=example,dc=com
memberOf: cn=engineering,ou=groups,dc=example,dc=com
memberOf: cn=all-staff,ou=groups,dc=example,dc=com
memberOf: cn=vpn-users,ou=groups,dc=example,dc=com

-- every person in vpn-users, directly or nested, in one search:
dn: uid=asha,ou=people,dc=example,dc=com

dn: uid=ravi,ou=people,dc=example,dc=com

dn: uid=kabir,ou=people,dc=example,dc=com

dn: uid=meera,ou=people,dc=example,dc=com

dn: uid=priya,ou=people,dc=example,dc=com

dn: uid=mallory,ou=people,dc=example,dc=com

-- every person in it-admins:
dn: uid=ravi,ou=people,dc=example,dc=com

== 5. POSIX groups: memberUid holds login names, the primary group is gidNumber
dn: cn=staff,ou=groups,dc=example,dc=com
cn: staff
gidNumber: 5000

dn: cn=developers,ou=groups,dc=example,dc=com
cn: developers
gidNumber: 5001
memberUid: asha
memberUid: kabir

dn: uid=asha,ou=people,dc=example,dc=com
uidNumber: 10001
gidNumber: 5000

== 6. Deleting a user without referential integrity
deleting entry "uid=kabir,ou=people,dc=example,dc=com"
dn: cn=engineering,ou=groups,dc=example,dc=com
member: uid=asha,ou=people,dc=example,dc=com
member: uid=kabir,ou=people,dc=example,dc=com

dn: cn=developers,ou=groups,dc=example,dc=com
memberUid: asha
memberUid: kabir

== 6b. With the refint overlay (and a placeholder for emptied groups)
adding new entry "olcOverlay=refint,olcDatabase={1}mdb,cn=config"
-- delete Ravi, the only member of it-admins:
deleting entry "uid=ravi,ou=people,dc=example,dc=com"
dn: cn=it-admins,ou=groups,dc=example,dc=com
member: cn=admin,dc=example,dc=com

-- removing the last member of a groupOfNames by hand still fails:
ldap_modify: Object class violation (65)
	additional info: object class 'groupOfNames' requires attribute 'member'
modifying entry "cn=finance,ou=groups,dc=example,dc=com"
```

### Reading the output

**Section 1, direct membership.** Only `engineering` lists Asha's DN. Every other group she belongs to, she belongs to through nesting. An application that checks only direct membership would deny Asha the VPN.

**Section 2, the memberof overlay and its blind spot.** With the overlay enabled, Asha still had no `memberOf`, because her data was loaded with `slapadd`, the offline bulk loader, which writes to the database directly and does not run the server's overlays. Only the membership added afterwards through the protocol (finance) appeared. This is what happens when an overlay is enabled on an existing directory: `memberOf` is silently incomplete until every group is rewritten. The overlay also stores only *direct* memberships.

**Section 3, client-side expansion.** `up` found all three groups above Asha in three levels of searches; `down` expanded `vpn-users` to six distinct people. After the demo made `vpn-users` a member of `engineering`, the graph had a cycle (`engineering → all-staff → vpn-users → engineering`). The path set stopped the walk at the repeat. Without that check, the recursion would never end, which is a self-inflicted denial of service against both the application and the directory. Cycles are not exotic: they appear whenever two administrators nest groups "for convenience" in opposite directions.

**Section 4, server-side nested `memberOf`.** With dynlist's `member+memberOf@groupOfNames*` (the `*` asks for recursion), Asha's entry showed all three groups, and one search, `(memberOf=cn=vpn-users,…)`, returned every person in the VPN group at any depth, including Mallory through `contractors`. Nothing was stored; the values are computed per read, so they are never stale, but every read pays for the graph walk.

**Section 5, POSIX groups.** `developers` lists `asha` as a `memberUid` string. `staff`, gidNumber 5000, lists nobody, yet every person is in it, because their own `gidNumber` is 5000. A Linux host asked "which groups is asha in?" combines both: the primary group from her account entry and the supplementary groups from `memberUid`.

**Section 6, deletes.** Without referential integrity, deleting Kabir left `member: uid=kabir,…` in `engineering` and `memberUid: kabir` in `developers`. If a new employee is later created as `uid=kabir`, she silently inherits both memberships. With the refint overlay, deleting Ravi removed him from `it-admins`, and because he was the last member, the overlay substituted the configured placeholder (`cn=admin,dc=example,dc=com`) to keep the entry valid. The last step shows the underlying rule refint works around: removing the last member by hand fails with 65.

### Active Directory, from the domain controller demo

[[06 - Active Directory for IAM Engineers]] runs a Samba Active Directory domain controller with the same groups (engineering global, all-staff universal, vpn-users domain local, contractors global). Its sections 6 to 8 answer the same questions with AD's own features (excerpt from that chapter's captured output, 2026-11-29; SIDs are random per run, and AD does not promise an order of results):

```text
== 6. Nested groups with LDAP_MATCHING_RULE_IN_CHAIN (1.2.840.113556.1.4.1941)
  groups containing asha, at any depth: CN=engineering CN=all-staff CN=vpn-users
  people in vpn-users, at any depth: ravi kabir asha mallory
== 7. tokenGroups: every security group SID in asha's token
  S-1-5-21-798780538-3655386122-283158511-1108     engineering
  S-1-5-21-798780538-3655386122-283158511-1109     all-staff
  S-1-5-21-798780538-3655386122-283158511-1110     vpn-users
  S-1-5-21-798780538-3655386122-283158511-513      Domain Users
  S-1-5-32-545                                     Users
== 8. Group scope and type (groupType)
  Domain Users  groupType=-2147483646  security, global
  engineering   groupType=-2147483646  security, global
  all-staff     groupType=-2147483640  security, universal
  vpn-users     groupType=-2147483644  security, domain local
```

One in-chain search per direction replaced the whole client-side walk. `tokenGroups` added two groups no `member` attribute mentions: Domain Users, Asha's primary group, and the built-in Users group. An application that authorises on `memberOf` alone will never see those.

## How it looks in Ory

Kratos has no groups. Ory's model separates the three things a directory group mixes together:

| Directory concept | Ory v26.2.0 equivalent |
|---|---|
| Group membership used for authorization | Keto relationships: `Group:engineering#members@asha`, and nesting as a subject set, `Group:all-staff#members@(Group:engineering#members)` ([[03 - Namespaces, Relations, Tuples and Subject Sets]]) |
| Nested expansion | Keto's check and expand APIs walk subject sets server-side, bounded by `limit.max_read_depth`, default 5 (`embedx/config.schema.json` in Keto v26.2.0) |
| Groups as user attributes shown to apps | Kratos `metadata_public` (admin-writable) copied into tokens or headers ([[02 - Identity Schemas and Traits]]) |
| Groups in tokens for downstream apps | Hydra ID token or access token claims set by your consent app ([[03 - The Login and Consent Challenge Flow]]) |

A Keto depth limit of 5 means a nesting chain deeper than that is not followed by default. That is a deliberate guard against the expensive or cyclic graphs this chapter showed, and it means a directory's nesting depth must be checked before relationships are imported. Polis directory sync delivers groups and memberships from customer identity providers over SCIM (System for Cross-domain Identity Management, [[02 - Polis Directory Sync]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Users appear to be in no groups | Reading `memberOf` on a server without the overlay, or with an overlay enabled after a bulk load |
| Access denied to users who are in a parent group | Only direct membership checked; nesting not expanded |
| Login hangs or the directory spikes in CPU | Client-side recursion without a visited set on a cyclic group graph, or in-chain queries on huge fan-out groups |
| Users have access that AD tools say they lack, or the reverse | `primaryGroupID` ignored, or `memberOf` used instead of `tokenGroups` |
| A new employee inherits an old employee's access | Group still lists the old DN or `memberUid` after a delete; no referential integrity |
| Cannot remove the last member of a group | `groupOfNames` requires at least one `member`; use a placeholder |
| Linux sees different groups than the web app | Linux uses `memberUid` (case-sensitive strings) and `gidNumber`; the web app uses `member` DNs |
| Group changes take time to apply | Applications cache groups at login; sessions or tokens issued earlier keep old memberships until they expire ([[06 - Offboarding Done Completely]]) |

## Debugging

- **Ask the question both ways.** Compare `(member=<user DN>)` across groups with the user's `memberOf`. If they differ, the reverse index is missing or stale.
- **Request `memberOf` by name** in OpenLDAP; it is operational and not returned by `*`.
- **Expand nesting explicitly**: in AD with the in-chain rule, in OpenLDAP with dynlist or a script. Check the nesting depth before relying on a tool with a depth limit.
- **For Linux hosts**, run `getent group <name>` and `id <user>` on the host; they show what SSSD (the System Security Services Daemon) or `nslcd` actually resolved.
- **For AD**, read `tokenGroups` on the user entry (base scope only) to see the full security-group set, including the primary group.

## When to use which group mechanism

| Need | Use |
|---|---|
| Groups for web application authorization in OpenLDAP | `groupOfNames` with refint, plus `memberOf` from dynlist (or the memberof overlay on directories with heavy read loads) |
| Unix hosts | `posixGroup` (RFC 2307bis-style auxiliary if you also need DN members) |
| AD, "is the user in this group at any depth?" | In-chain matching rule, or `tokenGroups` for security groups |
| AD, email lists | Distribution groups, never for authorization |
| Fine-grained, per-resource permissions | Not directory groups. A relationship-based system such as Keto, fed from directory groups for coarse roles |

## Key takeaways

- `groupOfNames` lists member DNs and must have at least one member; `posixGroup` lists case-sensitive login names; AD groups add type (security or distribution) and scope (global, domain local, universal).
- `memberOf` is a reverse index. AD maintains it; OpenLDAP needs an overlay, and the memberof overlay misses data loaded with `slapadd` and stores only direct memberships.
- Nested groups need expansion: client recursion with cycle detection, dynlist recursive `memberOf`, or AD's in-chain matching rule.
- Primary groups (POSIX `gidNumber`, AD `primaryGroupID`) are not listed as members anywhere.
- Deletes and renames leave dangling memberships unless the server enforces referential integrity; `memberUid` strings cannot be protected that way.
- In Ory, membership-based authorization becomes Keto relationships with a bounded traversal depth.

## Common misconceptions

- **"`memberOf` is always there."** Only where the server maintains or computes it.
- **"`memberOf` includes every group."** Not nested groups (with the memberof overlay or AD's plain `memberOf`), and not primary groups.
- **"Distribution groups are fine for access control."** They are not security-enabled and do not appear in access tokens.
- **"Deleting a user removes their memberships."** Only with referential integrity, and never for `memberUid`.
- **"Nesting depth is unlimited and free."** Every level costs searches or server CPU, and some tools stop at a depth limit.

## Self-check questions

1. Why did Asha have no `memberOf` right after the memberof overlay was enabled?
2. How did the demo's client code detect the cycle, and what would happen without that check?
3. Why is every person in the `staff` POSIX group although it has no `memberUid` values?
4. What did refint do when Ravi, the last member of `it-admins`, was deleted, and why?
5. Which two SIDs in Asha's `tokenGroups` were not visible through `member` or `memberOf`, and why?
6. What is the default traversal depth limit in Keto v26.2.0, and what directory property should you check before importing groups?

> [!success]- Answers
> 1. Her entry was loaded with `slapadd`, which bypasses overlays, so the overlay never saw the original group writes. It only maintains `memberOf` for changes made through the protocol afterwards.
> 2. It kept the set of groups on the current path; when a group already on the path appeared again, it printed "cycle" and stopped. Without it, the recursion would loop forever, issuing searches without end.
> 3. Membership in a primary group comes from the user's own `gidNumber` attribute, which is 5000 for everyone; primary memberships are not listed in `memberUid`.
> 4. It removed Ravi's DN from `member` and, because the attribute would otherwise be empty and `groupOfNames` requires it, inserted the configured placeholder value `cn=admin,dc=example,dc=com`.
> 5. Domain Users (Asha's primary group, `primaryGroupID` 513) and the built-in Users group (S-1-5-32-545). Primary group membership is not stored in `member`, and the built-in Users group membership comes through Domain Users, which is a member of it on a domain controller.
> 6. `limit.max_read_depth` defaults to 5. Check the maximum nesting depth of the directory's groups, because deeper chains would not be followed.

## Exercises

1. Add a `--check <group>` mode to the demo program that answers "is this user in this group at any depth?" and stops as soon as it finds the group. Measure how many searches it needs for Asha and `vpn-users` compared with the full walk.
2. Enable the memberof overlay on a fresh demo container and write a one-off script that rewrites every group's `member` values (delete and re-add) so the overlay populates `memberOf` for the seed data. What is the risk of running that on a production directory?
3. Convert `developers` to an RFC 2307bis-style group (a `groupOfNames` with an auxiliary `posixGroup`) by loading a schema that defines `posixGroup` as auxiliary. Which existing schema does Debian ship, and what conflicts arise?
4. Write the Keto relationships that represent the demo's groups, including nesting as subject sets, and work out which check for `vpn-users` would fail with a `max_read_depth` of 2.

## What changed in your mental model?

Before: a group is a list of users, and `memberOf` on the user tells you their groups. After: a group is a set of DNs (or strings, for POSIX) that can contain other groups, `memberOf` is a reverse index whose completeness depends on the server and how data was loaded, primary groups live elsewhere, and deletes leave debris unless the server cleans up. Answering "is Asha in this group?" correctly means choosing an expansion method and guarding it against cycles and depth.

## Can you explain this to a teammate?

A teammate's VPN integration checks `memberOf` contains `cn=vpn-users,…` and users in `engineering` are being denied. Using sections 1, 3 and 4 of the demo output, explain in two minutes why, and the two ways to fix it.

## Red-team this design

> An internal admin console grants admin rights to anyone whose `memberOf` contains `cn=it-admins,ou=groups,dc=example,dc=com`. The directory is OpenLDAP with the memberof overlay, enabled last month on a directory originally bulk-loaded with `slapadd`. Users are deleted by a script that removes their entries but not their group memberships, and new hires get `uid=<first name>`. HR asked for a "temporary" nested group: `it-admins` contains `cn=helpdesk`, which contains every contractor. The console caches group membership in its session for 30 days.

What can go wrong?

> [!success]- Discussion
> - **Incomplete `memberOf`:** admins loaded before the overlay have no `memberOf` and lose access; worse, if the check is ever inverted ("deny if in group X"), people slip through.
> - **Nesting not expanded by the overlay:** contractors in `helpdesk` are not admins according to `memberOf`, but a different application that expands nesting will treat them as admins. Two systems disagree about who is an admin.
> - **The nested group itself:** putting every contractor under `it-admins` is a privilege escalation on paper; once someone switches to dynlist or in-chain checks, every contractor becomes an admin.
> - **Dangling DNs and name reuse:** a deleted admin's DN stays in `it-admins`; the next hire with the same first name gets `uid=<name>` and inherits admin rights. Enable refint, and never reuse login names.
> - **30-day cached groups:** removals take up to a month to apply. Re-check groups at each login and keep admin sessions short ([[05 - Session Lifetimes, Reauthentication and Step-Up]]).

## Common interview and system-design question

*"How would you implement 'only members of the admins group can access this' for an app that uses Active Directory?"* A strong answer federates through an IdP (identity provider) that puts group claims in the token (or checks groups at login), uses security groups only, expands nesting with the in-chain rule or `tokenGroups` (which also covers primary groups), identifies the group by SID or `objectGUID` rather than by name, limits how long a session or token keeps group information, and audits nested group changes because adding a group to the admins group is a privilege grant. Strong candidates mention cycle and fan-out costs, large-group ranged retrieval, and that SAML (Security Assertion Markup Language) and OIDC (OpenID Connect) IdPs often cap the number of groups they put in a token.

## What to build next

Add `groups <user>` to the `whois` tool: print direct groups, then the nested expansion with cycle detection, then the POSIX groups (primary from `gidNumber` plus `memberUid`). Compare its output with dynlist's `memberOf` and make the test fail if they differ. Then read [[06 - Active Directory for IAM Engineers]].

**Next:** [[06 - Active Directory for IAM Engineers]]
