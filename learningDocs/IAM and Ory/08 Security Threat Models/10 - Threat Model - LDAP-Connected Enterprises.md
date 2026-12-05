#iam-ory #threat-models #kratos

# Threat model: LDAP-connected enterprises

> [!abstract] What you will learn
> - What is at stake when a company's directory (OpenLDAP or Active Directory) stays the source of truth for its staff and Ory Kratos is connected to it through a password migration hook and a one-way sync: one password that opens everything, bind-account credentials, stable directory IDs, and the state that decides whether a leaver can still log in.
> - Where the trust boundaries are, including the one that is easiest to forget: between the directory's idea of a person and Kratos's copy of it.
> - Sixteen attack vectors, from password spraying and lockout amplification through Kratos to a reused email address that hands a new hire her predecessor's account, plain-text binds, bind-account theft, and a sync that quietly undoes an incident responder's work.
> - The controls for each vector, on which side of which boundary they run, and the signals that OpenLDAP, the bridge and Kratos actually produce.
> - A captured run against OpenLDAP 2.6.10 and Kratos v26.2.0 showing four failures in a straightforward bridge, and the small change that fixes each one.
> - The residual risks that remain because a directory and Kratos are two systems with two copies of every user.

## The system under review

Example Corp (`example.com`) keeps its workforce in a directory: OpenLDAP in this model, Active Directory (AD) in many companies; the differences are noted where they matter. LDAP (Lightweight Directory Access Protocol, the protocol every directory speaks, [[01 - What a Directory Is]]) is how applications read it and how they check passwords: they bind, which means they authenticate a connection as an entry with its password ([[04 - Binds, LDAPS and StartTLS]]). Kratos at `auth.example.com` is the login service for the company's newer web applications. Ory has no LDAP support of its own ([[01 - What a Directory Is#How it looks in Ory]]), so a small service called the bridge connects the two, exactly as built in [[09 - Sync vs Federation vs Authenticating Against LDAP]]:

- a **sync job** that runs every hour, reads `ou=people` as the bind account `svc-sync`, and creates or updates one Kratos identity per entry, keyed by the entry's `entryUUID` in Kratos's `external_id`. Identities whose entry disappeared are set to `inactive`;
- a **password migration hook**: every synced identity starts with `use_password_migration_hook`, so at a person's first Kratos login, Kratos sends the identifier and password to the hook, which binds to the directory as that person. On success Kratos stores its own hash and never asks the directory again.

Older applications (the VPN, Jenkins, the wiki) still check passwords against the directory themselves, with the classic search-then-bind as the bind account `svc-app`. Asha is an employee. Ravi administers both the directory and Kratos. The helpdesk resets passwords in the directory. Mallory appears in several positions, listed in part 2.

**In scope:** the bridge (hook and sync), the LDAP connections of the bridge and of legacy applications, the bind accounts, the lifecycle of a person from the directory into Kratos, and directory administration as far as it changes Kratos. **Out of scope, with the model that covers it:** Kratos's own password login after migration ([[01 - Threat Model - Password Authentication]]); sessions ([[02 - Threat Model - Session Cookies]]); Kerberos desktop single sign-on ([[07 - Kerberos, SPNEGO and NTLM]]), except that service accounts with SPNs (service principal names) appear in T7; federating through an identity provider that stays next to the directory ([[09 - Threat Model - OIDC Federation]], [[08 - Threat Model - Enterprise SAML Federation]]); Ravi's own privileges and the Kratos admin API in general ([[12 - Threat Model - Privileged and Admin Users]]); bind accounts as a class of non-human credential ([[13 - Threat Model - API Keys and Service Accounts]]).

**Assumptions.** Kratos v26.2.0 with its defaults plus the migration hook; OpenLDAP 2.6.10 with the access rules from [[01 - What a Directory Is]] (`to * by users read`) and the password policy overlay (ppolicy) locking an account after three failures, as in [[08 - LDAP Injection and Directory Security]]. The bridge talks plain LDAP on port 389 in the first deployment, because that is what the quickstart of most libraries does. Production would put Kratos behind HTTPS; the demo uses plain HTTP on 127.0.0.1.

The data flow diagram. Zones are trust boundaries; flows F1 to F10 are numbered roughly in the order of a person's life.

```mermaid
flowchart LR
    subgraph BZ["Zone: users' devices (untrusted)"]
        BR(["Browser"])
        VC(["VPN client, wiki login form"])
    end
    subgraph KZ["Zone: Kratos (auth.example.com)"]
        KP["Public API"]
        KA["Admin API"]
        KDB[("Identities, hashes, sessions")]
    end
    subgraph GZ["Zone: bridge"]
        HK["Migration hook"]
        SJ["Sync job, hourly"]
    end
    subgraph LZ["Zone: legacy apps"]
        LA["VPN, Jenkins, wiki (svc-app)"]
    end
    subgraph DZ["Zone: directory (ldap.example.com)"]
        DIR[("OpenLDAP or AD: entries, userPassword, groups, ppolicy")]
    end
    subgraph OZ["Zone: operators"]
        RV(["Ravi, helpdesk, HR feed"])
    end
    BR -->|"F1 identifier and password"| KP
    KP -->|"F2 identifier, password, external_id, hook key"| HK
    HK -->|"F3 bind svc-app, search, bind as the user"| DIR
    SJ -->|"F4 bind svc-sync, paged search"| DIR
    SJ -->|"F5 create, update, deactivate identities"| KA
    KP -.->|"F6 session token or cookie"| BR
    VC -->|"F7 password"| LA
    LA -->|"F8 bind svc-app, search, bind as the user"| DIR
    RV -->|"F9 add, rename, lock, reset, delete entries"| DIR
    RV -->|"F10 incident actions: deactivate, delete sessions"| KA
    KA --- KDB
```

