#iam-ory #protocols

# Active Directory for IAM engineers

> [!abstract] What you will learn
> - The Active Directory (AD) vocabulary an integration engineer needs: domains, domain controllers, forests, trees, trusts, naming contexts and the global catalog.
> - The four ways AD names a user (`distinguishedName`, `sAMAccountName`, `userPrincipalName`, `DOMAIN\user`) and which one to use for what.
> - The stable identifiers `objectGUID` and `objectSid`, and how to decode them.
> - The account-state attributes integrations get wrong: `userAccountControl`, `pwdLastSet`, `accountExpires`, `lastLogonTimestamp`, `primaryGroupID`.
> - AD-specific LDAP behaviour: the bitwise and in-chain matching rules, `tokenGroups`, page and value-range limits, referrals to other partitions, and the bind error "data codes".
> - How to try all of this locally against a Samba AD domain controller, and where Samba differs from Windows.

## The problem

Most enterprises that run Windows keep their workforce identities in Active Directory, and most enterprise integrations start with "connect to AD". AD speaks LDAP (the Lightweight Directory Access Protocol), so engineers point a generic LDAP library at it and find that nothing behaves as in the OpenLDAP tutorial. Users are not under `ou=people` and have no `uid`. Their DN (distinguished name) contains their full name and changes when HR fixes a typo. Simple binds fail with "strong authentication required". A disabled user is still found by `(sAMAccountName=…)`. Searches return exactly 1,000 users. Group lists miss the group everyone is in. And bind failures come back as a hex string like `data 52e`.

This chapter gives you the AD model and the dozen attributes and behaviours that integrations depend on, verified against a live domain controller.

## The AD model in one page

Microsoft describes AD Domain Services (AD DS) as a directory service with "a set of rules, the schema", "a global catalog that contains information about every object in the directory", "a query and index mechanism", and "a replication service" in which "All domain controllers in a domain participate in replication and contain a complete copy of all directory information for their domain" ([Microsoft Learn: AD DS overview](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/get-started/virtual-dc/active-directory-domain-services-overview), read 2026-11-29).

