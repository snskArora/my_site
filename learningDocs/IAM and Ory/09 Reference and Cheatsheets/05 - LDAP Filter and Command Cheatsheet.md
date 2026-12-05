#iam-ory #reference

# LDAP filter and command cheatsheet

> [!abstract] What you will learn
> - Every search filter form in RFC 4515, with escaping rules for filter values and for distinguished names side by side.
> - Ready-made filters for the questions identity integrations ask: find one user, list active users, expand nested groups, find changes since a time.
> - The search parameters (base, scope, attributes, limits) and the LDAP URL format that packs them into one string.
> - The OpenLDAP command-line tools (`ldapsearch`, `ldapwhoami`, `ldapmodify`, `ldappasswd`, `ldapcompare` and friends), their flags and their exit codes, verified against `ldap-utils` 2.6.10.
> - The control and extended-operation OIDs you will see in a root DSE, and the Active Directory attributes, matching rules and limits that differ from plain LDAP.
> - The traps that produce empty-but-successful results, partial results or silent downgrades.

This page is for lookups. LDAP (Lightweight Directory Access Protocol, the protocol for reading and writing a directory of users and groups) is explained in [[01 - What a Directory Is]] and the chapters after it. Each row links the chapter that explains it. Result codes and Active Directory bind error codes are in [[07 - Identity Errors and Status Codes]].

Sources: the LDAP technical specification road map RFC 4510 and its parts (RFC 4511 protocol, RFC 4512 models, RFC 4513 authentication, RFC 4514 DN strings, RFC 4515 filter strings, RFC 4516 URLs), RFC 2849 (LDIF, the LDAP Data Interchange Format), the RFCs named per row, and Microsoft Learn pages read 2026-11-29. Command flags were checked against the `--help` output of OpenLDAP `ldap-utils` 2.6.10+dfsg-1 (Debian trixie, the image built by `demos/03-protocols/06-00-openldap/`), and every behaviour marked "verified" was run against that image's slapd on 2026-11-29.

## Filter syntax (RFC 4515)