Every password in this picture crosses at least two boundaries in clear text inside the TLS (Transport Layer Security) that protects it, if any: browser to Kratos, Kratos to the hook, the hook to the directory. The hook and every legacy application see the user's real directory password. That is the property most of the vectors below build on.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | Each person's directory password | One password opens the VPN, mail, Wi-Fi, every LDAP-bound app and, through the hook, Kratos |
| A2 | Password hashes: `userPassword` in the directory, and Kratos's own hash after migration | Offline cracking yields A1; two independent copies exist after migration |
| A3 | Bind credentials: `svc-app`, `svc-sync`, the hook's API key, and Kerberos keys of service accounts | `svc-app` can read every non-password attribute of everyone under the default rules; the hook key turns the hook into a password oracle |
| A4 | Directory entries: `entryUUID` or `objectGUID`, `mail`, `uid`, lock state, group memberships | The sync turns these into Kratos identities; whoever changes them changes who can log in |
| A5 | Kratos identities: `external_id`, traits, `state`, password credential, sessions | Account takeover target; `state` is the switch that ends a leaver's sessions |
| A6 | The ability to log in at all, everywhere | A directory lockout or outage locks a person out of every connected system at once |
| A7 | Audit records: slapd's log, the hook's log, Kratos's log | The only way to answer "who logged in as Kabir, and with whose password?" |

## 2. Actors

| ID | Actor | Position and capability |
|---|---|---|
| P1 | Asha, an employee | Logs in to Kratos and to legacy apps with her directory password |
| P2 | Ravi, directory and Kratos administrator | Writes the directory as `cn=admin`; calls the Kratos admin API during incidents |
| P3 | The helpdesk | Resets passwords and unlocks accounts in the directory; may rename people |
| M1 | Mallory on the internet | Knows or guesses login names (they are email addresses); can send unlimited requests to Kratos's public API and to any internet-facing legacy login |
| M2 | Mallory on the internal network | Sees traffic to port 389; with an ARP (Address Resolution Protocol) or DNS trick, can sit in the middle of an LDAP connection |
| M3 | A new hire who is given a reused email address | Not necessarily malicious; logs in with her own password and the address she was given |
| M4 | A compromised legacy app or bridge host | Holds `svc-app` or `svc-sync` credentials and sees every password typed into it |
| M5 | A malicious or socially engineered helpdesk operator | Can reset passwords, unlock accounts and change `mail` in the directory |
| M6 | A leaver or a contractor whose access should end | Still has a Kratos session or a working password somewhere |

## 3. Trust boundaries

| ID | Boundary | Flows that cross it | What the receiving side must not assume |
|---|---|---|---|
| B1 | Users' browsers to Kratos's public API | F1, F6 | That a login request comes from the person named, or at a human rate |
| B2 | Kratos to the migration hook | F2 | That the identifier the user typed names the same directory entry as the identity Kratos found; that only Kratos calls the hook |
| B3 | Bridge and legacy apps to the directory (the LDAP wire and the bind accounts) | F3, F4, F8 | That the network is private, that a successful bind proves a password, that a bind account is used only by its owner |
| B4 | The sync job and operators to Kratos's admin API | F5, F10 | That the last writer was right: the sync and an incident responder write the same `state` field |
| B5 | Operators and the HR feed to the directory's write side | F9 | That every change to `mail`, `userPassword` or a group was authorised and recorded |
| B6 | Users' devices to legacy apps that collect passwords | F7 | That an app which receives a directory password keeps it to itself |
| B7 | Directory state to Kratos state | F3, F4, F5 logically | That a disabled, locked, renamed or deleted entry is reflected in Kratos, or the reverse |

B7 has no box on the diagram. It is the gap between two databases that each hold a copy of a person. Every vector that ends in "the directory says one thing and Kratos believes another" crosses it.

## 4. Attack vectors