| Term | Meaning |
|---|---|
| **Domain** | A unit of administration and replication, named by a DNS name (`example.com`) and an older NetBIOS name (`EXAMPLE`). Its LDAP root is `DC=example,DC=com` |
| **Domain controller (DC)** | A server holding a writable copy of its domain's directory. It is also a Kerberos KDC (key distribution center, [[07 - Kerberos, SPNEGO and NTLM]]) and an LDAP server |
| **Forest** | One or more domains sharing a schema, a configuration and a global catalog, with automatic trust between them. The forest, not the domain, is the security boundary |
| **Tree** | Domains in a forest with a contiguous DNS namespace (`example.com`, `in.example.com`) |
| **Trust** | A relationship that lets users of one domain or forest authenticate to resources in another |
| **Naming context (NC, partition)** | A separately replicated subtree: the domain NC (`DC=example,DC=com`), the configuration NC, the schema NC, and DNS application partitions. The root DSE lists them |
| **Global catalog (GC)** | A DC that also holds a read-only "partial replica of every naming context in the directory", "with only a small number of their attributes", served on port 3268 (3269 with TLS, Transport Layer Security) ([Microsoft Learn: Global Catalog](https://learn.microsoft.com/en-us/windows/win32/ad/global-catalog)) |
| **Organizational unit (OU)** | A container for objects and for delegating administration and Group Policy. OUs are not security groups |

## Naming a user

A user object carries several names, each for a different purpose. Microsoft lists them in [User Naming Attributes](https://learn.microsoft.com/en-us/windows/win32/ad/naming-properties):

| Name | Example | Notes |
|---|---|---|
| `distinguishedName` | `CN=Kabir Shah,OU=Bangalore,DC=example,DC=com` | The RDN is usually `CN=<full name>`, so the DN changes when the name changes or the user moves to another OU |
| `sAMAccountName` | `kabir` | "The logon name used to support clients and servers running earlier versions of the operating system". At most 20 characters, unique in the domain ([sAMAccountName](https://learn.microsoft.com/en-us/windows/win32/adschema/a-samaccountname)) |
| Down-level logon name | `EXAMPLE\kabir` | NetBIOS domain name plus `sAMAccountName`. What Windows shows as "user name" |
| `userPrincipalName` (UPN) | `kabir.shah@example.com` | "An Internet-style login name for a user based on the Internet standard RFC 822 … By convention, this should map to the user email name" ([userPrincipalName](https://learn.microsoft.com/en-us/windows/win32/adschema/a-userprincipalname)). By convention only: it can differ from `mail` |
| `mail` | `kabir@example.com` | Email address; not a login name, not guaranteed unique |

The trap is assuming two of these are the same. In the demo, Kabir's UPN is `kabir.shah@example.com` and his `mail` is `kabir@example.com`. An application that logs users in by UPN and then looks them up by `mail` finds nobody, or the wrong person.

## Stable identifiers

- **`objectGUID`**: 16 bytes, "set when the object is created and cannot be changed" ([objectGUID](https://learn.microsoft.com/en-us/windows/win32/adschema/a-objectguid)). The right key for any system that stores AD users. Its usual string form has the first three fields byte-swapped (little-endian), which is a classic source of mismatched IDs between tools.
- **`objectSid`**: the security identifier (SID), the domain SID plus a relative identifier (RID). Microsoft: "SIDs are unique within their scope (domain or local), and they're never reused" ([Security identifiers](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/understand-security-identifiers)). It changes if a user is migrated to another domain (the old one goes into `sIDHistory`), so `objectGUID` is the better key.

Both are binary. Filters on them need each byte escaped as `\xx` ([[03 - LDAP Operations and Search Filters]]); AD also accepts the string SID form in `(objectSid=S-1-5-…)`, as the demo uses.

## Account state

Whether an account may log in is spread over several attributes:

- **`userAccountControl`** is a bit field. Microsoft's table includes `ACCOUNTDISABLE` 0x0002, `LOCKOUT` 0x0010, `PASSWD_NOTREQD` 0x0020, `NORMAL_ACCOUNT` 0x0200, `DONT_EXPIRE_PASSWORD` 0x10000 and `PASSWORD_EXPIRED` 0x800000; "To disable a user's account, set the UserAccountControl attribute to 0x0202 (0x002 + 0x0200). In decimal, it's 514" ([Microsoft Learn: UserAccountControl flags](https://learn.microsoft.com/en-us/troubleshoot/windows-server/active-directory/useraccountcontrol-manipulate-account-properties)). The same page notes that the lockout and password-expired bits were replaced by the computed attribute `msDS-User-Account-Control-Computed`, so reading `LOCKOUT` from `userAccountControl` tells you nothing reliable.
- **`pwdLastSet`**: when the password was last changed, in 100-nanosecond intervals since 1 January 1601 (UTC). "If this value is set to 0 and the User-Account-Control attribute does not contain the UF_DONT_EXPIRE_PASSWD flag, then the user must set the password at the next logon" ([pwdLastSet](https://learn.microsoft.com/en-us/windows/win32/adschema/a-pwdlastset)).
- **`accountExpires`**: same time format. "A value of 0 or 0x7FFFFFFFFFFFFFFF (9223372036854775807) indicates that the account never expires" ([accountExpires](https://learn.microsoft.com/en-us/windows/win32/adschema/a-accountexpires)). Code that treats 0 as "expired in 1601" locks everyone out.
- **`lastLogonTimestamp`**: replicated, but only updated when the stored value is older than `msDS-LogonTimeSyncInterval` (the initial interval is "14 days minus random percentage of 5 days", [lastLogonTimestamp](https://learn.microsoft.com/en-us/windows/win32/adschema/a-lastlogontimestamp)). Good enough for "inactive for 90 days" reports, useless for "last login a minute ago".
- **`primaryGroupID`**: the RID of the user's primary group, normally 513 (Domain Users), not listed in `memberOf` ([[05 - Groups and Membership]]).

An integration that only searches `(sAMAccountName=…)` will find disabled, expired and locked users alike. Filter them out with the bitwise matching rule, and still let the bind decide.

## AD's LDAP extensions and limits

- **Matching rules.** `1.2.840.113556.1.4.803` (bitwise AND) and `1.2.840.113556.1.4.804` (bitwise OR) test bits in integer attributes, for example `(!(userAccountControl:1.2.840.113556.1.4.803:=2))` for "not disabled". `1.2.840.113556.1.4.1941` (`LDAP_MATCHING_RULE_IN_CHAIN`) follows links transitively ([Search Filter Syntax](https://learn.microsoft.com/en-us/windows/win32/adsi/search-filter-syntax)).
- **`objectCategory`** is indexed and single-valued; `(objectCategory=person)(objectClass=user)` is the conventional way to select people, because `objectClass=user` alone also matches computer accounts.
- **Page size.** `MaxPageSize` "controls the maximum number of objects that are returned in a single search result"; the documented policy example shows `MaxPageSize=1000` ([LDAP policies](https://learn.microsoft.com/en-us/troubleshoot/windows-server/active-directory/view-set-ldap-policy-using-ntdsutil)). Page with RFC 2696.
- **Value ranges.** `MaxValRange` (default 1,500) limits how many values of one attribute come back; a group with more members needs **ranged retrieval**, requesting `member;range=0-1499`, then the next range ([Attribute Range Retrieval](https://learn.microsoft.com/en-us/windows/win32/adsi/attribute-range-retrieval)). Code that reads `member` once sees at most 1,500 members of a large group.
- **`tokenGroups`**: a computed, base-scope-only attribute with every security group SID in the user's token, including nested and primary groups. Microsoft notes it "cannot be retrieved if no Global Catalog is present" ([Token-Groups](https://learn.microsoft.com/en-us/windows/win32/adschema/a-tokengroups)).
- **Referrals.** A subtree search from the domain root returns continuation references to the other naming contexts below it, and Microsoft documents that referral chasing "will attempt to use the current credentials to bind to the target of the referral" ([Referrals](https://learn.microsoft.com/en-us/windows/win32/ad/referrals)). Search the GC for forest-wide lookups instead.
- **Transport security.** AD DCs can refuse simple binds on unencrypted connections (LDAP signing) and bind tokens to the TLS channel (channel binding); [[04 - Binds, LDAPS and StartTLS]] covers both.

### Bind error data codes

A failed bind returns result 49 with a diagnostic message such as `80090308: LdapErr: DSID-…, comment: AcceptSecurityContext error, data 52e`. The `data` value is a Windows system error code in hex. The useful ones, from Microsoft's system error code lists ([1300 to 1699](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--1300-1699-), [1700 to 3999](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--1700-3999-)):

| `data` | Error | Meaning |
|---|---|---|
| `52e` | `ERROR_LOGON_FAILURE` (1326) | Unknown user or wrong password |
| `52f` | `ERROR_ACCOUNT_RESTRICTION` (1327) | Account restrictions, such as logon hours |
| `532` | `ERROR_PASSWORD_EXPIRED` (1330) | Password expired |
| `533` | `ERROR_ACCOUNT_DISABLED` (1331) | Account disabled |
| `701` | `ERROR_ACCOUNT_EXPIRED` (1793) | Account expired |
| `773` | `ERROR_PASSWORD_MUST_CHANGE` (1907) | User must change password at next logon |
| `775` | `ERROR_ACCOUNT_LOCKED_OUT` (1909) | Account locked out |

Log these codes for operators; show users only a generic message, or you tell Mallory which accounts exist and which are disabled.

## Seeing it: a Samba AD domain controller

Windows Server cannot run in a container here, so the demo runs **Samba 4.22 as an Active Directory domain controller**. Samba implements the AD protocols from Microsoft's open specifications (MS-ADTS and related documents), including the matching rules, `tokenGroups` and the global catalog, and it includes its own KDC. It is the standard way to test AD integrations without Windows, but it is not Windows: treat anything subtle as "verify against a Windows DC" (one difference is noted below).

The image (`demos/03-protocols/06-06-active-directory/samba/Dockerfile`) pins the Debian base and the Samba packages:

```dockerfile
FROM docker.io/library/debian:trixie-20261104-slim
ARG SAMBA_VERSION=2:4.22.11+dfsg-0+deb13u1
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      samba=${SAMBA_VERSION} samba-ad-dc=${SAMBA_VERSION} samba-ad-provision=${SAMBA_VERSION} \
      krb5-user ldb-tools ldap-utils \
 && rm -rf /var/lib/apt/lists/*
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
```

`entrypoint.sh` provisions a fresh domain `EXAMPLE.COM` (NetBIOS name `EXAMPLE`) on every start, installs the demo's TLS certificate, runs the seed script and starts Samba:

```sh
#!/bin/sh
# Provision a fresh Samba AD domain controller for EXAMPLE.COM on every start, seed it, run it.
set -e
rm -rf /etc/samba/smb.conf /var/lib/samba/private/* /var/lib/samba/sysvol/* 2>/dev/null || true
mkdir -p /var/lib/samba/private
samba-tool domain provision --realm=EXAMPLE.COM --domain=EXAMPLE --server-role=dc \
  --dns-backend=SAMBA_INTERNAL --adminpass='Admin-secret-1' --use-rfc2307 --host-name=dc1 >/var/log/provision.log 2>&1
cp /var/lib/samba/private/krb5.conf /etc/krb5.conf
if [ -f /certs/server.pem ]; then
  mkdir -p /var/lib/samba/private/tls
  cp /certs/server.key /var/lib/samba/private/tls/key.pem
  cp /certs/server.pem /var/lib/samba/private/tls/cert.pem
  cp /certs/ca.pem /var/lib/samba/private/tls/ca.pem
  chmod 600 /var/lib/samba/private/tls/key.pem
fi
if [ -x /seed.sh ]; then /seed.sh > /var/log/seed.log 2>&1; fi
exec samba -F --debug-stdout
```

`seed.sh` creates Example Corp in AD form: Asha with her login name as CN, Kabir in an OU with a UPN that differs from his mail, Mallory disabled, a service account, and the same nested groups as the OpenLDAP demos with three different scopes:

```sh
#!/bin/sh
# Example Corp in Active Directory form. Demo passwords only.
set -e
st() { samba-tool "$@"; }
st domain passwordsettings set --history-length=0 --min-pwd-age=0
st user create asha 'Asha-secret-1' --given-name=Asha --surname=Rao --mail-address=asha@example.com \
  --job-title='Software Engineer' --use-username-as-cn
st user create ravi 'Ravi-secret-1' --given-name=Ravi --surname=Menon --mail-address=ravi@example.com --job-title='IT Administrator'
st user create kabir 'Kabir-secret-1' --given-name=Kabir --surname=Shah --mail-address=kabir@example.com \
  --userou='OU=Bangalore' 2>/dev/null || { st ou add 'OU=Bangalore'; st user create kabir 'Kabir-secret-1' --given-name=Kabir --surname=Shah --mail-address=kabir@example.com --userou='OU=Bangalore'; }
st user create mallory 'Mallory-secret-1' --given-name=Mallory --surname=Contractor --mail-address=mallory@example.com
st user disable mallory
st user create svc-app 'Svc-app-secret-1' --description='Bind account for app.example.com'
st group add engineering --group-scope=Global --group-type=Security
st group add all-staff --group-scope=Universal --group-type=Security
st group add vpn-users --group-scope=Domain --group-type=Security
st group add contractors --group-scope=Global --group-type=Security
st group addmembers engineering asha,kabir
st group addmembers all-staff engineering,ravi
st group addmembers contractors mallory
st group addmembers vpn-users all-staff,contractors
cat > /tmp/upn.ldif <<'L'
dn: CN=Kabir Shah,OU=Bangalore,DC=example,DC=com
changetype: modify
replace: userPrincipalName
userPrincipalName: kabir.shah@example.com
L
ldbmodify -H /var/lib/samba/private/sam.ldb /tmp/upn.ldif
```

`run.sh` creates a throwaway CA (certificate authority) and a certificate with a proper subject alternative name for `dc1.example.com`, starts the DC, and runs the Go tour. Samba's own auto-generated certificate has only a common name and no SAN; while preparing this demo, a Go client with the Samba CA trusted refused it with `x509: certificate relies on legacy Common Name field, use SANs instead`, which is why the demo brings its own. Rootless Podman needs explicit ID mappings because Samba gives domain groups Unix IDs from 3,000,000 upwards:

```bash
#!/usr/bin/env bash
# A Samba Active Directory domain controller, and the AD attributes and features integrations rely on.
set -u
cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}
NAME=u07-dc-06 IMAGE=iam-book/samba-ad:4.22.11

# Rootless Podman cannot map the high group IDs (3000000+) Samba gives domain groups, so map them explicitly.
RUN=$DOCKER EXTRA=""
case "$DOCKER ${DOCKER_HOST:-}" in
  podman*|*podman.sock)
    RUN=podman EXTRA="--uidmap 0:0:60000 --uidmap 3000000:60000:5536 --gidmap 0:0:60000 --gidmap 3000000:60000:5536" ;;
esac
BUILD="$RUN build"; [ "$RUN" = docker ] && BUILD="docker build --load"

rm -rf tls && mkdir -p tls
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj "/CN=Example Demo CA" \
  -keyout tls/ca.key -out tls/ca.pem 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=dc1.example.com" \
  -keyout tls/server.key -out tls/server.csr 2>/dev/null
openssl x509 -req -in tls/server.csr -CA tls/ca.pem -CAkey tls/ca.key -CAcreateserial -days 1 \
  -extfile <(printf 'subjectAltName=DNS:dc1.example.com,DNS:example.com\nextendedKeyUsage=serverAuth') -out tls/server.pem 2>/dev/null

$BUILD -q -t $IMAGE samba >/dev/null || exit 1
$RUN rm -f $NAME >/dev/null 2>&1
$RUN run -d --name $NAME --hostname dc1.example.com --privileged --tmpfs /var/lib/samba:rw,size=512m $EXTRA \
  -v "$PWD/samba/seed.sh:/seed.sh:ro,Z" -v "$PWD/tls:/certs:ro,Z" \
  -p 127.0.0.1:20751:636 -p 127.0.0.1:20752:389 -p 127.0.0.1:20754:3269 $IMAGE >/dev/null || exit 1
for i in $(seq 1 120); do
  $RUN exec $NAME sh -c 'test -f /var/log/seed.log && ldapsearch -x -H ldap://localhost -s base -b "" dn' >/dev/null 2>&1 && break
  sleep 1
done
sleep 2
go build -o bin/adtour . || exit 1
./bin/adtour ldaps://127.0.0.1:20751 ldap://127.0.0.1:20752 ldaps://127.0.0.1:20754 tls/ca.pem
$RUN rm -f $NAME >/dev/null
rm -rf tls
```

> [!warning] Toy configuration
> The container runs privileged (Samba needs to write Windows security descriptors as extended attributes) with fixed demo passwords, on `127.0.0.1` only. It is a test fixture, not a deployment recipe.

`main.go` (Go 1.27.4, go-ldap v3.4.15) decodes GUIDs, SIDs, Windows file times and `userAccountControl` flags, and walks through ten checks:

```go
// adtour reads the attributes and features that AD integrations depend on.
package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/go-ldap/ldap/v3"
)

const base = "DC=example,DC=com"

var tlsCfg *tls.Config

func code(err error) string {
	if err == nil {
		return "0 success"
	}
	var le *ldap.Error
	if errors.As(err, &le) {
		return fmt.Sprintf("%d %s: %s", le.ResultCode, ldap.LDAPResultCodeMap[le.ResultCode], le.Err)
	}
	return err.Error()
}

func dial(url string) *ldap.Conn {
	c, err := ldap.DialURL(url, ldap.DialWithTLSConfig(tlsCfg))
	if err != nil {
		fmt.Println("dial:", err)
		os.Exit(1)
	}
	return c
}

func guid(b []byte) string {
	return fmt.Sprintf("%08x-%04x-%04x-%x-%x", binary.LittleEndian.Uint32(b[0:4]),
		binary.LittleEndian.Uint16(b[4:6]), binary.LittleEndian.Uint16(b[6:8]), b[8:10], b[10:16])
}

func sid(b []byte) string {
	auth := uint64(0)
	for _, x := range b[2:8] {
		auth = auth<<8 | uint64(x)
	}
	s := fmt.Sprintf("S-%d-%d", b[0], auth)
	for i := 0; i < int(b[1]); i++ {
		s += fmt.Sprintf("-%d", binary.LittleEndian.Uint32(b[8+4*i:]))
	}
	return s
}

func filetime(v string) string {
	n, _ := strconv.ParseInt(v, 10, 64)
	switch n {
	case 0:
		return "0 (never set / must change)"
	case 9223372036854775807:
		return "9223372036854775807 (never)"
	}
	return time.Unix(n/10000000-11644473600, 0).UTC().Format(time.RFC3339)
}

var uacFlags = []struct {
	bit  int
	name string
}{{0x2, "ACCOUNTDISABLE"}, {0x10, "LOCKOUT"}, {0x20, "PASSWD_NOTREQD"}, {0x200, "NORMAL_ACCOUNT"},
	{0x10000, "DONT_EXPIRE_PASSWORD"}, {0x40000, "SMARTCARD_REQUIRED"}, {0x400000, "DONT_REQ_PREAUTH"}, {0x800000, "PASSWORD_EXPIRED"}}

func uac(v string) string {
	n, _ := strconv.Atoi(v)
	var f []string
	for _, x := range uacFlags {
		if n&x.bit != 0 {
			f = append(f, x.name)
		}
	}
	if len(f) == 0 {
		return fmt.Sprintf("%d (no flags)", n)
	}
	return fmt.Sprintf("%d = %s", n, strings.Join(f, " | "))
}

func search(c *ldap.Conn, b string, scope int, filter string, attrs ...string) *ldap.SearchResult {
	r, err := c.Search(ldap.NewSearchRequest(b, scope, ldap.NeverDerefAliases, 0, 0, false, filter, attrs, nil))
	if err != nil {
		fmt.Println("search error:", code(err))
		return &ldap.SearchResult{}
	}
	return r
}

func rdn(dn string) string { return strings.SplitN(dn, ",", 2)[0] }

func main() {
	ldapsURL, plainURL, gcURL := os.Args[1], os.Args[2], os.Args[3]
	pem, _ := os.ReadFile(os.Args[4])
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(pem)
	tlsCfg = &tls.Config{RootCAs: pool, ServerName: "dc1.example.com"}

	fmt.Println("== 1. Simple bind over plain LDAP (389)")
	p := dial(plainURL)
	fmt.Println("bind svc-app@example.com:", code(p.Bind("svc-app@example.com", "Svc-app-secret-1")))
	p.Close()

	c := dial(ldapsURL)
	defer c.Close()
	fmt.Println("== 2. Root DSE over LDAPS")
	r := search(c, "", ldap.ScopeBaseObject, "(objectClass=*)", "defaultNamingContext", "configurationNamingContext",
		"schemaNamingContext", "rootDomainNamingContext", "dnsHostName", "domainFunctionality", "forestFunctionality",
		"isGlobalCatalogReady", "supportedSASLMechanisms")
	for _, a := range r.Entries[0].Attributes {
		fmt.Printf("  %s: %s\n", a.Name, strings.Join(a.Values, ", "))
	}

	fmt.Println("== 3. Three ways to name the same user in a bind")
	for _, name := range []string{"CN=asha,CN=Users,DC=example,DC=com", "asha@example.com", `EXAMPLE\asha`} {
		b := dial(ldapsURL)
		err := b.Bind(name, "Asha-secret-1")
		who, _ := b.WhoAmI(nil)
		fmt.Printf("  %-38s -> %s, whoami=%q\n", name, code(err), who.AuthzID)
		b.Close()
	}
	fmt.Println("== 3b. Failed binds and their diagnostic data codes")
	for _, t := range [][2]string{{"asha@example.com", "wrong"}, {"mallory@example.com", "Mallory-secret-1"}} {
		b := dial(ldapsURL)
		fmt.Printf("  %-20s %-18q -> %s\n", t[0], t[1], code(b.Bind(t[0], t[1])))
		b.Close()
	}
	b := dial(ldapsURL)
	fmt.Println("  unauthenticated bind as asha@example.com ->", code(b.UnauthenticatedBind("asha@example.com")))
	b.Close()

	if err := c.Bind("svc-app@example.com", "Svc-app-secret-1"); err != nil {
		fmt.Println(code(err))
		return
	}
	fmt.Println("== 4. The attributes integrations use (bound as svc-app)")
	r = search(c, base, ldap.ScopeWholeSubtree, "(|(sAMAccountName=asha)(sAMAccountName=kabir)(sAMAccountName=mallory))",
		"sAMAccountName", "userPrincipalName", "mail", "objectGUID", "objectSid", "userAccountControl",
		"msDS-User-Account-Control-Computed", "pwdLastSet", "accountExpires", "primaryGroupID", "memberOf")
	for _, e := range r.Entries {
		fmt.Println(" ", e.DN)
		fmt.Printf("    sAMAccountName=%s  userPrincipalName=%s  mail=%s\n", e.GetAttributeValue("sAMAccountName"),
			e.GetAttributeValue("userPrincipalName"), e.GetAttributeValue("mail"))
		fmt.Printf("    objectGUID=%s\n    objectSid=%s\n", guid(e.GetRawAttributeValue("objectGUID")), sid(e.GetRawAttributeValue("objectSid")))
		fmt.Printf("    userAccountControl=%s  computed=%s\n", uac(e.GetAttributeValue("userAccountControl")),
			uac(e.GetAttributeValue("msDS-User-Account-Control-Computed")))
		fmt.Printf("    pwdLastSet=%s  accountExpires=%s\n", filetime(e.GetAttributeValue("pwdLastSet")), filetime(e.GetAttributeValue("accountExpires")))
		var groups []string
		for _, g := range e.GetAttributeValues("memberOf") {
			groups = append(groups, rdn(g))
		}
		fmt.Printf("    primaryGroupID=%s  memberOf=%v\n", e.GetAttributeValue("primaryGroupID"), groups)
	}

	fmt.Println("== 5. Enabled people only (bitwise AND matching rule 1.2.840.113556.1.4.803)")
	r = search(c, base, ldap.ScopeWholeSubtree, "(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))", "sAMAccountName")
	var names []string
	for _, e := range r.Entries {
		names = append(names, e.GetAttributeValue("sAMAccountName"))
	}
	fmt.Println(" ", strings.Join(names, " "))

	fmt.Println("== 6. Nested groups with LDAP_MATCHING_RULE_IN_CHAIN (1.2.840.113556.1.4.1941)")
	r = search(c, base, ldap.ScopeWholeSubtree, "(member:1.2.840.113556.1.4.1941:=CN=asha,CN=Users,DC=example,DC=com)", "1.1")
	names = nil
	for _, e := range r.Entries {
		names = append(names, rdn(e.DN))
	}
	fmt.Println("  groups containing asha, at any depth:", strings.Join(names, " "))
	r = search(c, base, ldap.ScopeWholeSubtree, "(&(objectCategory=person)(memberOf:1.2.840.113556.1.4.1941:=CN=vpn-users,CN=Users,DC=example,DC=com))", "sAMAccountName")
	names = nil
	for _, e := range r.Entries {
		names = append(names, e.GetAttributeValue("sAMAccountName"))
	}
	fmt.Println("  people in vpn-users, at any depth:", strings.Join(names, " "))

	fmt.Println("== 7. tokenGroups: every security group SID in asha's token")
	r = search(c, "CN=asha,CN=Users,DC=example,DC=com", ldap.ScopeBaseObject, "(objectClass=*)", "tokenGroups")
	for _, raw := range r.Entries[0].GetRawAttributeValues("tokenGroups") {
		s := sid(raw)
		name := "(no object in this domain partition)"
		if g := search(c, base, ldap.ScopeWholeSubtree, "(objectSid="+s+")", "sAMAccountName"); len(g.Entries) == 1 {
			name = g.Entries[0].GetAttributeValue("sAMAccountName")
		}
		fmt.Printf("  %-48s %s\n", s, name)
	}

	fmt.Println("== 8. Group scope and type (groupType)")
	r = search(c, base, ldap.ScopeWholeSubtree, "(|(cn=engineering)(cn=all-staff)(cn=vpn-users)(cn=Domain Users))", "cn", "groupType")
	scopes := map[int64]string{2: "global", 4: "domain local", 8: "universal"}
	for _, e := range r.Entries {
		n, _ := strconv.ParseInt(e.GetAttributeValue("groupType"), 10, 32)
		kind := "distribution"
		if n < 0 {
			kind = "security"
		}
		fmt.Printf("  %-13s groupType=%-12d %s, %s\n", e.GetAttributeValue("cn"), n, kind, scopes[n&0xE])
	}

	fmt.Println("== 9. Global catalog (3269): search the whole forest from the empty base")
	gc := dial(gcURL)
	gc.Bind("svc-app@example.com", "Svc-app-secret-1")
	r = search(gc, "", ldap.ScopeWholeSubtree, "(mail=kabir@example.com)", "sAMAccountName")
	for _, e := range r.Entries {
		fmt.Println(" ", e.DN, e.GetAttributeValue("sAMAccountName"))
	}
	gc.Close()

	fmt.Println("== 10. A subtree search from the domain root also returns continuation references")
	r = search(c, base, ldap.ScopeWholeSubtree, "(sAMAccountName=asha)", "1.1")
	fmt.Println("  entries:", len(r.Entries))
	for _, ref := range r.Referrals {
		fmt.Println("  reference:", ref)
	}
}
```

Output (Samba 4.22.11 from Debian trixie, Go 1.27.4, go-ldap v3.4.15, rootless Podman 5.4.2, captured 2026-11-29; a second run differed only in the random GUIDs, the domain SID, the `pwdLastSet` times and the order of results in sections 4, 5, 6 and 8, which AD does not guarantee):

```text
== 1. Simple bind over plain LDAP (389)
bind svc-app@example.com: 8 Strong Auth Required: BindSimple: Transport encryption required.
== 2. Root DSE over LDAPS
  configurationNamingContext: CN=Configuration,DC=example,DC=com
  defaultNamingContext: DC=example,DC=com
  rootDomainNamingContext: DC=example,DC=com
  schemaNamingContext: CN=Schema,CN=Configuration,DC=example,DC=com
  dnsHostName: dc1.example.com
  supportedSASLMechanisms: GSS-SPNEGO, GSSAPI, NTLM
  domainFunctionality: 4
  forestFunctionality: 4
  isGlobalCatalogReady: TRUE
== 3. Three ways to name the same user in a bind
  CN=asha,CN=Users,DC=example,DC=com     -> 0 success, whoami="u:EXAMPLE\\asha"
  asha@example.com                       -> 0 success, whoami="u:EXAMPLE\\asha"
  EXAMPLE\asha                           -> 0 success, whoami="u:EXAMPLE\\asha"
== 3b. Failed binds and their diagnostic data codes
  asha@example.com     "wrong"            -> 49 Invalid Credentials: 80090308: LdapErr: DSID-0C0903A9, comment: AcceptSecurityContext error, data 52e, v1db1
  mallory@example.com  "Mallory-secret-1" -> 49 Invalid Credentials: 80090308: LdapErr: DSID-0C0903A9, comment: AcceptSecurityContext error, data 533, v1db1
  unauthenticated bind as asha@example.com -> 49 Invalid Credentials: 80090308: LdapErr: DSID-0C0903A9, comment: AcceptSecurityContext error, data 52e, v1db1
== 4. The attributes integrations use (bound as svc-app)
  CN=Kabir Shah,OU=Bangalore,DC=example,DC=com
    sAMAccountName=kabir  userPrincipalName=kabir.shah@example.com  mail=kabir@example.com
    objectGUID=2d4bf874-9826-42c8-bfdc-3235fcc372ae
    objectSid=S-1-5-21-798780538-3655386122-283158511-1105
    userAccountControl=512 = NORMAL_ACCOUNT  computed=0 (no flags)
    pwdLastSet=2026-11-29T10:01:47Z  accountExpires=9223372036854775807 (never)
    primaryGroupID=513  memberOf=[CN=engineering]
  CN=asha,CN=Users,DC=example,DC=com
    sAMAccountName=asha  userPrincipalName=asha@example.com  mail=asha@example.com
    objectGUID=c84a2e99-0928-4a63-9556-9b3421b7d265
    objectSid=S-1-5-21-798780538-3655386122-283158511-1103
    userAccountControl=512 = NORMAL_ACCOUNT  computed=0 (no flags)
    pwdLastSet=2026-11-29T10:01:47Z  accountExpires=9223372036854775807 (never)
    primaryGroupID=513  memberOf=[CN=engineering]
  CN=Mallory Contractor,CN=Users,DC=example,DC=com
    sAMAccountName=mallory  userPrincipalName=mallory@example.com  mail=mallory@example.com
    objectGUID=b84faf9f-8d6a-4394-bbc4-e9675576bfaa
    objectSid=S-1-5-21-798780538-3655386122-283158511-1106
    userAccountControl=514 = ACCOUNTDISABLE | NORMAL_ACCOUNT  computed=0 (no flags)
    pwdLastSet=2026-11-29T10:01:48Z  accountExpires=9223372036854775807 (never)
    primaryGroupID=513  memberOf=[CN=contractors]
== 5. Enabled people only (bitwise AND matching rule 1.2.840.113556.1.4.803)
  ravi svc-app kabir Administrator asha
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
== 9. Global catalog (3269): search the whole forest from the empty base
  CN=Kabir Shah,OU=Bangalore,DC=example,DC=com kabir
== 10. A subtree search from the domain root also returns continuation references
  entries: 1
  reference: ldaps://example.com/CN=Configuration,DC=example,DC=com
  reference: ldaps://example.com/DC=DomainDnsZones,DC=example,DC=com
  reference: ldaps://example.com/DC=ForestDnsZones,DC=example,DC=com
```

### Reading the output

**Section 1, plain LDAP refused.** Samba's default, `ldap server require strong auth = yes`, which its manual equates with Windows' `LdapEnforceChannelBinding=2` and which allows simple binds only "over TLS encrypted connections" ([smb.conf(5)](https://www.samba.org/samba/docs/current/man-html/smb.conf.5.html)), refuses simple binds without TLS with result 8, `strongerAuthRequired`, the behaviour Windows DCs show once LDAP signing is required ([[04 - Binds, LDAPS and StartTLS]]). Expect it from any modern DC and use LDAPS (636) or StartTLS.

**Section 2, the root DSE.** It names the domain NC, the configuration and schema NCs, the forest root (`rootDomainNamingContext`), the DC's DNS name, the functional levels, and whether this DC is a global catalog. The SASL (Simple Authentication and Security Layer) list (`GSS-SPNEGO`, `GSSAPI`, `NTLM`) is what Windows clients use for signed binds.

**Section 3, one user, three bind names.** The DN, the UPN and the down-level `EXAMPLE\asha` all authenticated Asha, and "Who am I?" reported her as `u:EXAMPLE\asha` each time. AD accepts these name forms in a simple bind, which OpenLDAP does not: there, only a DN works. Integrations can therefore bind with the UPN and skip the search step, but they still need a search to get the DN, the GUID and the groups.

**Section 3b, failures carry reasons.** A wrong password gave `data 52e` (logon failure). Mallory's correct password gave `data 533`: account disabled. An **unauthenticated bind** (UPN with empty password) failed with 52e, so this DC does not fall into the trap from [[04 - Binds, LDAPS and StartTLS]]. Your application must still reject empty passwords itself, because you cannot verify every server's behaviour.

**Section 4, three identifiers and the account state.**
- Kabir lives in `OU=Bangalore` and his RDN is his full name; Asha's RDN is her login name because she was created with `--use-username-as-cn`. Both are normal in real domains, which is why no code should parse names out of DNs.
- Kabir's UPN, `kabir.shah@example.com`, differs from his `mail`. Pick one login attribute and one email attribute deliberately.
- `objectGUID` and `objectSid` are decoded from binary. The SIDs share the domain part `S-1-5-21-798780538-3655386122-283158511` and differ in the RID (1103, 1105, 1106).
- Mallory's `userAccountControl` is 514, `ACCOUNTDISABLE | NORMAL_ACCOUNT`, the value Microsoft's documentation gives for a disabled account. Her entry was found by the same search as everyone else's.
- `computed=0`: none of the lockout or expiry conditions in `msDS-User-Account-Control-Computed` apply.
- `accountExpires` is the "never" value, and `primaryGroupID` 513 (Domain Users) does not appear in any `memberOf`.

**Section 5, enabled people.** The bitwise rule removed Mallory. The list still includes `svc-app` and `Administrator`, which are people according to `objectCategory`: AD has no built-in distinction between human and service accounts. Put service accounts in their own OU and exclude it, or mark them with an attribute.

**Section 6, in-chain.** One search returned every group Asha is in at any depth, and another every person in `vpn-users`, including disabled Mallory. Membership queries do not care about account state; combine them with the bitwise filter when it matters.

**Section 7, `tokenGroups`.** Five SIDs: the three groups from section 6, Domain Users (the primary group) and the built-in Users group (S-1-5-32-545), which contains Domain Users. This is the set Windows puts in Asha's access token, and the most complete answer to "what is she in?".

**Section 8, `groupType`.** Security groups have the high bit set, which makes the 32-bit value negative; the low bits give the scope (2 global, 4 domain local, 8 universal). The values match the scopes `seed.sh` requested.

**Section 9, the global catalog.** A subtree search from the *empty* base on port 3269 found Kabir without knowing his domain or OU. In a multi-domain forest, this is how you find a user anywhere. A Windows GC returns only the attributes in the partial attribute set (those whose schema definition has `isMemberOfPartialAttributeSet` set). Samba does not appear to enforce this for its own domain: a quick `ldapsearch` against the same container on port 3269 also returned `title`, which this Samba schema does not mark as a GC attribute. Do not test GC attribute availability against Samba.

**Section 10, references.** The search for Asha from `DC=example,DC=com` returned her entry plus three continuation references, to the configuration NC and the two DNS application partitions, because they sit below the domain root in the namespace. A library that chases referrals would open three more connections, with the service account's credentials, to `example.com`. Disable chasing.

## How it looks in Ory

Ory has no AD connector. The open-source routes from [[09 - Sync vs Federation vs Authenticating Against LDAP]] apply:

- **Federation:** put an IdP (identity provider) that speaks to AD in front (Microsoft AD FS, Active Directory Federation Services; Keycloak with an AD user federation, or Microsoft Entra ID synced from AD) and connect it to Kratos with OIDC (OpenID Connect), or to Polis with SAML (Security Assertion Markup Language) for customers' ADs ([[01 - Ory Polis - Enterprise SSO as OAuth]]).
- **Sync:** import users into Kratos keyed by `objectGUID` in `external_id`, and filter out disabled accounts with the bitwise rule.
- **Authorization:** groups from `tokenGroups` or the in-chain rule become Keto relationships or token claims ([[05 - Groups and Membership]]).

AD password hashes cannot be exported over LDAP: MS-ADTS says "The unicodePwd attribute is never returned by an LDAP search" ([MS-ADTS 3.1.1.3.1.5.1](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-adts/6e803168-f140-4d23-b2d3-c3a8ab5917d2)), so the "import hashes" path from OpenLDAP does not exist for AD. Kratos's password migration hook, which verifies the password with a bind on first login, does work against AD.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Result 8 or "strong authentication required" on bind | Simple bind without TLS on a DC that requires signing; use LDAPS or StartTLS |
| `x509: certificate relies on legacy Common Name field` | DC certificate without a SAN; issue one with the DC's DNS names |
| Disabled users can still use the app | Search found them and the app never bound as them, or it trusted a cached session; filter with `userAccountControl:1.2.840.113556.1.4.803:=2` and re-check at login |
| Everyone appears locked out or expired | `accountExpires` 0 treated as a date, or `pwdLastSet` 0 misread |
| Exactly 1,000 users returned | `MaxPageSize`; page the search |
| Large groups show at most 1,500 members | `MaxValRange`; use ranged retrieval |
| Users miss permissions granted to Domain Users | Primary group ignored; use `tokenGroups` |
| Duplicate users after a rename or OU move | Keyed on DN or `sAMAccountName` instead of `objectGUID` |
| GUIDs do not match between tools | Byte order: AD's string form swaps the first three fields |
| Searches from the domain root hang | Referral chasing to other partitions |

## Debugging

- **Read the root DSE first** (anonymous reads of it are allowed on AD): naming contexts, `dnsHostName`, `isGlobalCatalogReady`, supported SASL mechanisms and controls.
- **Decode the bind `data` code** with the table above before guessing.
- **Check account state on the server:** read `userAccountControl`, `msDS-User-Account-Control-Computed`, `pwdLastSet`, `accountExpires` and `lockoutTime` for the user.
- **Compare `memberOf` with `tokenGroups`** when a user's permissions look wrong.
- **Use the GC (3268/3269) for "where is this user?"** and the domain LDAP port for full attributes.
- **On Windows**, `ldp.exe` and `dsquery` give the same view; on Linux, `ldapsearch -H ldaps://dc1.example.com -D user@example.com -W`.

## When to use which AD identifier and feature

| Purpose | Use |
|---|---|
| Key in your database | `objectGUID` |
| What users type | UPN (or `sAMAccountName` for legacy Windows flows), chosen once and documented |
| Email | `mail`, never assumed equal to the UPN |
| Is the account usable? | The bind result (with data code), plus `userAccountControl` and the computed attribute for reporting |
| Groups for authorization | `tokenGroups`, or the in-chain rule for a specific group |
| Find a user anywhere in a multi-domain forest | Global catalog |
| Web SSO (single sign-on) for AD users | Federation (AD FS, Entra ID, Keycloak) rather than raw LDAP |

## Key takeaways

- AD is a multi-master, multi-partition directory with forests as the security boundary and a global catalog for forest-wide search.
- A user has several names (DN, `sAMAccountName`, UPN, `DOMAIN\user`, `mail`); they are not interchangeable and can all change. `objectGUID` is the stable key.
- Account state lives in `userAccountControl` (with lockout and password expiry in the computed attribute), `pwdLastSet`, `accountExpires` and the bind result's data code.
- AD adds bitwise and in-chain matching rules, `tokenGroups`, page and value-range limits, and referrals to other partitions.
- Modern DCs refuse plain-text simple binds; use LDAPS with a certificate that has a SAN.
- Samba is a faithful enough AD DC for integration tests, with known differences such as the GC attribute set.

## Common misconceptions

- **"The UPN is the email address."** Only by convention.
- **"A search that finds the user means the user may log in."** Disabled and expired accounts are found too.
- **"`memberOf` lists all of a user's groups."** Not the primary group, and not nested groups.
- **"`LOCKOUT` in `userAccountControl` tells me if the account is locked."** That bit was replaced by `msDS-User-Account-Control-Computed`.
- **"LDAP against AD is just LDAP."** It is, plus enough extensions and limits that generic code breaks at 1,000 users, 1,500 members, or the first referral.
- **"Entra ID is AD in the cloud."** Microsoft Entra ID is a cloud identity provider whose applications use OIDC, SAML and SCIM (System for Cross-domain Identity Management); it is often synchronised from AD, and LDAP access to it needs a separate managed service. Check Microsoft's current documentation before assuming any LDAP feature.

## Self-check questions

1. Name four names a single AD user can have and one thing each is used for.
2. Why is `objectGUID` a better key than `objectSid` or the DN?
3. What do `data 52e` and `data 533` mean, and why should users not see them?
4. Mallory's correct password failed, but she was still found by the search in section 4. What should an integration conclude, and which filter excludes her?
5. Which two groups in Asha's `tokenGroups` were not in her `memberOf`, and why?
6. Why did the search in section 10 return references, and what should a client do with them?

> [!success]- Answers
> 1. DN (current location in the tree), `sAMAccountName` (legacy logon name, at most 20 characters), UPN (Internet-style logon name), `DOMAIN\user` (down-level logon form); `mail` is the email address.
> 2. It is assigned at creation and never changes; the DN changes on rename or move, and the SID changes when a user is migrated between domains.
> 3. `52e` is `ERROR_LOGON_FAILURE` (unknown user or wrong password), `533` is `ERROR_ACCOUNT_DISABLED`. Showing them tells an attacker which accounts exist and which are disabled.
> 4. Being found is not permission to log in; the bind result is authoritative. Exclude disabled accounts with `(!(userAccountControl:1.2.840.113556.1.4.803:=2))`.
> 5. Domain Users (her primary group, `primaryGroupID` 513) and the built-in Users group, which contains Domain Users. Neither appears in `memberOf`: `memberOf` excludes the primary group and lists only direct memberships.
> 6. The domain root has other naming contexts below it in the namespace (configuration and DNS partitions), so the DC returned continuation references for them. Clients should not chase them; use the global catalog for forest-wide searches and a narrower base for domain searches.

## Exercises

1. Add `lockoutTime` and `badPwdCount` to section 4, then fail Asha's bind repeatedly and watch them change. Does Samba's default password policy lock her out, and after how many attempts (`samba-tool domain passwordsettings show`)?
2. Add 1,600 users to a group with a shell loop of `samba-tool group addmembers`, then read `member` once and with `member;range=0-*`. How many values come back each way?
3. Write a Go function that converts a GUID string from `Get-ADUser` output to the escaped binary filter form `(objectGUID=\xx\xx…)` and back, and test it against section 4.
4. Make Kabir's account expire now with `samba-tool user setexpiry kabir --days=0` (or an LDIF modify) and record the bind's data code.

## What changed in your mental model?

Before: AD is an LDAP server with different attribute names. After: AD is a replicated, multi-partition system with several user names, binary identifiers, account state spread over bit fields and computed attributes, transitive group features, hard result limits, referrals between partitions, and transport-security defaults that refuse plain binds. Integrations need to choose identifiers, filters and expansion methods deliberately, and test against a DC.

## Can you explain this to a teammate?

A teammate's new HR sync matches AD users to HR records by `userPrincipalName` and lowercases it, stores the DN as the ID, and treats any user found by `(sAMAccountName=…)` as active. Using section 4 of the demo output, explain in two minutes three ways this will go wrong and what to use instead.

## Red-team this design

> A SaaS vendor's "AD connector" asks customers for a domain admin account and connects to `ldap://<dc>:389`, falling back to "accept any certificate" when LDAPS fails. It reads all users with one unpaged search from the domain root with referral chasing on, keys users by `sAMAccountName`, decides group membership from `memberOf`, and treats users as active unless `userAccountControl` equals 514. It shows the raw bind error text to end users on the vendor's login page.

What can go wrong?

> [!success]- Discussion
> - **Domain admin service account** turns a vendor compromise into a domain compromise; a read-only account limited to the needed OUs and attributes is enough.
> - **Plain LDAP or unverified TLS** exposes the service account password and user passwords, or fails outright on DCs that require signing.
> - **Unpaged, root-based search with chasing** stops at `MaxPageSize`, so users beyond the first 1,000 are silently missing, and referrals send credentials to other partitions.
> - **`sAMAccountName` as key** breaks on renames and lets a reused name inherit an old account; use `objectGUID`.
> - **`memberOf`** misses nested and primary groups.
> - **`== 514`** misses disabled accounts with other flags set (for example 66050, disabled plus password never expires); test the bit.
> - **Raw bind errors** (`data 533`, `data 775`) tell attackers which accounts exist, are disabled or locked.

## Common interview and system-design question

*"A customer wants to use their on-premises Active Directory to log in to your SaaS product. How would you design it?"* A strong answer prefers federation: the customer's AD FS or Entra ID (synced from AD) acts as a SAML or OIDC IdP, and your product (through Polis or a similar broker) never sees passwords or needs network access to the DC. If direct LDAP is unavoidable (an on-premises agent), it uses LDAPS with certificate validation, a least-privilege service account, paged searches, `objectGUID` keys, bitwise filters for disabled accounts, `tokenGroups` or in-chain for groups, generic user-facing errors, and SCIM or scheduled sync for deprovisioning. Strong candidates mention the forest as the trust boundary and the global catalog for multi-domain customers.

## What to build next

Extend `adtour` into an "AD integration self-test" command that a customer could run: it checks LDAPS and certificate SANs, binds with a service account, reports the domain and forest NCs, counts users with paging, checks for referrals from the configured base, tests a sample user's bind and decodes the data code, and prints a pass or fail per check. Then read [[07 - Kerberos, SPNEGO and NTLM]], which uses the same Samba DC as a Kerberos KDC.

**Next:** [[07 - Kerberos, SPNEGO and NTLM]]