A filter is prefix notation with parentheses around every item ([RFC 4515 §3](https://www.rfc-editor.org/rfc/rfc4515#section-3)).

| Form | Syntax | Example | True when | Chapter |
|---|---|---|---|---|
| Equality | `(attr=value)` | `(uid=asha)` | Some value equals the assertion under the attribute's equality matching rule | [[03 - LDAP Operations and Search Filters]] |
| Presence | `(attr=*)` | `(mail=*)` | The entry has the attribute. `attr=*` is always presence, never a substring | [[03 - LDAP Operations and Search Filters]] |
| Substring | `(attr=[initial]*[any*]...[final])` | `(cn=K*)`, `(mail=*@example.com)`, `(o=univ*of*mich*)` | A value matches the pattern under the substring rule | [[03 - LDAP Operations and Search Filters]] |
| Greater or equal | `(attr>=value)` | `(uidNumber>=10004)` | Ordering rule says so. There is no `>`; write `(!(attr<=value))` | [[03 - LDAP Operations and Search Filters]] |
| Less or equal | `(attr<=value)` | `(modifyTimestamp<=20261129000000Z)` | Ordering rule says so. There is no `<` | [[03 - LDAP Operations and Search Filters]] |
| Approximate | `(attr~=value)` | `(cn~=Asha Rau)` | A server-defined "sounds like" algorithm says so ([RFC 4511 §4.5.1.7.6](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.7.6)). Never use for security decisions | [[03 - LDAP Operations and Search Filters]] |
| Extensible, named rule | `(attr:rule:=value)` | `(cn:caseExactMatch:=Asha Rao)` | The named matching rule (name or OID) says so | [[03 - LDAP Operations and Search Filters]] |
| Extensible, DN components | `(attr:dn:=value)` | `(ou:dn:=services)` | The value also matches an RDN in the entry's own DN ([RFC 4511 §4.5.1.7.7](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.7.7)) | [[03 - LDAP Operations and Search Filters]] |
| Extensible, any attribute | `(:rule:=value)` | `(:1.2.3:=Wilma Flintstone)` | Any attribute supporting that rule matches | [[03 - LDAP Operations and Search Filters]] |
| AND | `(&(f1)(f2)...)` | `(&(objectClass=inetOrgPerson)(title=Software Engineer))` | All TRUE | [[03 - LDAP Operations and Search Filters]] |
| OR | `(\|(f1)(f2)...)` | `(\|(uid=asha)(uid=ravi))` | Any TRUE | [[03 - LDAP Operations and Search Filters]] |
| NOT | `(!(f))` | `(!(employeeType=contractor))` | Inner item FALSE. NOT of Undefined is Undefined | [[03 - LDAP Operations and Search Filters]] |

In Markdown tables the OR bar is shown escaped as `\|`; on the command line it is a plain `|` inside single quotes.

## Escaping: filter values versus DN values

| Context | Characters that must be escaped | How | Spec | go-ldap helper | Chapter |
|---|---|---|---|---|---|
| Filter assertion value | `*` `(` `)` `\` NUL | Backslash plus two hex digits: `\2a` `\28` `\29` `\5c` `\00` | [RFC 4515 §3](https://www.rfc-editor.org/rfc/rfc4515#section-3) | `ldap.EscapeFilter` | [[08 - LDAP Injection and Directory Security]] |
| Filter, bytes above 0x7F that are not valid UTF-8 | Each octet | `\xx` per octet (MUST when generating) | [RFC 4515 §3](https://www.rfc-editor.org/rfc/rfc4515#section-3) | `ldap.EscapeFilter` | [[06 - Active Directory for IAM Engineers]] |
| Filter, binary value (`objectGUID`, `objectSid`) | Every byte | `\xx` per byte, in wire order | [RFC 4515 §4](https://www.rfc-editor.org/rfc/rfc4515#section-4) example `(bin=\00\00\00\04)` | Build the string from the raw bytes | [[06 - Active Directory for IAM Engineers]] |
| DN attribute value | `"` `+` `,` `;` `<` `>` `\` NUL anywhere; `#` or space at the start; space at the end | Backslash before the character, or backslash plus two hex digits | [RFC 4514 §2.4](https://www.rfc-editor.org/rfc/rfc4514#section-2.4) | `ldap.EscapeDN` | [[08 - LDAP Injection and Directory Security]] |
| LDAP URL | Characters outside RFC 3986's reserved/unreserved sets, and `?` inside a component | Percent-encoding, applied after filter or DN escaping | [RFC 4516 §2.1](https://www.rfc-editor.org/rfc/rfc4516#section-2.1) | `net/url` | [[03 - LDAP Operations and Search Filters]] |

> [!example] Worked example
> Login name typed by Mallory: `*)(uid=*`. Unescaped filter: `(uid=*)(uid=*)`, which a lenient stack evaluates as "everyone". Escaped with `EscapeFilter`: `(uid=\2a\29\28uid=\2a)`, an equality test for that literal string, which matches nobody. A DN built from the name `Shah, Kabir` must be written `cn=Shah\, Kabir,ou=people,dc=example,dc=com`.

## Filter recipes

| Question | Filter | Notes | Chapter |
|---|---|---|---|
| One user by login name (OpenLDAP, inetOrgPerson) | `(&(objectClass=inetOrgPerson)(uid=<escaped>))` | Search under the people OU with size limit 2: more than one match is an error | [[04 - Binds, LDAPS and StartTLS]] |
| One user by login name (AD) | `(&(objectCategory=person)(objectClass=user)(sAMAccountName=<escaped>))` | `objectClass=user` alone also matches computer accounts | [[06 - Active Directory for IAM Engineers]] |
| AD user by UPN | `(userPrincipalName=<escaped>)` | UPN maps to email only by convention; never assume `mail` equals UPN | [[06 - Active Directory for IAM Engineers]] |
| AD users that are not disabled | `(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))` | Bit 0x2 is `ACCOUNTDISABLE`; the matching-rule value must be decimal | [[06 - Active Directory for IAM Engineers]] |
| AD security groups only | `(&(objectCategory=group)(groupType:1.2.840.113556.1.4.803:=2147483648))` | Microsoft's own example ([Search Filter Syntax](https://learn.microsoft.com/en-us/windows/win32/adsi/search-filter-syntax)) | [[05 - Groups and Membership]] |
| Direct groups of a user (any server) | `(member=uid=asha,ou=people,dc=example,dc=com)` under the groups OU | The DN is a filter value: escape it with `EscapeFilter`, not `EscapeDN` | [[05 - Groups and Membership]] |
| All groups of a user at any depth (AD) | `(member:1.2.840.113556.1.4.1941:=<user DN>)` | `LDAP_MATCHING_RULE_IN_CHAIN`; can be processor-intensive on high fan-out | [[05 - Groups and Membership]] |
| All members of a group at any depth (AD) | `(memberOf:1.2.840.113556.1.4.1941:=<group DN>)` | Same rule from the other side | [[05 - Groups and Membership]] |
| Groups by `posixGroup` membership | `(&(objectClass=posixGroup)(memberUid=asha))` | `memberUid` is a login name compared case-exactly; the primary group is not listed | [[05 - Groups and Membership]] |
| People who are not contractors | `(&(objectClass=inetOrgPerson)(!(employeeType=contractor)))` | Also matches people with no `employeeType` at all (inner item FALSE, so NOT is TRUE) | [[03 - LDAP Operations and Search Filters]] |
| Changed since a time | `(modifyTimestamp>=20261129000000Z)` | Generalized Time syntax; `modifyTimestamp` is operational, request it by name | [[03 - LDAP Operations and Search Filters]] |
| Literal asterisk in a value | `(cn=*\2a*)` | RFC 4515's own example | [[03 - LDAP Operations and Search Filters]] |
| Everything (count entries) | `(objectClass=*)` with attribute list `1.1` | Cheapest way to ask "how many match?" | [[03 - LDAP Operations and Search Filters]] |
| Users in an OU by DN component | `(&(objectClass=inetOrgPerson)(ou:dn:=people))` | Matches the RDN `ou=people` in the entry's DN | [[03 - LDAP Operations and Search Filters]] |

## Three-valued logic traps

RFC 4511 evaluates each filter item to TRUE, FALSE or Undefined and returns only TRUE entries; servers "MUST NOT return errors" for Undefined items ([RFC 4511 §4.5.1.7](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.7)).

| Filter | Result | Why | Chapter |
|---|---|---|---|
| `(uidd=asha)` (typo) | 0 entries, result 0 | Unknown attribute type: Undefined, silently | [[03 - LDAP Operations and Search Filters]] |
| `(!(uidNumber=abc))` | 0 entries, result 0 | `abc` is not a valid Integer, so the inner item is Undefined, and NOT keeps it Undefined | [[03 - LDAP Operations and Search Filters]] |
| `(!(employeeType=contractor))` | Includes entries without `employeeType` | Absent attribute makes equality FALSE, not Undefined | [[03 - LDAP Operations and Search Filters]] |
| `(description>=m)` on an attribute without an ordering rule | 0 entries | No ordering rule: Undefined | [[03 - LDAP Operations and Search Filters]] |
| `(uid=asha` (unbalanced) | Client error, never reaches the server | `ldapsearch` prints `Bad search filter (-7)` and exits 249 (verified); go-ldap returns its own code 201 | [[03 - LDAP Operations and Search Filters]] |

## Search parameters

| Parameter | Values | Wire value | Notes | Chapter |
|---|---|---|---|---|
| Base DN | Any DN; `""` is the root DSE | | Narrowest DN that covers the users | [[03 - LDAP Operations and Search Filters]] |
| Scope | `base`, `one` (singleLevel), `sub` (wholeSubtree) | 0, 1, 2 ([RFC 4511 §4.5.1.2](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.2)) | `ldapsearch -s children` (everything below the base, excluding it) is an OpenLDAP extension, not in RFC 4511 | [[03 - LDAP Operations and Search Filters]] |
| Alias dereferencing | never, searching, finding, always | 0 to 3 ([§4.5.1.3](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.3)) | `ldapsearch -a`, default `never` | [[03 - LDAP Operations and Search Filters]] |
| Size limit | Entries; 0 = no client limit | | Server limit still applies: OpenLDAP default 500, AD `MaxPageSize` 1,000 in Microsoft's policy example | [[03 - LDAP Operations and Search Filters]] |
| Time limit | Seconds; 0 = no client limit | | AD `MaxQueryDuration` (policy example 300 s) returns `timeLimitExceeded` ([LDAP policies](https://learn.microsoft.com/en-us/troubleshoot/windows-server/active-directory/view-set-ldap-policy-using-ntdsutil)) | [[06 - Active Directory for IAM Engineers]] |
| Types only | true/false | | `ldapsearch -A` | [[03 - LDAP Operations and Search Filters]] |
| Attributes | list; `*` all user attributes; `+` all operational attributes; `1.1` no attributes | | `1.1` only when alone ([§4.5.1.8](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.1.8)); `memberOf`, `entryUUID`, `modifyTimestamp` are operational in OpenLDAP and come back only by name or with `+` | [[05 - Groups and Membership]] |

## LDAP URL (RFC 4516)

`ldap://host:port/dn?attributes?scope?filter?extensions` ([RFC 4516 §2](https://www.rfc-editor.org/rfc/rfc4516#section-2)). Example generated by `ldapurl` (verified): `ldap://ldap.example.com:389/ou=people,dc=example,dc=com?cn,mail?sub?(uid=asha)`.

| Field | Default when absent ([RFC 4516 §3](https://www.rfc-editor.org/rfc/rfc4516#section-3)) | Notes |
|---|---|---|
| port | 389 | `ldaps://` (port 636) and `ldapi://` (Unix socket) are OpenLDAP-supported schemes, not defined in RFC 4516 |
| dn | `""` (zero-length DN) | |
| attributes | All user attributes | |
| scope | `base` | Not `sub`: a URL without a scope reads one entry |
| filter | `(objectClass=*)` | |
| extensions | None | `!` prefix makes one critical |

Referral URLs from a server use the same format; a continuation reference from a one-level search ends in `??base` ([RFC 4511 §4.5.3](https://www.rfc-editor.org/rfc/rfc4511#section-4.5.3)), as captured in [[03 - LDAP Operations and Search Filters]].

## OpenLDAP command-line tools

All tools share the "common options" below. Use `-x` for a simple bind with a DN and password, and `-Y` for a SASL mechanism.

| Common flag | Meaning |
|---|---|
| `-H URI` | Server, e.g. `ldap://ldap.example.com`, `ldaps://ldap.example.com`, `ldapi:///` |
| `-x` | Simple authentication |
| `-D binddn` | Bind DN |
| `-w passwd` / `-W` / `-y file` | Password on the command line (visible in `ps` and shell history) / prompt / read from file. Prefer `-W` or `-y` |
| `-Z` / `-ZZ` | StartTLS request / StartTLS **required**. `-Z` carries on in plain text if StartTLS fails |
| `-Y mech`, `-U authcid`, `-X authzid`, `-Q` | SASL mechanism (e.g. `EXTERNAL`, `GSSAPI`), authentication identity, authorization identity, quiet |
| `-e [!]ext` | General controls: `manageDSAit`, `assert=<filter>`, `authzid=<id>`, `ppolicy`, `preread`, `postread`, `relax`, `noop`; `!` = critical |
| `-o ldif_wrap=no` | Do not wrap long LDIF lines (makes `grep` reliable) |
| `-o nettimeout=N` | Connection timeout in seconds |
| `-d level` | libldap debug output |
| `-n` | Show what would be done without doing it |
| `-v` | Verbose |

| `ldapsearch` flag | Meaning |
|---|---|
| `-b basedn` | Search base |
| `-s base\|one\|sub\|children` | Scope (default `sub`, verified) |
| `-a never\|always\|search\|find` | Alias dereferencing (default `never`) |
| `-z N` / `-l N` | Size limit / time limit (`none` or `max` also accepted) |
| `-LLL` | LDIF without comments and version line |
| `-A` | Attribute names only |
| `-E [!]pr=N/noprompt` | Simple paged results ([RFC 2696](https://www.rfc-editor.org/rfc/rfc2696)), all pages without prompting |
| `-E [!]sss=[-]attr` | Server-side sorting ([RFC 2891](https://www.rfc-editor.org/rfc/rfc2891)) |
| `-E [!]mv=<filter>` | Matched values ([RFC 3876](https://www.rfc-editor.org/rfc/rfc3876)) |
| `-E [!]sync=ro[/cookie]` | Content synchronisation refreshOnly ([RFC 4533](https://www.rfc-editor.org/rfc/rfc4533)) |
| `-E !dirSync=...`, `-E [!]extendedDn=...`, `-E [!]showDeleted` | Active Directory controls (DirSync, extended DN, show deleted objects) |
| `-M` / `-MM` | Manage DSA IT control ([RFC 3296](https://www.rfc-editor.org/rfc/rfc3296)), non-critical / critical: treat referral objects as normal entries |
| `-S attr` | Sort the results by attribute |
| `-t` / `-tt` | Write binary / all values to files |

| Tool | Does | Key flags | Chapter |
|---|---|---|---|
| `ldapwhoami` | Bind, then "Who am I?" ([RFC 4532](https://www.rfc-editor.org/rfc/rfc4532)); prints `dn:...` | Common options only. Fastest "do these credentials work?" test | [[05 - Debugging LDAP Binds and Searches]] |
| `ldapcompare` | Compare operation: `ldapcompare DN attr:value` (`attr::b64` for base64) | `-z` quiet: use the exit code | [[03 - LDAP Operations and Search Filters]] |
| `ldapmodify` | Applies LDIF change records from stdin or `-f` | `-a` treat records without `changetype` as adds; `-c` continue on errors; `-S file` write skipped records | [[02 - The LDAP Data Model]] |
| `ldapadd` | `ldapmodify -a` | Same | [[02 - The LDAP Data Model]] |
| `ldapdelete` | Deletes DNs | `-r` delete recursively; `-c` continue | [[03 - LDAP Operations and Search Filters]] |
| `ldapmodrdn` | Modify DN: `ldapmodrdn DN newRDN` | `-r` remove old RDN value; `-s newsup` move under a new parent | [[02 - The LDAP Data Model]] |
| `ldappasswd` | Password Modify extended operation ([RFC 3062](https://www.rfc-editor.org/rfc/rfc3062)) | `-S` prompt new, `-A` prompt old, `-s`/`-a` on the command line (avoid); the server hashes | [[04 - Binds, LDAPS and StartTLS]] |
| `ldapexop` | Any extended operation by OID, or `whoami`, `cancel <id>`, `refresh <DN> [ttl]` | | [[03 - LDAP Operations and Search Filters]] |
| `ldapurl` | Builds or parses an RFC 4516 URL | `-h -p -b -a -s -f -S` | [[03 - LDAP Operations and Search Filters]] |
| `slapcat` (server side) | Dumps a database to LDIF without going through the protocol | `-n dbnum` or `-b suffix`, `-l file`; run on the server, used for backups | [[10 - Databases, Migrations and Backups]] |
| `slapacl` (server side) | Asks slapd's access-control engine what an identity may do | `-D dn -b entry`, `-d acl` to trace the rule | [[05 - Debugging LDAP Binds and Searches]] |
| `slappasswd` (server side) | Generates a `userPassword` hash | `-h {SSHA}` scheme, `-T file` read secret from file | [[09 - Sync vs Federation vs Authenticating Against LDAP]] |

### Recipes

```bash
# Does the service account work? (prints dn:... and exits 0, or exits 49)
ldapwhoami -x -ZZ -H ldap://ldap.example.com -D 'cn=svc-app,ou=services,dc=example,dc=com' -y svc.pw

# Root DSE: naming contexts, controls, extended operations, SASL mechanisms
ldapsearch -x -H ldap://ldap.example.com -s base -b '' -LLL \
  namingContexts supportedControl supportedExtension supportedSASLMechanisms supportedLDAPVersion

# Find one user, DNs only, exactly like a login integration
ldapsearch -x -ZZ -H ldap://ldap.example.com -D 'cn=svc-app,ou=services,dc=example,dc=com' -W \
  -LLL -o ldif_wrap=no -b 'ou=people,dc=example,dc=com' -s sub -z 2 '(uid=asha)' 1.1

# List every user, 500 per page, no prompts
ldapsearch -x -ZZ -H ldap://ldap.example.com -D 'cn=svc-app,ou=services,dc=example,dc=com' -W \
  -LLL -E pr=500/noprompt -b 'ou=people,dc=example,dc=com' '(objectClass=inetOrgPerson)' uid mail

# Operational attributes of one entry (memberOf, entryUUID, timestamps)
ldapsearch -x -H ldap://ldap.example.com -D ... -W -LLL -s base -b 'uid=asha,ou=people,dc=example,dc=com' '(objectClass=*)' +

# Administration over the local socket as the OS root user, no password
ldapmodify -Q -Y EXTERNAL -H ldapi:/// -f change.ldif
```

```ldif
# change.ldif: one modify is atomic (RFC 4511 §4.6); "-" separates the changes
dn: uid=asha,ou=people,dc=example,dc=com
changetype: modify
replace: title
title: Staff Engineer
-
add: mail
mail: asha.rao@example.com
-
delete: telephoneNumber
telephoneNumber: +91 80 5555 0101
```

LDIF ([RFC 2849](https://www.rfc-editor.org/rfc/rfc2849)) writes a value as `attr: value`, a base64 value as `attr:: dmFsdWU=` (needed for binary, non-ASCII or leading-space values), and a value read from a URL as `attr:< file:///path`. Change types are `add`, `delete`, `modify` (with `add:`, `delete:`, `replace:`) and `modrdn`/`moddn`.

### Exit codes

| `ldapsearch` / `ldapwhoami` / `ldapcompare` exit | Meaning (verified) |
|---|---|
| 0 | Success |
| 4 | `sizeLimitExceeded`: the entries printed are real but incomplete |
| 5 / 6 | `ldapcompare` answer FALSE / TRUE |
| 32 | `noSuchObject`; the output adds `Matched DN:` with the deepest existing ancestor you may see |
| 49 | `invalidCredentials` |
| 53 | `unwillingToPerform`, e.g. `unauthenticated bind (DN with no password) disallowed` |
| 1 | `ldapwhoami -ZZ` when StartTLS fails (the server's error is printed, here `Protocol error (2)`) |
| 249 | Client-side `Bad search filter (-7)`: 256 minus 7 |

The tools exit with the LDAP result code itself, so scripts can branch on it. The full list of result codes is in [[07 - Identity Errors and Status Codes]].

## Control and extended-operation OIDs

These appear in a root DSE's `supportedControl` and `supportedExtension` ([RFC 4512 §5.1](https://www.rfc-editor.org/rfc/rfc4512#section-5.1)). A server that does not recognise a **non-critical** control ignores it: against the demo slapd (no sorting overlay), `-E sss=-uid` returned the entries unsorted with result 0 (verified). Mark a control critical (`!`) when you depend on it.

| OID | Name | Kind | Spec | Chapter |
|---|---|---|---|---|
| `1.3.6.1.4.1.1466.20037` | StartTLS | Extended operation | [RFC 4511 §4.14.1](https://www.rfc-editor.org/rfc/rfc4511#section-4.14.1) | [[04 - Binds, LDAPS and StartTLS]] |
| `1.3.6.1.4.1.4203.1.11.3` | Who am I? | Extended operation | [RFC 4532](https://www.rfc-editor.org/rfc/rfc4532) | [[03 - LDAP Operations and Search Filters]] |
| `1.3.6.1.4.1.4203.1.11.1` | Password Modify | Extended operation | [RFC 3062](https://www.rfc-editor.org/rfc/rfc3062) | [[04 - Binds, LDAPS and StartTLS]] |
| `1.2.840.113556.1.4.319` | Simple paged results | Control | [RFC 2696](https://www.rfc-editor.org/rfc/rfc2696) | [[03 - LDAP Operations and Search Filters]] |
| `1.2.840.113556.1.4.473` / `.474` | Server-side sort request / response | Control | [RFC 2891](https://www.rfc-editor.org/rfc/rfc2891) | [[03 - LDAP Operations and Search Filters]] |
| `2.16.840.1.113730.3.4.2` | Manage DSA IT | Control | [RFC 3296](https://www.rfc-editor.org/rfc/rfc3296) | [[03 - LDAP Operations and Search Filters]] |
| `1.3.6.1.1.12` | Assertion | Control | [RFC 4528](https://www.rfc-editor.org/rfc/rfc4528) | [[03 - LDAP Operations and Search Filters]] |
| `1.3.6.1.1.13.1` / `.2` | Pre-read / post-read entry | Control | [RFC 4527](https://www.rfc-editor.org/rfc/rfc4527) | [[03 - LDAP Operations and Search Filters]] |
| `1.2.826.0.1.3344810.2.3` | Matched values | Control | [RFC 3876](https://www.rfc-editor.org/rfc/rfc3876) | [[03 - LDAP Operations and Search Filters]] |
| `1.3.6.1.4.1.4203.1.9.1.1` | Content synchronisation (syncrepl) | Control | [RFC 4533](https://www.rfc-editor.org/rfc/rfc4533) | [[09 - Sync vs Federation vs Authenticating Against LDAP]] |

## Active Directory differences

| Item | Value | Source | Chapter |
|---|---|---|---|
| Ports | 389 LDAP, 636 LDAPS, 3268 global catalog, 3269 global catalog over TLS | [Global Catalog](https://learn.microsoft.com/en-us/windows/win32/ad/global-catalog) | [[06 - Active Directory for IAM Engineers]] |
| Stable key | `objectGUID` (16 bytes, never changes); string form byte-swaps the first three fields | [objectGUID](https://learn.microsoft.com/en-us/windows/win32/adschema/a-objectguid) | [[06 - Active Directory for IAM Engineers]] |
| Login names | `sAMAccountName` (at most 20 characters), `userPrincipalName`; `mail` is not a login name | [User Naming Attributes](https://learn.microsoft.com/en-us/windows/win32/ad/naming-properties) | [[06 - Active Directory for IAM Engineers]] |
| Bitwise AND / OR rules | `1.2.840.113556.1.4.803` / `.804`; value must be decimal, no spaces | [Search Filter Syntax](https://learn.microsoft.com/en-us/windows/win32/adsi/search-filter-syntax) | [[06 - Active Directory for IAM Engineers]] |
| Transitive (in-chain) rule | `1.2.840.113556.1.4.1941`, DN-valued attributes only | [Search Filter Syntax](https://learn.microsoft.com/en-us/windows/win32/adsi/search-filter-syntax) | [[05 - Groups and Membership]] |
| `userAccountControl` bits | `0x2` disabled, `0x10` lockout (unreliable; use `msDS-User-Account-Control-Computed`), `0x20` password not required, `0x200` normal account, `0x10000` password never expires; 514 = disabled normal account | [UserAccountControl flags](https://learn.microsoft.com/en-us/troubleshoot/windows-server/active-directory/useraccountcontrol-manipulate-account-properties) | [[06 - Active Directory for IAM Engineers]] |
| `accountExpires` | 100 ns intervals since 1601-01-01 UTC; 0 or `9223372036854775807` = never | [accountExpires](https://learn.microsoft.com/en-us/windows/win32/adschema/a-accountexpires) | [[06 - Active Directory for IAM Engineers]] |
| `pwdLastSet` = 0 | Must change password at next logon (unless password never expires) | [pwdLastSet](https://learn.microsoft.com/en-us/windows/win32/adschema/a-pwdlastset) | [[06 - Active Directory for IAM Engineers]] |
| `lastLogonTimestamp` | Replicated, updated only every ~9 to 14 days | [lastLogonTimestamp](https://learn.microsoft.com/en-us/windows/win32/adschema/a-lastlogontimestamp) | [[06 - Active Directory for IAM Engineers]] |
| Primary group | `primaryGroupID` (513 Domain Users) not in `member`/`memberOf`; `tokenGroups` (base scope only) includes it | [Token-Groups](https://learn.microsoft.com/en-us/windows/win32/adschema/a-tokengroups) | [[05 - Groups and Membership]] |
| Page size | `MaxPageSize` 1,000 in Microsoft's policy example: page or lose entries | [LDAP policies](https://learn.microsoft.com/en-us/troubleshoot/windows-server/active-directory/view-set-ldap-policy-using-ntdsutil) | [[06 - Active Directory for IAM Engineers]] |
| Values per attribute | `MaxValRange` default 1,500: request `member;range=0-1499`, then `member;range=1500-*` | [Attribute Range Retrieval](https://learn.microsoft.com/en-us/windows/win32/adsi/attribute-range-retrieval) | [[06 - Active Directory for IAM Engineers]] |
| Referrals | Subtree search from the domain root returns references to other partitions; chasing reuses your credentials | [Referrals](https://learn.microsoft.com/en-us/windows/win32/ad/referrals) | [[06 - Active Directory for IAM Engineers]] |

## Traps

| Trap | Symptom | Fix | Chapter |
|---|---|---|---|
| Empty password accepted as "unauthenticated bind" | A server that allows it returns success and the session is anonymous ([RFC 4513 §5.1.2](https://www.rfc-editor.org/rfc/rfc4513#section-5.1.2)); OpenLDAP 2.6.10 refuses with 53 by default (verified) | Reject empty passwords in the application before binding | [[04 - Binds, LDAPS and StartTLS]] |
| `-Z` instead of `-ZZ` | StartTLS stripped by an attacker, bind password sent in clear | `-ZZ`, `TLS_REQCERT demand`, or LDAPS | [[04 - Binds, LDAPS and StartTLS]] |
| Filter built by string concatenation | Enumeration, blind attribute extraction | `EscapeFilter` for filters, `EscapeDN` for DNs | [[08 - LDAP Injection and Directory Security]] |
| Treating exit/result 4 as "done" | Sync silently stops at 500 or 1,000 users and deletes the rest downstream | Page with RFC 2696; treat 4 as an error | [[03 - LDAP Operations and Search Filters]] |
| Paging cookie reused on another connection | Second page fails | Keep the same connection and identical search parameters | [[03 - LDAP Operations and Search Filters]] |
| Pooled connection rebound as a user | Later searches run as that user, or anonymous after a failed bind | Separate pools, or rebind as the service account | [[05 - Debugging LDAP Binds and Searches]] |
| Referral chasing on | Service credentials sent to whatever server a referral names | Disable chasing; search the global catalog | [[03 - LDAP Operations and Search Filters]] |
| `memberOf` assumed present | User appears to be in no groups | Configure the memberof or dynlist overlay, or search groups by `member` | [[05 - Groups and Membership]] |
| Non-critical control silently ignored | Results not sorted, not filtered | Check `supportedControl`; mark critical with `!` | [[03 - LDAP Operations and Search Filters]] |
| DN used as a stable key | Rename or move breaks the link | `entryUUID` (OpenLDAP) or `objectGUID` (AD) | [[09 - Sync vs Federation vs Authenticating Against LDAP]] |

**Next:** [[06 - Ory CLI, API and Config Cheatsheet]]