| ID | Boundary, STRIDE (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege) | Attack vector | Assets |
|---|---|---|---|
| T1 | B1, B6, B3; S | **Password spraying through every front door.** Mallory (M1) tries one common password against many addresses at Kratos's public API and at internet-facing legacy logins. Open-source Kratos has no rate limiting, and for every identity that has not migrated yet each guess becomes a bind against the directory. ppolicy counts failures per account, so one guess per account never trips it | A1, A5 |
| T2 | B1, B2, B3; D | **Lockout amplification.** Mallory sends three wrong passwords for `ravi@example.com` to Kratos. Each goes through the hook to a failed bind, ppolicy locks Ravi's directory entry, and his correct password now fails at the directory and at Kratos, and at the VPN, mail and every other LDAP login (verified) | A6 |
| T3 | B2, B7; S, E | **A reused address logs into the old owner's identity.** Kabir is renamed to `kabir.shah@example.com` and his old address goes to a new hire, Kavya. Before the next sync, Kavya logs in to Kratos as `kabir@example.com` with her own password. Kratos finds Kabir's identity by the identifier, calls the hook, the hook looks up `mail=kabir@example.com`, finds Kavya's entry and binds as her: `password_match`. Kratos gives Kavya a session as Kabir and stores her password on his identity, which also locks Kabir out (verified) | A4, A5 |
| T4 | B3; I, then S | **Plain-text or strippable LDAP.** The bridge and legacy apps bind on port 389 without TLS, so every user password from F3 and F8 and both bind passwords cross the network in clear (every bind in the run had `ssf=0`). A client that only "tries" StartTLS falls back to plain text when Mallory (M2) strips it, and one that skips certificate checks talks to her instead ([[04 - Binds, LDAPS and StartTLS]]) | A1, A3 |
| T5 | B2, B3, B6; S | **Empty password, anonymous success.** A legacy app or a hand-written hook binds with the user's DN (distinguished name, the entry's full path in the directory) and an empty password. On a server that allows unauthenticated binds, the bind succeeds as anonymous and the app logs the user in ([[04 - Binds, LDAPS and StartTLS]], verified there) | A5 |
| T6 | B6, B3; I, E | **LDAP injection in legacy apps.** A login or lookup builds its filter by string concatenation; `*` or `)(title=IT*` turns found/not-found into an oracle that extracts attributes ([[08 - LDAP Injection and Directory Security]]). Kratos only calls the hook for an identifier that exactly matches an existing identity, so the hook path is much harder to reach | A4 |
| T7 | B3; I, then E | **Bind-account compromise.** `svc-app`'s password sits in every legacy app's configuration; `svc-sync`'s in the bridge. Under `to * by users read`, either can read every attribute except passwords for everyone; a sync that imports hashes needs `cn=admin`-level reads ([[09 - Sync vs Federation vs Authenticating Against LDAP]]). In AD, a service account with an SPN and an RC4 key can be Kerberoasted: any domain user requests a service ticket and cracks it offline ([[07 - Kerberos, SPNEGO and NTLM]]) | A3, A4 |
| T8 | B7; E | **Leavers and locked accounts keep Kratos access.** Ravi locks Asha's directory entry permanently. Her directory bind fails, but she migrated last week, so Kratos checks its own hash and logs her in; the sync's filter still returns her entry, so Kratos keeps her `active` (verified). A deletion does propagate, but only at the next sync run; until then her sessions live ([[09 - Sync vs Federation vs Authenticating Against LDAP]]). In AD, a disabled account (`userAccountControl` 514) is returned by the same search as everyone else ([[06 - Active Directory for IAM Engineers]]) | A5, A6 |
| T9 | B4, B7; T, E | **The sync undoes an incident response.** During an incident Ravi sets Mallory's Kratos identity to `inactive`. The hourly sync finds her entry, writes `state: active` as it does for every entry it sees, and Mallory logs in again (verified) | A5 |
| T10 | B7, B4; E | **The sync copies the wrong people.** A filter of `(objectClass=inetOrgPerson)` under `ou=people` copies contractors, service accounts filed in the wrong OU, and disabled AD accounts into Kratos as active identities ([[09 - Sync vs Federation vs Authenticating Against LDAP]], [[06 - Active Directory for IAM Engineers]]) | A4, A5 |
| T11 | B7, B3; E | **Group-derived roles drift.** Roles in Kratos metadata or Keto are derived from directory groups. `memberOf` can be incomplete (entries loaded with `slapadd` never get it), nested groups are missed by direct checks, AD's primary group is in no `member` attribute, and without referential integrity a deleted user's DN stays in groups, so a new hire who receives the same `uid` inherits them ([[05 - Groups and Membership]]) | A4, A5 |
| T12 | B7; S | **Passwords diverge after migration.** Asha's directory password leaks and the helpdesk changes it. Kratos no longer asks the directory, so the leaked password still opens Kratos, and the new one does not ([[09 - Sync vs Federation vs Authenticating Against LDAP]], verified there) | A1, A2 |
| T13 | B5; T, E | **Directory administration abuse.** Mallory talks the helpdesk (M5) into resetting Kabir's password, or changing a `mail` value. For an identity that has not migrated, the reset password is now a Kratos login; a `mail` change sets up T3 on purpose; a group change grants roles at the next sync | A1, A4, A5 |
| T14 | B6; I | **Legacy apps harvest passwords.** Every application that asks for the directory password receives it in clear. One compromised wiki (M4) collects the passwords of everyone who logs in, and each one opens the VPN and Kratos | A1 |
| T15 | B5, B4, B2; R | **Unattributable changes and logins.** OpenLDAP's log (at the `stats` level used here) shows binds and changes but keeps no durable audit trail and no record of who asked the helpdesk for a reset; the Kratos admin API authenticates nobody; Kratos does not log which directory entry the hook bound as. After T3 or T13, nobody can show whose password produced which session | A7 |
| T16 | B2, B3; D | **Directory or hook outage.** If the hook or the directory is down, Kratos answers 502 to the first login of every identity that has not migrated, and legacy apps fail entirely. A cycle in nested groups makes a naive membership walk loop until it times out ([[05 - Groups and Membership]]) | A6 |

## 5. Impact

