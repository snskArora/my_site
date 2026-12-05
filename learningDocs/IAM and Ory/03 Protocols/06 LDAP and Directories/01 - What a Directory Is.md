#iam-ory #protocols

# What a directory is

> [!abstract] What you will learn
> - What problem a directory solves: one shared, authoritative answer to "who is this person, what are their attributes, and which groups are they in?" for many unrelated systems.
> - The vocabulary inherited from X.500: the Directory Information Tree (DIT), entries, directory servers (DSAs) and clients (DUAs), and what the "L" in LDAP stands for.
> - How a directory differs from a relational database: hierarchical names, a shared schema, multi-valued attributes, per-attribute access control, a standard wire protocol, and per-operation (not multi-entry) atomicity.
> - Where directories still sit in an IAM landscape in 2026: operating-system login, Wi-Fi and VPN, application binds, Active Directory, HR feeds.
> - How to watch a real directory server answer three unrelated clients (OpenLDAP's `ldapsearch`, `curl` and a Go program) with the same protocol, and read what the server logged.
> - Why Ory has no LDAP support, and what that means for the rest of this sub-module.

## The problem

Imagine Example Corp with 300 employees and 40 internal systems: laptops, Wi-Fi, a VPN, a wiki, a ticket system, a build server, a payroll tool. Each system needs to answer the same few questions about a person. Does `asha` exist? What is her email address, her display name, her employee number? Is her account still active? Which teams is she in, and therefore what may she do here?

Without a shared source, every system keeps its own user table. Asha has 40 accounts and, in practice, several passwords. When she moves from engineering to finance, someone has to remember to update 40 places. When she leaves, someone has to find and disable 40 accounts. The one that gets forgotten is the one an attacker uses six months later. [[01 - Joiner, Mover, Leaver]] calls this the leaver problem, and it is the oldest problem in identity.

A **directory** is the 1980s answer: one network service that holds the authoritative record for every person, group, device and service account, that every system can query with one standard protocol, and that can check passwords for them. It is optimised for one access pattern above all others: "look up this name or attribute, quickly, from anywhere, millions of times a day". Updates are comparatively rare.

That answer is still everywhere. Microsoft Active Directory is the identity backbone of most companies that run Windows. Linux fleets authenticate users against directories through SSSD (the System Security Services Daemon). Wi-Fi controllers and VPN appliances check passwords against them. Even companies that have moved their users to a cloud identity provider usually still sync from, or to, a directory. You will meet one in almost every enterprise integration.

## The mental model: a tree of named entries

A directory stores **entries**. Each entry describes one thing (a person, a group, a printer, an application account) as a set of **attributes**, and each attribute has one or more **values**. Entries are arranged in a tree, the **Directory Information Tree (DIT)**, and each entry's name is its path from the root, written from the leaf upwards:

```text
dc=example,dc=com                     the company (the root of this tree)
├── ou=people                         an organizational unit: a folder
│   ├── uid=asha    cn: Asha Rao, mail: asha@example.com, title: Software Engineer
│   ├── uid=ravi    cn: Ravi Menon, title: IT Administrator
│   └── uid=mallory cn: Mallory, employeeType: contractor
├── ou=groups
│   ├── cn=engineering   member: uid=asha,…  member: uid=kabir,…
│   └── cn=vpn-users     member: cn=all-staff,…  member: cn=contractors,…
└── ou=services
    └── cn=svc-app       an account for an application, not a person
```

Asha's full name in this tree, her **distinguished name (DN)**, is `uid=asha,ou=people,dc=example,dc=com`. The next chapter, [[02 - The LDAP Data Model]], takes this naming apart piece by piece. For now, hold on to three ideas:

1. **Everything has a hierarchical name**, like a path in a file system, but written leaf first.
2. **An entry is a bag of typed attributes**, many of them multi-valued (a group has many `member` values, a person can have several `mail` values). The rules for which attributes an entry may or must have come from a **schema** that every client and server share.
3. **The server describes itself.** A client that knows nothing about a server can ask it, anonymously, what part of the tree it holds and which protocol features it supports.

### Where the vocabulary comes from

The model comes from **X.500**, a family of ITU-T (International Telecommunication Union) standards from 1988 for a single, global, federated "white pages" directory. RFC 4512, the current LDAP models specification, still quotes X.500's definition: the Directory is "a collection of open systems cooperating to provide directory services" ([RFC 4512 §1](https://www.rfc-editor.org/rfc/rfc4512#section-1)). It also keeps X.500's names for the two parties: "A Directory user, which may be a human or other entity, accesses the Directory through a client (or Directory User Agent (DUA)). The client, on behalf of the directory user, interacts with one or more servers (or Directory System Agents (DSA)). A server holds a fragment of the DIB", the Directory Information Base, which is all the information in the directory.

X.500's own access protocol, DAP, ran on the full OSI network stack and was heavy for the desktops of the early 1990s. The **Lightweight Directory Access Protocol (LDAP)** was designed as a simpler way to reach X.500 directories over TCP/IP, and soon became the native protocol of stand-alone directory servers. Today's version, LDAPv3, is defined by a set of RFCs that RFC 4510 lists as "the LDAP Technical Specification" ([RFC 4510 §1](https://www.rfc-editor.org/rfc/rfc4510#section-1)):

| RFC | Covers | Chapter |
|---|---|---|
| [RFC 4511](https://www.rfc-editor.org/rfc/rfc4511) | The protocol: messages and operations | [[03 - LDAP Operations and Search Filters]] |
| [RFC 4512](https://www.rfc-editor.org/rfc/rfc4512) | Directory information models: entries, schema, root DSE (the server's description of itself) | [[02 - The LDAP Data Model]] |
| [RFC 4513](https://www.rfc-editor.org/rfc/rfc4513) | Authentication methods and security mechanisms | [[04 - Binds, LDAPS and StartTLS]] |
| [RFC 4514](https://www.rfc-editor.org/rfc/rfc4514) | String form of distinguished names | [[02 - The LDAP Data Model]] |
| [RFC 4515](https://www.rfc-editor.org/rfc/rfc4515) | String form of search filters | [[03 - LDAP Operations and Search Filters]] |
| [RFC 4516](https://www.rfc-editor.org/rfc/rfc4516) | LDAP URLs | This chapter's demo |
| [RFC 4517](https://www.rfc-editor.org/rfc/rfc4517), [RFC 4518](https://www.rfc-editor.org/rfc/rfc4518) | Syntaxes, matching rules, string preparation | [[02 - The LDAP Data Model]] |
| [RFC 4519](https://www.rfc-editor.org/rfc/rfc4519) | Standard schema for user applications (`person`, `groupOfNames`, `uid`, …) | [[02 - The LDAP Data Model]] |

The protocol itself is simple: "a client transmits a protocol request describing the operation to be performed to a server. The server is then responsible for performing the necessary operation(s) in the Directory" ([RFC 4511 §3](https://www.rfc-editor.org/rfc/rfc4511#section-3)). Requests are encoded in ASN.1 BER (Abstract Syntax Notation One, Basic Encoding Rules), a compact binary format, and sent over one long-lived TCP connection, usually port 389, or port 636 when TLS (Transport Layer Security) is used from the first byte.

> [!info] LDAP is a protocol, not a product
> "LDAP server" is shorthand for "a directory server that speaks LDAP". OpenLDAP, Microsoft Active Directory, 389 Directory Server (Red Hat's), Samba's Active Directory domain controller and many others all speak it, with different schemas, extensions and defaults. When a vendor says "we support LDAP", ask which directory they have tested against, because "works with OpenLDAP" and "works with Active Directory" are different claims ([[06 - Active Directory for IAM Engineers]]).

## Directory versus database

A directory stores records and answers queries, so the first question engineers ask is why not use PostgreSQL. The honest answer is that a directory is a specialised database with a different contract.

| Property | Directory (LDAP) | Relational database |
|---|---|---|
| Data shape | A tree of entries, each a set of multi-valued attributes | Flat tables of single-valued columns, joined by keys |
| Names | Hierarchical DN (a path) is the primary name | Opaque primary key |
| Schema | Shared, standardised object classes (`inetOrgPerson`, `groupOfNames`) that every product understands | Private to each application |
| Query language | One filter syntax ([RFC 4515](https://www.rfc-editor.org/rfc/rfc4515)), no joins, no aggregates | SQL with joins, aggregates, sub-queries |
| Consistency | Each operation is atomic on one entry ([RFC 4511 §3](https://www.rfc-editor.org/rfc/rfc4511#section-3)); multi-entry transactions are an optional, experimental extension ([RFC 5805](https://www.rfc-editor.org/rfc/rfc5805)) | Multi-row, multi-table ACID transactions |
| Workload | Read-mostly, many small lookups | Mixed reads and writes |
| Access protocol | Standard wire protocol any client can speak | Vendor-specific wire protocol plus drivers |
| Access control | Per entry and per attribute, enforced by the server for every client | Usually per table; per-row needs extra features |
| Authentication | Built in: a client can prove a password by binding as an entry | Not its job |
| Replication | Designed for multi-site replicas with eventual consistency | Varies |

Three rows matter most for IAM work.

**Atomicity is per entry.** RFC 4511 says that each "operation is processed as an atomic action, leaving the directory in a consistent state". There is no standard way to say "create this user *and* add her to these three groups, or do nothing". A crash or an error between the user add and the group modify leaves a half-provisioned user. Provisioning code has to be written to be retried safely.

**Access control is part of the service.** The directory decides, per identity and per attribute, who may read `mail` and who may read `userPassword` or `telephoneNumber`. Every application gets the same rules without implementing them. You will see the server refuse a write in the demo below.

**The protocol is the integration point.** A directory is useful because hundreds of products already speak LDAP. That is also its weakness: the integration is usually "give the product a service account and a search filter", which leads to the security problems in [[08 - LDAP Injection and Directory Security]] and the architectural limits in [[09 - Sync vs Federation vs Authenticating Against LDAP]].

## The actors and what each trusts

| Actor | Does | Trusts |
|---|---|---|
| Directory server (DSA) | Holds part of the tree, enforces schema and access control, checks passwords on bind | Its administrators and its own access rules |
| Directory administrator (Ravi) | Creates entries, manages groups, writes access rules | That the server enforces what he configured |
| Application (a DUA, for example the wiki) | Binds with a service account, searches for users, sometimes binds as the user to check a password | That the directory's answer is authoritative and current, and that it is talking to the real directory (TLS, [[04 - Binds, LDAPS and StartTLS]]) |
| End user (Asha) | Types her username and password into an application or her laptop | That the application passes her password only to the directory |
| Mallory | A contractor with her own valid account, or an outsider on the network | Nothing; she looks for applications that build filters from input, plaintext binds, or over-privileged service accounts |

The row to remember is the end user's. In the classic integration, Asha types her directory password into every application, and every application can see it. That is the opposite of the federation model you learned in [[10 - SSO Concepts]], where only the identity provider sees the password. [[09 - Sync vs Federation vs Authenticating Against LDAP]] returns to this.

## Where directories show up in IAM

- **Operating-system login.** Windows machines joined to an Active Directory domain authenticate with Kerberos against domain controllers ([[07 - Kerberos, SPNEGO and NTLM]]). Linux machines use SSSD or `nslcd` to look users and groups up over LDAP, with the POSIX attributes (`uidNumber`, `gidNumber`, `memberUid`) from [[05 - Groups and Membership]].
- **Network access.** Wi-Fi (WPA2/WPA3-Enterprise) and VPN concentrators use RADIUS (Remote Authentication Dial-In User Service), and the RADIUS server checks the password against the directory.
- **Applications.** Wikis, ticket systems, Git servers, Grafana and many others have an "LDAP authentication" setting: a server URL, a bind account, a base DN and a filter.
- **Identity providers.** Keycloak, Dex, Microsoft Entra Connect and others read users from a directory and then offer modern protocols (OIDC, OpenID Connect, and SAML, the Security Assertion Markup Language) to applications. This is the federation model, and it is how a directory fits into an Ory-based design ([[Lab 14 - LDAP with OpenLDAP]]).
- **HR-driven provisioning.** The HR system is the true source of joiners and leavers; the directory is often the first system it writes to, and every other system reads from the directory.

## Seeing it: one directory, three clients

The demo starts an OpenLDAP server holding the Example Corp tree shown above, then asks it the same question with three unrelated clients: OpenLDAP's own command-line `ldapsearch`, `curl` (which can fetch LDAP URLs), and a Go program using the `github.com/go-ldap/ldap/v3` library. It also shows the server describing itself to an anonymous client, refusing a write by an account that may only read, and the server's own log of each operation.

The server image is built once from `demos/03-protocols/06-00-openldap/` and shared by every demo in this sub-module. Its `Dockerfile` pins the base image and the OpenLDAP package:

```dockerfile
FROM docker.io/library/debian:trixie-20261104-slim
ARG OPENLDAP_VERSION=2.6.10+dfsg-1
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      slapd=${OPENLDAP_VERSION} ldap-utils=${OPENLDAP_VERSION} \
 && rm -rf /var/lib/apt/lists/* /etc/ldap/slapd.d/* /var/lib/ldap/*
COPY entrypoint.sh /entrypoint.sh
COPY config.ldif seed.ldif /seed/
EXPOSE 389 636
ENTRYPOINT ["/entrypoint.sh"]
```

`config.ldif` configures the server (one database for `dc=example,dc=com`, the standard schemas, and two access rules: a user's password can be used to bind but never read, and any authenticated identity may read everything else). `seed.ldif` holds the people, groups and service accounts. Both are loaded with `slapadd` each time the container starts, so every run begins from the same state. The demo passwords are `<name>-secret`.

> [!warning] Toy configuration
> The demo directory uses fixed, published passwords and plain LDAP without TLS. It binds only to `127.0.0.1`. Never reuse these files for a real directory.

`main.go` (Go 1.27.4, `github.com/go-ldap/ldap/v3` v3.4.15):

```go
package main

import (
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/go-ldap/ldap/v3"
)

func main() {
	conn, err := ldap.DialURL(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	defer conn.Close()
	if err := conn.Bind("cn=svc-app,ou=services,dc=example,dc=com", "svc-app-secret"); err != nil {
		log.Fatal(err)
	}
	res, err := conn.Search(ldap.NewSearchRequest(
		"dc=example,dc=com", ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 0, 0, false,
		"(uid=asha)", []string{"cn", "mail", "title"}, nil))
	if err != nil {
		log.Fatal(err)
	}
	for _, e := range res.Entries {
		fmt.Println("dn:", e.DN)
		for _, a := range e.Attributes {
			fmt.Printf("  %s: %s\n", a.Name, strings.Join(a.Values, " | "))
		}
	}
}
```

`run.sh` (the helper functions `ldap_build`, `ldap_start`, `lx` and `ldap_stop` come from `06-00-openldap/lib.sh`; `lx` runs an OpenLDAP client tool inside the server container, so nothing needs installing on the host):

```bash
#!/usr/bin/env bash
# One directory, three unrelated clients, one protocol.
set -u
cd "$(dirname "$0")"
source ../06-00-openldap/lib.sh
NAME=u07-ldap-01 PORT=20701
SVC_DN="cn=svc-app,ou=services,dc=example,dc=com"
ldap_build && ldap_start $NAME $PORT || exit 1
go build -o bin/directory . || exit 1

echo "== 1. Anonymous: ask the server what it holds (the root DSE)"
lx $NAME ldapsearch -x -H ldap://localhost -LLL -s base -b "" namingContexts supportedLDAPVersion supportedExtension

echo "== 2a. Client 1: OpenLDAP's ldapsearch"
lx $NAME ldapsearch -x -H ldap://localhost -LLL -D "$SVC_DN" -w svc-app-secret -b dc=example,dc=com "(uid=asha)" cn mail title
echo "== 2b. Client 2: curl with an LDAP URL (RFC 4516)"
curl -s -u "$SVC_DN:svc-app-secret" "ldap://127.0.0.1:$PORT/dc=example,dc=com?cn,mail,title?sub?(uid=asha)" | sed '/^\s*$/d'
echo "== 2c. Client 3: a Go program using github.com/go-ldap/ldap/v3"
./bin/directory "ldap://127.0.0.1:$PORT"

echo "== 3. The service account tries to change Asha's title"
printf 'dn: uid=asha,ou=people,dc=example,dc=com\nchangetype: modify\nreplace: title\ntitle: CEO\n' |
  lx $NAME ldapmodify -x -H ldap://localhost -D "$SVC_DN" -w svc-app-secret

echo "== 4. What slapd logged (timestamps removed)"
$DOCKER logs $NAME 2>&1 | grep -E 'conn=100[1-5] op=' | grep -E 'BIND|SRCH|MOD|RESULT' | sed -E 's/^[0-9a-f.]+ 0x[0-9a-f]+ //'
ldap_stop $NAME
```

Run it with `./run.sh`: it uses the `docker` CLI, which also works on Podman if you first `export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock`; `DOCKER=podman ./run.sh` uses the podman CLI directly.

Output (OpenLDAP 2.6.10+dfsg-1 on `debian:trixie-20261104-slim`, curl 8.14.1, Go 1.27.4, go-ldap v3.4.15, rootless Podman 5.4.2, captured 2026-11-29; a second run printed identical output except the timing values `qtime` and `etime`; the log section is trimmed to the first two connections and the last one; the middle two, from curl and the Go program, have the same `BIND` and `SRCH` lines as the second):

```text
== 1. Anonymous: ask the server what it holds (the root DSE)
dn:
namingContexts: dc=example,dc=com
supportedExtension: 1.3.6.1.4.1.4203.1.11.1
supportedExtension: 1.3.6.1.4.1.4203.1.11.3
supportedExtension: 1.3.6.1.1.8
supportedExtension: 1.3.6.1.1.21.3
supportedExtension: 1.3.6.1.1.21.1
supportedLDAPVersion: 3

== 2a. Client 1: OpenLDAP's ldapsearch
dn: uid=asha,ou=people,dc=example,dc=com
cn: Asha Rao
mail: asha@example.com
title: Software Engineer

== 2b. Client 2: curl with an LDAP URL (RFC 4516)
DN: uid=asha,ou=people,dc=example,dc=com
	cn: Asha Rao
	mail: asha@example.com
	title: Software Engineer
== 2c. Client 3: a Go program using github.com/go-ldap/ldap/v3
dn: uid=asha,ou=people,dc=example,dc=com
  cn: Asha Rao
  mail: asha@example.com
  title: Software Engineer
== 3. The service account tries to change Asha's title
ldap_modify: Insufficient access (50)
modifying entry "uid=asha,ou=people,dc=example,dc=com"

== 4. What slapd logged (timestamps removed)
conn=1001 op=0 BIND dn="" method=128
conn=1001 op=0 RESULT tag=97 err=0 qtime=0.000007 etime=0.000065 text=
conn=1001 op=1 SRCH base="" scope=0 deref=0 filter="(objectClass=*)"
conn=1001 op=1 SRCH attr=namingContexts supportedLDAPVersion supportedExtension
conn=1001 op=1 SEARCH RESULT tag=101 err=0 qtime=0.000006 etime=0.000109 nentries=1 text=
conn=1001 op=2 UNBIND
conn=1002 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
conn=1002 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
conn=1002 op=0 RESULT tag=97 err=0 qtime=0.000010 etime=0.000182 text=
conn=1002 op=1 SRCH base="dc=example,dc=com" scope=2 deref=0 filter="(uid=asha)"
conn=1002 op=1 SRCH attr=cn mail title
conn=1002 op=1 SEARCH RESULT tag=101 err=0 qtime=0.000006 etime=0.000686 nentries=1 text=
conn=1002 op=2 UNBIND
…
conn=1005 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" method=128
conn=1005 op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
conn=1005 op=0 RESULT tag=97 err=0 qtime=0.000006 etime=0.000087 text=
conn=1005 op=1 MOD dn="uid=asha,ou=people,dc=example,dc=com"
conn=1005 op=1 MOD attr=title
conn=1005 op=1 RESULT tag=103 err=50 qtime=0.000006 etime=0.000087 text=
conn=1005 op=2 UNBIND
```

### Reading the output

**Section 1, the root DSE.** An anonymous client searched the entry with the empty name, with scope `base` (`scope=0` in the log) and filter `(objectClass=*)`. That is exactly the request RFC 4512 defines: "An LDAP server SHALL provide information about itself and other information that is specific to each server. This is represented as a group of attributes located in the root DSE, which is named with the DN with zero RDNs" ([RFC 4512 §5.1](https://www.rfc-editor.org/rfc/rfc4512#section-5.1)). DSE stands for DSA-specific entry. The answer says this server holds the tree rooted at `dc=example,dc=com` and speaks LDAPv3. The `supportedExtension` values are object identifiers (OIDs) for optional operations: `1.3.6.1.4.1.4203.1.11.1` is Password Modify ([RFC 3062](https://www.rfc-editor.org/rfc/rfc3062)), `1.3.6.1.4.1.4203.1.11.3` is "Who am I?" ([RFC 4532](https://www.rfc-editor.org/rfc/rfc4532)), `1.3.6.1.1.8` is Cancel ([RFC 3909](https://www.rfc-editor.org/rfc/rfc3909)), and `1.3.6.1.1.21.1` and `.3` are the start and end of the experimental transactions extension ([RFC 5805](https://www.rfc-editor.org/rfc/rfc5805)). StartTLS is missing because this server has no certificate; [[04 - Binds, LDAPS and StartTLS]] adds one and the OID appears.

**Section 2, three clients, one answer.** A C command-line tool, an LDAP URL fetched by `curl`, and a Go library produced the same entry. The log shows why: each client opened a connection, sent a `BIND` with the service account's DN (`method=128` is simple bind: 128 is `0x80`, the encoded BER tag of the `simple` password choice, `[0]`, in the protocol), then a `SRCH` with the same base, scope 2 (whole subtree) and filter `(uid=asha)`, asking for the same three attributes. The server cannot tell the clients apart, and does not need to. This is the property that made directories the integration point for every enterprise product. The curl URL is the RFC 4516 form `ldap://host:port/<base DN>?<attributes>?<scope>?<filter>`.

**Section 3, the server says no.** The service account is authenticated, and the access rule lets it read every non-password attribute, but not write. The server refused the modify with result code 50, `insufficientAccessRights`. No application code was involved: the rule lives in the directory and applies to every client.

**Section 4, what the server saw.** Every operation has a connection number and an operation number. `RESULT tag=97` is a bind response, `tag=101` a search result, `tag=103` a modify response (the numbers are the encoded BER tags of the ASN.1 types in [RFC 4511 §4](https://www.rfc-editor.org/rfc/rfc4511#section-4): 97 is `0x61`, `[APPLICATION 1]` BindResponse; 101 is `[APPLICATION 5]` SearchResultDone; 103 is `[APPLICATION 7]` ModifyResponse), and `err=` is the LDAP result code. `bind_ssf=0 ssf=0` means the security strength factor was zero: no encryption. The service account's password crossed the network in plain text, which is the subject of [[04 - Binds, LDAPS and StartTLS]]. One small difference between clients: in the trimmed middle of the log, the Go program's connection (1004) ends without an `UNBIND`, because `conn.Close()` closes the socket without sending one. The server does not mind. Connection numbers can differ between runs, because the start-up check also opens connections.

## How it looks in Ory

Ory has no LDAP support. In the v26.2.0 source of Kratos and Hydra, no Go file mentions LDAP, and Kratos's configuration schema (`embedx/config.schema.json`) has no LDAP method. The open-source Keto and Oathkeeper repositories at v26.2.0 do not mention it either, and Polis mentions it only in its AD FS (Active Directory Federation Services) setup instructions, as the "LDAP Attribute" column of a claim-mapping table (`components/setup-link-instructions/microsoft-adfs/2.mdx`). Polis's directory sync, the closest feature, accepts SCIM (System for Cross-domain Identity Management) pushes from identity providers such as Entra ID and Okta, plus a Google Workspace connector (`npm/src/directory-sync/types.ts`), but cannot read an LDAP directory.

That is a design position, not an omission you can configure away. Ory's components speak HTTP-based protocols (OIDC, OAuth 2.0, SAML through Polis, SCIM), and a directory reaches them through one of the three integration models in [[09 - Sync vs Federation vs Authenticating Against LDAP]]:

- **Federation:** put an identity provider that reads LDAP (Keycloak, Dex) in front of the directory and connect Kratos to it with OIDC, as in [[Lab 14 - LDAP with OpenLDAP]].
- **Sync or migration:** copy users from the directory into Kratos with the admin API, optionally verifying their old passwords against LDAP on first login with Kratos's password migration hook.
- **Authenticating against LDAP** directly is not available in Kratos.

> [!question] Verify against current documentation
> Ory Network and the Ory Enterprise License add features that the open-source builds do not have. This book found no LDAP feature in either while reading the v26.2.0 source and the documentation on 2026-11-29. Check the current Kratos documentation before assuming that is still true.

## Failure modes

| Symptom | Likely cause |
|---|---|
| A user disabled in the directory can still use an application | The application copied the user into its own database at first login and never checks the directory again ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) |
| Half-created users: an entry exists but group memberships are missing | Provisioning code assumed multi-entry atomicity; the group update failed after the user add |
| An application works against OpenLDAP but not Active Directory, or the other way round | Different schema (`uid` versus `sAMAccountName`), different group attributes, or different TLS defaults ([[06 - Active Directory for IAM Engineers]]) |
| Searches return nothing, without an error | The bound identity has no read access, and the server hides entries it may not see (result code 32, `noSuchObject`, or zero entries) |
| A change made on one server is not visible on another | Replication lag between directory servers; directories are eventually consistent across replicas |
| Every application asks for the user's directory password | The "authenticate against LDAP" integration model; expected, but a risk you should name ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) |

## Debugging

- **Start with the root DSE.** `ldapsearch -x -H ldap://host -s base -b "" '+'` works anonymously on most servers and tells you the naming contexts, supported LDAP versions, controls and extensions. If even this fails, the problem is network, TLS or the URL, not your filter.
- **Read the server log, not only the client error.** OpenLDAP's `stats` log level shows every bind, search and result code, as in section 4. [[05 - Debugging LDAP Binds and Searches]] reads this log line by line and notes how Active Directory reports failed binds differently.
- **Reproduce with a second client.** If `ldapsearch` returns the entry and your application does not, the difference is in the application's base DN, filter, bind identity or TLS settings.
- **Write down the four parameters** every LDAP integration has: server URL (scheme, host, port), bind DN, base DN and filter. Most misconfigurations are one of those four.

## When to use a directory

| Situation | Choice |
|---|---|
| Windows desktops and servers need domain login and Group Policy | Active Directory (or Samba as an AD domain controller); no realistic alternative |
| A Linux fleet needs central users, groups and `sudo` rules | A directory (OpenLDAP, 389 Directory Server, FreeIPA) read by SSSD |
| Wi-Fi, VPN or network devices that only speak RADIUS or LDAP | A directory, often behind a RADIUS server |
| A new web or mobile product with customer accounts | Not a directory. Use an identity service such as Kratos with its own database |
| Many internal web applications need SSO | An identity provider speaking OIDC or SAML, which may read users *from* a directory |
| Provisioning accounts into SaaS applications | SCIM, not LDAP ([[02 - SCIM Resources, Schemas and Endpoints]]) |

## Key takeaways

- A directory is a shared, authoritative, read-optimised store of people, groups and service accounts that many unrelated systems query with one standard protocol.
- Entries live in a tree and are named by their path, the distinguished name. Attributes are typed by a shared schema and often multi-valued.
- LDAP is the protocol, defined by RFC 4510 to RFC 4519. It came from X.500 and kept its vocabulary: DIT, DSA, DUA, root DSE.
- Unlike a relational database, a directory has no joins, guarantees atomicity only per operation, and enforces access control per attribute for every client.
- The server describes itself in the root DSE, which you can read anonymously on most servers.
- The classic integration gives every application the user's password. That is the biggest architectural difference from federation.
- Ory has no LDAP support. A directory reaches Ory through federation (an IdP in front) or through sync and migration.

## Common misconceptions

- **"LDAP is a database."** LDAP is a protocol. The directory server behind it has a database, but you never see it, and the protocol's model (tree, schema, per-entry atomicity) is very different from SQL.
- **"LDAP and Active Directory are the same thing."** Active Directory is one product that speaks LDAP, among other protocols, with its own schema and rules.
- **"A directory is an identity provider."** A directory stores identities and checks passwords. It does not issue tokens, run login pages, or federate with other organisations. An identity provider may use a directory as its user store.
- **"Directories are obsolete."** They are not modern for web applications, but they are still how most enterprises run Windows, Linux, Wi-Fi and VPN login, so every enterprise integration you build will meet one.
- **"An LDAP write of a user and its groups is all or nothing."** Each operation is atomic on its own. Several operations are not.

## Self-check questions

1. Name the two X.500 terms for a directory server and a directory client, and what the DIT is.
2. What exactly does a client send to read the root DSE, and why can it usually do so anonymously?
3. In the demo, how do you know from the server log that all three clients sent the same request?
4. Give two reasons why provisioning code that talks to a directory must be safe to retry.
5. Why did the service account's modify fail, and where is that rule enforced?
6. Why is "the application asks for the user's directory password" an architectural concern, not only an implementation detail?

> [!success]- Answers
> 1. A server is a Directory System Agent (DSA), a client a Directory User Agent (DUA). The Directory Information Tree is the hierarchy of entries, each named by its path from the root.
> 2. A search with an empty base DN, scope `baseObject`, filter `(objectClass=*)` and the names of the wanted attributes, because root DSE attributes are operational and only returned when asked for by name. Servers usually allow anonymous reads of it because clients need it to discover the server's capabilities before they authenticate.
> 3. The `SRCH` lines for connections 1002 to 1004 have the same base, scope (2, whole subtree), filter `(uid=asha)` and attribute list, and each was preceded by a simple `BIND` as the service account.
> 4. Each LDAP operation is atomic only on its own, so a failure can leave a user created without its group memberships. And replicas are eventually consistent, so a read right after a write on another server may not see it yet.
> 5. The server's access rule lets authenticated identities read but not write. The directory server enforces it, for every client, and returned result code 50, `insufficientAccessRights`.
> 6. Every application that sees the password can leak, log or misuse it, and users learn to type their main password into any form. In a federation model only the identity provider sees it, applications receive tokens, and a compromised application does not compromise the password.

## Exercises

1. Change the demo's `curl` URL to request the attributes `cn,mail,memberOf` with scope `one` and base `ou=people,dc=example,dc=com` and filter `(objectClass=inetOrgPerson)`. Predict how many entries come back before you run it.
2. Add `-s base -b "" '+'` (all operational attributes) to the anonymous root DSE search and look up two `supportedControl` OIDs in the RFCs. Which one will [[03 - LDAP Operations and Search Filters]] use for paging?
3. Bind the Go program as `uid=asha,ou=people,dc=example,dc=com` with `asha-secret` and try to read Ravi's `userPassword`. What does the server return, and which line of `config.ldif` causes it?
4. Write a one-page comparison for your team: for one internal application you know, which of the four LDAP parameters (URL, bind DN, base DN, filter) does it use, and what happens to a leaver's access?

## What changed in your mental model?

Before: LDAP is an old database that enterprises keep for historical reasons. After: a directory is a shared service with a standard protocol, a shared schema and server-side access control, built for one job: answering "who is this, and what are they in?" for every system in the company. Its model is a tree of entries named by path, with per-operation atomicity. It authenticates users but does not federate them, which is why modern designs put an identity provider in front of it.

## Can you explain this to a teammate?

A teammate asks why the company does not "just put the users in PostgreSQL" instead of running a directory. In two minutes, using the demo's three clients and the refused modify, explain what the directory gives that a private database does not, and what it does not give that the database would.

## Red-team this design

> Example Corp's new internal portal at `app.example.com` reads users from the directory. To keep things simple, the portal copies each user into its own PostgreSQL table at first login, including group memberships, and from then on only checks its own table. It asks users for their directory password on its own login form, binds to `ldap://ldap.example.com:389` with a service account that has write access "in case we need to update phone numbers later", and creates new users in the directory and then adds them to groups in two separate calls.

What can go wrong?

> [!success]- Discussion
> - **Stale copies:** a leaver disabled in the directory keeps portal access forever, and group changes never reach the portal. The portal must re-check the directory on every login (or sync deletions), or use federation.
> - **Plaintext LDAP:** the service account's password and every user's password cross the network unencrypted on port 389. Use LDAPS or StartTLS with certificate verification.
> - **Password exposure:** the portal sees every user's main password. A compromised portal, or a debug log, leaks them all. Federation through an IdP avoids this.
> - **Over-privileged service account:** write access "in case" means a portal compromise can change any entry, including group memberships that grant access to other systems. Grant read-only access to the attributes the portal needs.
> - **Non-atomic provisioning:** a failure between the user add and the group modify leaves half-provisioned users. Make the code idempotent and reconcile.

## Common interview and system-design question

*"What is LDAP, and how would you integrate a new internal web application with the company's directory?"* A strong answer distinguishes the protocol from the directory product, explains the tree, DN and schema briefly, and then refuses the naive design: the application should not collect directory passwords if it can avoid it. It proposes federation (an IdP such as Keycloak or Entra ID reads the directory; the app speaks OIDC), or, if the app must use LDAP directly, LDAPS with certificate verification, a read-only least-privilege service account, escaped filters, and a re-check of the directory at every login so that leavers lose access. Strong candidates mention per-operation atomicity, replica lag, and the difference between OpenLDAP and Active Directory schemas.

## What to build next

Extend the demo's Go program into a small "who is" command-line tool that takes an email address, binds as the service account, prints the person's DN, title and groups (`(member=<dn>)` under `ou=groups`), and exits non-zero if the person does not exist. You will keep extending it through this sub-module. Then read [[02 - The LDAP Data Model]] to learn exactly what the names and attributes you just printed are.

**Next:** [[02 - The LDAP Data Model]]