Ratings follow [[00 - How These Threat Models Work#Conventions]]: a first deployment with Kratos v26.2.0 defaults and the bridge exactly as in [[09 - Sync vs Federation vs Authenticating Against LDAP]].

| ID | If the attack succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Mallory holds working directory passwords for the weakest accounts, which open everything | High: no rate limit in front of Kratos by default | High |
| T2 | Anyone who knows an address can lock that person out of every system for the lockout duration, repeatedly | High: three requests, no authentication | Medium; High if aimed at all administrators during an incident |
| T3 | A new hire is her predecessor in Kratos and sees his data; the predecessor cannot log in | Medium: needs a rename plus reuse before the next sync, both routine in large companies | High |
| T4 | Every password used during the capture window, plus both bind accounts | Medium: needs a position on the internal network | High |
| T5 | Login as anyone, with no password, at the affected app | Low: needs a careless client and a permissive server | High |
| T6 | Attribute extraction and enumeration through the legacy app | Medium | Medium |
| T7 | Bulk read of the directory; with hash-reading rights, offline cracking of every password | Medium | High |
| T8 | A locked or departed person keeps using Kratos-backed apps until someone notices | High: happens by default | Medium to High |
| T9 | An attacker removed during an incident is back within an hour, silently | High: happens on every sync run | High |
| T10 | People who should never have had access log in to Kratos-backed apps | High: the default filter does it | Medium |
| T11 | Wrong authorisation: missing access, or a new hire with a predecessor's groups | Medium | Medium to High |
| T12 | A leaked password keeps working in Kratos after it was "changed" | High after migration | High |
| T13 | Takeover of chosen accounts | Medium: helpdesk social engineering is a common entry point | High |
| T14 | Mass harvest of directory passwords | Medium | Critical |
| T15 | Slow, uncertain incident response | High | Medium |
| T16 | New users cannot log in; legacy apps are down | Medium | Medium |

## 6. Controls

| ID | Vectors | Control | Enforced at | How to test it |
|---|---|---|---|---|
| C1 | T1, T2 | **Throttle in front of Kratos.** A rate limit per source address and per identifier on `/self-service/login`, in the gateway or a reverse proxy, because open-source Kratos has none ([[01 - Threat Model - Password Authentication]]). NIST SP 800-63B-4 asks verifiers to limit consecutive failures to no more than 100 and notes that "Additional techniques MAY be used to reduce the likelihood that an attacker will lock the legitimate claimant out due to rate limiting" ([§3.2.2](https://pages.nist.gov/800-63-4/sp800-63b.html#throttle)) | Gateway (B1) | 50 wrong logins for one identifier in a minute are refused before Kratos |
| C2 | T2 | **Keep lockout from being a weapon.** Raise ppolicy's `pwdMaxFailure` well above the gateway's limit so that the gateway throttles first, prefer growing delays to hard locks, and never put administrators' accounts under a hair-trigger lock. The OWASP Authentication Cheat Sheet: "care must be taken to prevent it from being used to cause a denial of service by locking out other users' accounts" (section "Account Lockout") | Directory (B3), gateway (B1) | Section 1 of the verification: three wrong passwords through Kratos must not lock Ravi |
| C3 | T3, T13 | **Resolve the directory entry by `external_id`, never by the typed identifier.** Configure a Jsonnet body for the hook that sends `ctx.identity.external_id`, and have the hook search `(entryUUID=…)` (AD: `objectGUID`). Never reassign an address to a new person until the old identity has been updated or retired | Hook (B2); HR and helpdesk process (B5) | Section 2: Megha's password for `meera@example.com` is rejected when the hook resolves by UUID |
| C4 | T4 | LDAPS on 636 or mandatory StartTLS (`-ZZ` semantics) with certificate verification against the internal CA (certificate authority) and the expected hostname, in the bridge and in every legacy app; server-side `olcSecurity: simple_bind=128` (AD: LDAP signing and channel binding) so that a plain-text bind fails visibly ([[04 - Binds, LDAPS and StartTLS]]) | Each client and the directory (B3) | Section 6 shows `ssf=256` for every bind, and a plain bind fails with 13 |
| C5 | T5 | Reject empty passwords in every client before binding (RFC 4513 §5.1.2: "Clients SHOULD disallow an empty password input to a Name/Password Authentication user interface"), keep the server default that refuses unauthenticated binds, and confirm the bound identity with "Who am I?" | Clients (B2, B6); directory (B3) | An empty password at every login form fails; the hook logs "empty password rejected before binding" |
| C6 | T6 | `ldap.EscapeFilter` and `ldap.EscapeDN` (or the equivalent) for every value; least-privilege ACLs for `svc-app` limited to the attributes the lookup needs ([[08 - LDAP Injection and Directory Security]]) | Legacy apps (B6); directory ACLs (B3) | The injection probes of that chapter return nothing |
| C7 | T7, T14 | **Fewer, weaker secrets in fewer places.** One bind account per application, each restricted by ACL to what it reads; `svc-sync` never reads `userPassword` (use the hook, not hash import); bind passwords in a secret store and rotated; service accounts with SPNs use AES only and long random passwords, or gMSAs (group managed service accounts) in AD. Move legacy apps to federation (OIDC through Hydra or Kratos) so they never see passwords | Directory ACLs (B3); application owners (B6) | `svc-app` reading Ravi's `telephoneNumber` returns nothing; a service ticket request shows AES only |
| C8 | T8, T10 | **The sync filter is an access decision.** Exclude administratively locked entries (`(!(pwdAccountLockedTime=000001010000Z))`), disabled AD accounts (`(!(userAccountControl:1.2.840.113556.1.4.803:=2))`), contractors unless intended, and service-account OUs. Match only the permanent lock value: ppolicy documents "If pwdAccountLockedTime is set to 000001010000Z, the user's account has been permanently locked and may only be unlocked by an administrator" ([slapo-ppolicy(5)](https://www.openldap.org/software/man.cgi?query=slapo-ppolicy)); a filter on any lock would turn every temporary lockout (T2) into a Kratos deactivation | Sync job (B7) | Section 3: the filtered sync deactivates Asha and her session token gets 401 |
| C9 | T8 | Shorten the gap: run the sync often, react to change events where the directory offers them (OpenLDAP syncrepl, AD DirSync), and give leavers a runbook that deletes Kratos sessions immediately ([[06 - Offboarding Done Completely]]) | Sync job (B7); operations | A deleted test user's session dies within the agreed minutes |
| C10 | T9 | **The sync never reactivates.** It creates, updates traits and deactivates; reactivation is an explicit joiner or return event. Better still, record the reason for every deactivation in `metadata_admin` and let the sync touch only identities it deactivated itself | Sync job (B4) | Section 4: with `-reactivate=false`, Mallory stays disabled |
| C11 | T11 | Derive roles from the server's view (OpenLDAP `dynlist` nested `memberOf`, AD `tokenGroups` or the in-chain rule), enable referential integrity, key every mapping on `entryUUID`/`objectGUID`, never on DNs or `uid` ([[05 - Groups and Membership]], [[02 - The LDAP Data Model]]) | Sync job (B7); directory overlays (B3) | Deleting a user removes her from all groups; a reused `uid` inherits nothing |
| C12 | T12 | **Choose one owner of passwords.** After migration, point every password-change and reset path at Kratos and remove them from directory tools, or do not migrate at all and keep authenticating against the directory on every login (a hook that never stores a hash is not a Kratos feature; it means a different architecture, [[09 - Sync vs Federation vs Authenticating Against LDAP]]) | Process and UI (B7) | A directory password change is impossible for a migrated user, or propagates |
| C13 | T13 | Helpdesk identity verification before resets and `mail` changes, with a second person for privileged accounts; resets of not-yet-migrated users force a Kratos re-login with MFA (multi-factor authentication) | Helpdesk process (B5) | A phoned-in reset request without verification is refused in a drill |
| C14 | T15 | Enable OpenLDAP's `accesslog` overlay (AD: directory service change auditing), log in the hook the DN it bound as next to the Kratos identity ID, put an authenticating proxy in front of the Kratos admin API that records the operator | Directory (B5); hook (B2); proxy (B4) | One login produces one correlated record: identity, DN, source |
| C15 | T16 | Two or more directory servers behind the hook with short timeouts; migrate users early so that the hook path shrinks; bounded, cycle-safe group expansion | Hook (B2); directory (B3) | Stopping one directory server leaves first logins working |
| C16 | T1, T3, T14 | Keep the hook reachable only from Kratos (a network policy), with a long random key; it answers "is this the password?" for anyone who can call it (section 5) | Network (B2) | From any other pod, `POST /migrate` cannot connect |

> [!danger] Production-critical
> A password migration hook that finds the directory entry by the identifier the user typed can log one person into another person's Kratos identity whenever an address is reused, and the stolen identity then keeps the newcomer's password (section 2). Resolve by `external_id`, and treat every sync run as an access-control decision: what it copies, what it locks and what it reactivates.

## 7. Detection signals

| ID | Vectors | Signal | Where it comes from |
|---|---|---|---|
| D1 | T1 | Many identifiers, one password-failure each, from few sources; slapd `RESULT tag=97 err=49` spread across many DNs within minutes | Gateway logs; slapd log (section 6 counts err=49) |
| D2 | T2 | `pwdAccountLockedTime` set on an account shortly after Kratos login failures for it; locks on several administrators at once | Periodic search for `(pwdAccountLockedTime=*)` (section 3 runs one); hook log |
| D3 | T3, T13 | The hook bound as a DN whose `entryUUID` differs from the identity's `external_id`; a `mail` value reassigned within 90 days of its previous owner's rename | Hook log (the bound DN is logged, section 2); accesslog |
| D4 | T4 | Any simple bind with `ssf=0` | slapd log (section 6); AD event 2887 ([[04 - Binds, LDAPS and StartTLS]]) |
| D5 | T5 | Successful binds whose "Who am I?" is anonymous after a name was given; `BIND anonymous` from application hosts | slapd log |
| D6 | T6 | Filters containing `*` or unbalanced parentheses in values from a login form | Legacy app logs; slapd `SRCH ... filter=` lines |
| D7 | T7 | Binds by `svc-app` or `svc-sync` from hosts other than their owners; searches returning thousands of entries; TGS (Kerberos ticket-granting service) requests with RC4 for service accounts | slapd log with source IP; KDC (Kerberos key distribution centre) logs |
| D8 | T8, T10 | Active Kratos identities whose entry is locked, disabled, outside the intended population or gone; Kratos sessions newer than the entry's lock time | A daily reconciliation job comparing both sides |
| D9 | T9 | A sync update that changes `state` from `inactive` to `active` | The sync's own output (section 4 prints it) |
| D10 | T11 | Users with roles but no matching direct or nested group, or the reverse | Reconciliation of Keto or metadata roles against the server's computed groups |
| D11 | T12 | A directory password change for a migrated user | accesslog; the directory's `pwdChangedTime` against the Kratos migration date |
| D12 | T14 | Logins to a legacy app from users who never used it, or a sudden burst of logins after a deployment | Legacy app logs |
| D13 | T15 | Kratos sessions with no correlated hook or directory record; admin API calls with no operator | Correlation of C14's records |
| D14 | T16 | Hook 5xx answers; Kratos 502 "A third-party upstream service could not be reached" on login | Kratos and hook logs |
| D15 | T1, T3, T14 | Calls to the hook that do not come from Kratos's address | Hook access log, network flow logs |

## 8. Residual risks

| ID | Risk | Why it remains | Who accepts it |
|---|---|---|---|
| R1 | Two copies of every person (T8, T9, T12) | Sync is eventually consistent; between runs, the directory and Kratos disagree. Events narrow the window but never close it | The identity platform owner, by choosing the sync interval |
| R2 | Lockout remains a denial-of-service tool (T2) | Any per-account lock can be triggered by someone who knows the address; throttling only makes it slower | The directory owner, by choosing thresholds |
| R3 | The hook and legacy apps see real passwords (T14) | That is how bind-based authentication works; only federation removes it | Each application owner, until migration to OIDC |
| R4 | The directory is trusted completely (T13) | Whoever can write `userPassword` or `mail` can log in as non-migrated users; helpdesk social engineering is a people problem | The IT director, with helpdesk procedures |
| R5 | Kerberos and NTLM paths stay open in AD (T7) | Desktop single sign-on depends on them; RC4 and NTLM can be restricted but rarely removed in one step | The AD owner, with a dated plan |
| R6 | No end-to-end audit trail by default (T15) | Neither OpenLDAP's default log nor Kratos records the actor; C14 must be built | The platform owner |

## Verifying the model: a bridge between OpenLDAP and Kratos

The script runs the shared OpenLDAP 2.6.10 image from [[01 - What a Directory Is]] with the password policy overlay, the bridge from [[09 - Sync vs Federation vs Authenticating Against LDAP]] on this demo's ports, and Kratos v26.2.0 built from the tag. The bridge gained two switches so that the run can show each failure and its fix: `hook -by mail|uuid` and `sync … -filter … -reactivate=false`. Files are in `demos/08-threat-models/10-ldap-enterprise/`: `run.sh`, `main.go` (the bridge), `kratos.yml`, `hook-body.jsonnet` and `identity.schema.json`.

```bash
cd "demos/08-threat-models/10-ldap-enterprise"
./run.sh   # Docker or Podman (export DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock); ORY_BIN=/dir/with/kratos
```

The Jsonnet body is what makes C3 possible. Kratos's default hook body carries only the identifier and the password, because the `Identity` field of `PasswordMigrationRequest` is tagged `json:"-"` (`selfservice/hook/password_migration_hook.go` at v26.2.0). With a `body` template, Kratos evaluates Jsonnet with `ctx` holding the identity it found:

```jsonnet
function(ctx) {
  identifier: ctx.identifier,
  password: ctx.password,
  external_id: if std.objectHas(ctx.identity, 'external_id') then ctx.identity.external_id else '',
}
```

The identifier Kratos sends is the string the user typed, `cmp.Or(p.Identifier, p.LegacyIdentifier)` in `Login` in `selfservice/strategy/password/login.go`, not anything derived from the identity. The hook in `-by mail` mode searches `(&(objectClass=inetOrgPerson)(mail=<identifier>))`, escaped, and in `-by uuid` mode `(&(objectClass=inetOrgPerson)(entryUUID=<external_id>))`.

Output (OpenLDAP 2.6.10, Kratos v26.2.0 built from the tag, Go 1.27.4, containers under Podman 5.4.2, captured 2026-11-29):

```text
OpenLDAP 2.6.10, Kratos master (built from the v26.2.0 tag), go1.27.4
== 0. Setup: ppolicy locks after 3 failures for 300 s; the hook resolves users by mail; sync as svc-sync
  created  asha   email=asha@example.com -> 201
  created  ravi   email=ravi@example.com -> 201
  created  kabir  email=kabir@example.com -> 201
  created  meera  email=meera@example.com -> 201
  created  priya  email=priya@example.com -> 201
  created  mallory email=mallory@example.com -> 201
  identities: asha kabir mallory meera priya ravi, all with use_password_migration_hook
== 1. Mallory sends three wrong passwords for ravi@example.com to Kratos's public login API
  Kratos login ravi@example.com         guess-1        FAILED: The provided credentials are invalid, check for spelling mistakes in your password or user
  Kratos login ravi@example.com         guess-2        FAILED: The provided credentials are invalid, check for spelling mistakes in your password or user
  Kratos login ravi@example.com         guess-3        FAILED: The provided credentials are invalid, check for spelling mistakes in your password or user
  hook calls that ended in a failed LDAP bind: 3
  LDAP bind as ravi   with the right password: ldap_bind: Invalid credentials (49)
  Kratos login ravi@example.com         ravi-secret    FAILED: The provided credentials are invalid, check for spelling mistakes in your password or user
== 2. Kabir is renamed to kabir.shah@example.com; his old address goes to a new hire, Kavya. The sync has not run yet
  entryUUID of kabir: 32ff3bd6, of kavya: 341ea1d2
  Kratos login kabir@example.com        kavya-secret   OK, session for kabir (external_id 32ff3bd6)
  hook(by mail): identifier="kabir@example.com" -> LDAP bind as uid=kavya,ou=people,dc=example,dc=com succeeded -> 200 password_match
  -- the next sync run:
  updated  kabir  email=kabir.shah@example.com state active -> active (200)
  created  kavya  email=kabir@example.com -> 201
  Kratos login kabir.shah@example.com   kabir-secret   FAILED: The provided credentials are invalid, check for spelling mistakes in your password or user
  Kratos login kabir.shah@example.com   kavya-secret   OK, session for kabir (external_id 32ff3bd6)
  -- the same rename and reuse for Meera, with the hook resolving by external_id (entryUUID) instead
  Kratos login meera@example.com        megha-secret   FAILED: The provided credentials are invalid, check for spelling mistakes in your password or user
  hook(by uuid): identifier="meera@example.com" -> 403 (LDAP Result Code 49 "Invalid Credentials": )
  Kratos login meera@example.com        meera-secret   OK, session for meera (external_id 32ff3cee)
== 3. Asha has logged in once (migrated). Ravi then locks her account in the directory (ppolicy administrative lock)
  Kratos login asha@example.com         asha-secret    OK, session for asha (external_id 32ff3942)
  LDAP bind as asha   with the right password: ldap_bind: Invalid credentials (49)
  Kratos login asha@example.com         asha-secret    OK, session for asha (external_id 32ff3942)
  -- sync with the default filter (objectClass=inetOrgPerson):
  updated  meera  email=meera.iyer@example.com state active -> active (200)
  created  megha  email=meera@example.com -> 201
  whoami with Asha's earlier session token: 200
  -- sync with a filter that excludes administratively locked entries:
  deactivated asha@example.com (not returned by the filter) -> 200
  whoami with Asha's earlier session token: 401
  -- a filter that excludes every lock would also deactivate Ravi, locked by Mallory in section 1:
  dn: uid=asha,ou=people,dc=example,dc=com
  pwdAccountLockedTime: 000001010000Z
  dn: uid=ravi,ou=people,dc=example,dc=com
  pwdAccountLockedTime: <time>Z
== 4. Incident: Ravi deactivates Mallory's Kratos identity through the admin API. Then the hourly sync runs
  Kratos login mallory@example.com      mallory-secret OK, session for mallory (external_id 32ff3eba)
  admin PATCH: state=inactive
  Kratos login mallory@example.com      mallory-secret FAILED: This account was disabled.
  updated  mallory email=mallory@example.com state inactive -> active (200)
  Kratos login mallory@example.com      mallory-secret OK, session for mallory (external_id 32ff3eba)
  -- again, with a sync that never reactivates (-reactivate=false):
  Kratos login mallory@example.com      mallory-secret FAILED: This account was disabled.
== 5. The hook called directly (anyone who can reach it and holds its key can test passwords)
  POST /migrate, nokey, right password -> 401
  POST /migrate, key, right password -> 200
  POST /migrate, key, wrong password -> 403
== 6. What slapd logged: successful simple binds by DN and security strength factor, and failed binds
  10 cn=admin,dc=example,dc=com ssf=0
  11 cn=svc-app,ou=services,dc=example,dc=com ssf=0
  6 cn=svc-sync,ou=services,dc=example,dc=com ssf=0
  1 uid=asha,ou=people,dc=example,dc=com ssf=0
  1 uid=kavya,ou=people,dc=example,dc=com ssf=0
  1 uid=mallory,ou=people,dc=example,dc=com ssf=0
  1 uid=meera,ou=people,dc=example,dc=com ssf=0
  1 uid=priya,ou=people,dc=example,dc=com ssf=0
  failed binds (err=49): 8
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Section 0** is the bridge's normal start: six identities keyed by `entryUUID`, none with a password hash yet.
- **Section 1 (T2).** Three unauthenticated requests to Kratos's public API, three hook calls, three failed binds, and ppolicy locked Ravi's entry. His correct password then failed at the directory itself, and at Kratos, because Kratos asks the directory for every identity that has not migrated. Kratos added nothing to slow Mallory down. In a real company the same lock also blocks Ravi's VPN and mail. ppolicy answers a locked account with plain `Invalid credentials (49)`, so neither Kratos nor Ravi is told why ([[08 - LDAP Injection and Directory Security]]).
- **Section 2 (T3), the central finding.** Kavya typed `kabir@example.com` and her own password. Kratos found Kabir's identity (`external_id 32ff3bd6`, Kabir's `entryUUID`), the hook looked up the *address*, found Kavya's entry and bound as `uid=kavya`, and Kratos created a session for Kabir. Kratos then stored Kavya's password as Kabir's. After the next sync, Kabir's identity carried his new address, his own password failed, and Kavya's still opened his account. The same rename and reuse with the hook in `-by uuid` mode failed safely: the hook bound as Meera's entry, found by her `entryUUID`, with Megha's password, and got 49. Meera's own password kept working.
- **Section 3 (T8, C8).** A permanently locked directory account no longer binds, but Kratos accepted Asha's password, because after migration the directory is no longer asked. The default sync filter still returned her entry, and her old session stayed valid (200). With the lock excluded by the filter, the sync deactivated her and the same session token got 401 at once, because Kratos treats a session as active only while its identity is active. The last block shows why the filter must match only `000001010000Z`: Ravi, temporarily locked by Mallory in section 1, would otherwise be deactivated in Kratos too, and T2 would reach further.
- **Section 4 (T9, C10).** Ravi's deactivation worked ("This account was disabled."), and one sync run later Mallory was back, with no error or alert. The only trace is the sync's own line `state inactive -> active`, which is what D9 watches. The sync that never reactivates left her disabled.
- **Section 5 (C16).** The hook is a password oracle for anyone who can reach it with its key: 200 for the right password, 403 for a wrong one. Each wrong guess also counts towards ppolicy's lockout.
- **Section 6 (T4).** Every successful bind had `ssf=0`: no TLS, so every password in the run crossed the wire in clear, including both bind accounts' passwords. Failed binds produce no `mech=SIMPLE` line, which is why Ravi's entry is absent from the list; the eight `err=49` results are Ravi's five (three through Kratos, the direct bind, the locked Kratos attempt), Asha's locked bind, Megha's attempt on Meera's entry and the wrong password in section 5. The `cn=admin` binds are the script's own changes.

Two runs gave the same verdicts. Random values: `entryUUID`s (and so the `external_id` prefixes) and lock timestamps.

## How it looks in Ory

| Setting or behaviour | Kratos v26.2.0 | Recommendation | Vector |
|---|---|---|---|
| LDAP login method | None; no Go file in Kratos or Hydra mentions LDAP ([[01 - What a Directory Is]]) | Hook, sync or federation as in [[09 - Sync vs Federation vs Authenticating Against LDAP]] | All |
| `selfservice.methods.password.config.migrate_hook` | Off unless configured; `url`, `method`, `auth` (`api_key`, basic) and an optional Jsonnet `body` | Turn on only for migration; Jsonnet body with `ctx.identity.external_id` | T3 |
| Hook request body without a template | `identifier` (as typed) and `password` only (`PasswordMigrationRequest`) | Add `external_id` with a template | T3 |
| Hook answer | `200` with `{"status":"password_match"}` is success; `403` is wrong password; anything else becomes a 502 for the user (`Execute` in `password_migration_hook.go`) | Answer 403 on every authentication failure, 5xx only for outages | T16 |
| After a successful hook call | Kratos stores its own hash and never calls the hook for that identity again (`migratePasswordHash` in `login.go`) | Decide who owns passwords from that day on | T8, T12 |
| `external_id` | Free-form, unique, searchable through `GET /admin/identities/by/external/{id}` | `entryUUID` or `objectGUID`, never a DN or address | T3, T11 |
| Identity `state: inactive` | Ends existing sessions at once and refuses new logins with "This account was disabled." ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) | The leaver and lock switch for the sync to set, and never to clear on its own | T8, T9 |
| Login rate limiting | None in open source | Gateway rate limit (C1) | T1, T2 |
| Admin API authentication | None (baseline) | Network-only access, an authenticating proxy for operators | T9, T15 |

> [!question] Verify against current documentation
> Ory's documentation describes the password migration hook for Ory Network ("Password migration using a web hook", in the import documentation, read 2026-11-29). The behaviour above was read from the v26.2.0 source and measured in the run. Rerun `run.sh` after an upgrade, especially section 2.

## In the homelab

A read-only search of the homelab repository (2026-11-29) found no LDAP or Active Directory configuration: Grafana and Airflow use their own logins, and there is no directory to connect. This model applies to the homelab only if you add one, for example to learn the patterns in [[09 - Sync vs Federation vs Authenticating Against LDAP]] on real hardware. That would be your decision; if you make it, the decisions this model raises are which sync filter defines "a person", how often it runs, and whether the bridge should ever reactivate an identity.

## Security review checklist

- [ ] The migration hook resolves the directory entry by `external_id` (`entryUUID`/`objectGUID`), not by the identifier; rerun section 2.
- [ ] No email address is reassigned until the previous owner's identity is updated or retired.
- [ ] A gateway rate limit sits in front of Kratos's login, and directory lockout thresholds are above it; three failed Kratos logins do not lock a directory account.
- [ ] Every LDAP client uses LDAPS or mandatory StartTLS with certificate verification; the directory refuses plain-text simple binds; no `ssf=0` binds in the log.
- [ ] Every client rejects empty passwords; the server refuses unauthenticated binds.
- [ ] Every filter and DN built from input is escaped; bind accounts have least-privilege ACLs.
- [ ] `svc-sync` cannot read `userPassword`; bind passwords live in a secret store and rotate; AD service accounts with SPNs are AES-only or gMSAs.
- [ ] The sync filter excludes locked, disabled, out-of-scope and service entries, and matches only permanent locks.
- [ ] The sync never sets `state: active` on its own; every reactivation is an explicit, logged event.
- [ ] Roles come from the server's computed group view; referential integrity is on.
- [ ] One system owns passwords after migration, and the other has no change path.
- [ ] The hook is reachable only from Kratos.
- [ ] accesslog (or AD auditing), hook logs with the bound DN, and an operator-recording proxy in front of the Kratos admin API exist and are correlated.
- [ ] A daily reconciliation compares the directory and Kratos and alerts on differences.

## Key takeaways

- Connecting Kratos to a directory creates two copies of every person. Most of the threats live in the gap between them: locks, renames, deletions and incident actions that reach one copy and not the other.
- A migration hook that looks up the entry by the typed address logged a new hire into her predecessor's identity (verified). Resolve by `external_id` through a Jsonnet body; that one change made the same attack fail.
- Kratos has no rate limit, so it turns three anonymous requests into a directory lockout that blocks a person everywhere (verified).
- The sync filter and the sync's write to `state` are access-control decisions: the default filter kept a locked user active, and the default update reactivated an identity an incident responder had disabled (both verified).
- Every bind in a quickstart bridge is plain text; LDAPS or mandatory StartTLS, and a server that refuses plain binds, are baseline.
- Every application that takes a directory password is a place to steal all of them. Federation is the long-term control.

## Common misconceptions

- **"The directory is the source of truth, so a lock in the directory locks the user out."** Only of systems that still ask the directory. After migration, Kratos checks its own hash; the lock reaches Kratos only if the sync turns it into `state: inactive`.
- **"Lockout protects against guessing."** It also hands everyone who knows an address a way to lock that person out, and Kratos does the work for them.
- **"Email addresses identify people."** They are reassigned. Only `entryUUID` or `objectGUID` survive renames, and only if your code uses them.
- **"The sync just copies data."** It decides who exists, who is active and, if written carelessly, who comes back after an incident.
- **"Our LDAP is internal, so plain text is fine."** Internal networks are where an attacker with one foothold listens. Every password and both bind accounts were in clear in the run.

## Self-check questions

1. In section 2, which value did Kratos use to find the identity, and which value did the hook use to find the directory entry? Why did that lead to a session for Kabir?
2. What does Kratos store after a successful hook call, and why did that matter for Kabir after the sync?
3. Why did Asha's correct password work at Kratos but fail at the directory in section 3?
4. Why must the sync filter match only `pwdAccountLockedTime=000001010000Z` rather than any lock?
5. What two changes to the bridge did sections 2 and 4 show to be enough to stop T3 and T9?
6. What does `ssf=0` in slapd's log mean for the passwords in the run, and which control turns it into a visible failure?

> [!success]- Answers
> 1. Kratos found the identity by the identifier credential `kabir@example.com`, which still belonged to Kabir's identity. The hook searched the directory for `mail=kabir@example.com`, which now belonged to Kavya, and bound with Kavya's password. The hook said `password_match`, and Kratos trusted that for the identity it had found.
> 2. Its own hash of the password that was just accepted (`migratePasswordHash`), and it drops the migration flag. The hash was Kavya's password, so Kabir's own password stopped working and Kavya's kept opening his account.
> 3. Asha had migrated in the same section, so Kratos compared her password with its own stored hash and never asked the directory, where ppolicy refused the bind because of the lock.
> 4. A temporary lock from failed attempts (like Ravi's in section 1) would then also deactivate the Kratos identity, which hands T2 a way to disable people in Kratos too. `000001010000Z` is the value ppolicy documents for a permanent, administrative lock.
> 5. The hook resolving the entry by `external_id` (`-by uuid` with the Jsonnet body), and a sync that never writes `state: active` (`-reactivate=false`).
> 6. The connection had no TLS, so each simple bind's password crossed the network in clear. Requiring TLS on the server (`olcSecurity: simple_bind=128`, or AD LDAP signing) makes a plain bind fail with result 13, while clients move to LDAPS or mandatory StartTLS.

## Exercises

1. Add a second hook check: after the bind, read the bound entry's `entryUUID` and compare it with `external_id`, in `-by mail` mode. Does that alone stop section 2? What does the hook then log?
2. Put a rate limiter in front of Kratos's public port (a small Go reverse proxy) and rerun section 1. What limit keeps Ravi unlocked while still letting him mistype twice?
3. Change the sync to store the reason for each deactivation in `metadata_admin` and reactivate only identities it deactivated itself. Rerun section 4.
4. Generate a CA and certificate, start the directory with TLS as in [[04 - Binds, LDAPS and StartTLS]], move the bridge to LDAPS and set `olcSecurity: simple_bind=128`. Rerun and confirm section 6 shows only `ssf=256`.
5. Write the daily reconciliation job (D8): list identities that are active in Kratos but locked, missing or out of scope in the directory.

## What changed in your mental model?

Before: connecting Kratos to the company directory is plumbing, the directory stays the source of truth, and its decisions apply everywhere. After: it is a distributed system with two copies of every person, and each copy can be wrong in its own way. The hook decides who a password belongs to, the sync decides who exists and who is active, and both make access-control decisions that the directory's administrators never see. The safe version keys everything on the directory's immutable ID, never lets the sync undo a human decision, and treats lockouts and plain-text binds as attack surfaces.

## Can you explain this to a teammate?

A teammate says: "We migrated to Kratos with the LDAP hook, so the directory still controls access." In two minutes, use sections 2 and 3 of the output to explain how a new hire got her predecessor's account, why a locked directory user still logged in to Kratos, and the two bridge changes that fixed both.

## Red-team this design

> Example Corp connects Kratos to Active Directory. The bridge binds as a Domain Admin "so permissions are never a problem", over port 389 because "the DCs are on the internal network". The sync runs nightly with the filter `(objectClass=user)` from the domain root and imports password hashes when it can. The migration hook finds users by `mail`. Lockout is set to three attempts. Kratos is on the internet with no gateway in front. When security disables someone in Kratos, they also disable them in AD "to be sure".

What can go wrong?

> [!success]- Discussion
> - **Domain Admin over plain LDAP** (T4, T7): anyone on the network who captures one bind owns the domain. Use a least-privilege account over LDAPS.
> - **`(objectClass=user)` from the root** (T10): copies computer accounts (they are `user` objects in AD), service accounts, disabled accounts (`userAccountControl` 514) and everything else into Kratos as active identities.
> - **Hash import** (T7): needs the most privileged read in the directory; use the hook instead.
> - **Hook by `mail`** (T3): reused addresses hand over accounts. Resolve by `objectGUID` in `external_id`.
> - **Three-attempt lockout behind an internet-facing Kratos with no throttling** (T1, T2): anyone can lock out any employee everywhere, repeatedly.
> - **Nightly sync** (T8): leavers keep Kratos sessions for up to a day; and if it rewrites `state`, it re-enables people security disabled in Kratos (T9). Disabling in AD is right, but only if the sync filter excludes disabled accounts.
> - **Fix order:** LDAPS and a least-privilege bind account, a gateway rate limit and a higher lockout threshold, hook by `objectGUID`, a scoped sync filter that excludes disabled accounts and never reactivates, then a shorter interval and change events.

## Common interview and system-design question

*"Your company has Active Directory and you are introducing a modern identity service. How do you connect them, and what are the security risks?"* A strong answer compares the three options (authenticate against LDAP each time, sync and migrate, or federate through an IdP next to the directory) and picks with reasons. For sync and migrate, it names the risks: passwords seen by the hook, lockout amplification without rate limiting, identity confusion when the hook or sync keys on mutable attributes instead of `objectGUID`, a sync filter and `state` handling that decide who has access, deprovisioning lag, password divergence after migration, plain-text binds and over-privileged bind accounts. It ends with detection: a reconciliation job between the two copies, and alerts on `ssf=0` binds, lock bursts and reactivations.

## What to build next

Do exercises 1 and 3, rerun the verification, then read [[11 - Threat Model - Multi-Tenant SaaS]], which looks at the other big enterprise question: not where your users come from, but how to keep many customers' users apart once they are in.

**Next:** [[11 - Threat Model - Multi-Tenant SaaS]]
