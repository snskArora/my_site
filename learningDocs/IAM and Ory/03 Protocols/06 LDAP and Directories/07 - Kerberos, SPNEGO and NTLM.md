#iam-ory #protocols

# Kerberos, SPNEGO and NTLM

> [!abstract] What you will learn
> - How Kerberos works: the key distribution center (KDC), the ticket-granting ticket, service tickets, and the three exchanges (AS, TGS, AP), in plain words and with RFC 4120 as the reference.
> - What a service principal name (SPN) and a keytab are, and why the application server never needs to talk to the domain controller.
> - How browsers do Windows-domain SSO over HTTP with SPNEGO (`WWW-Authenticate: Negotiate`, RFC 4178 and RFC 4559), and why it fails when you use an IP address or the wrong hostname.
> - What the PAC is and how Active Directory group memberships travel inside the ticket.
> - What NTLM is, why it is weaker, and why Microsoft has deprecated it.
> - The operational failure modes: clock skew, missing or duplicate SPNs, RC4-only accounts, and browsers that will not send tickets.

## The problem

When Asha logs in to her Windows laptop in the morning, she types her password once. Afterwards she opens the intranet wiki, a file share and the HR portal, and none of them asks for a password. That is "Windows domain SSO" (single sign-on), and it is older than SAML (Security Assertion Markup Language) and OIDC (OpenID Connect). Under the hood it is Kerberos, and for websites it is Kerberos wrapped in an HTTP scheme called Negotiate.

You meet it as an IAM engineer in three ways. Enterprise customers expect their internal web apps to "just log in" on domain-joined machines. Linux services in a Windows estate (databases, web servers, SSSD, the System Security Services Daemon) are configured with keytabs and SPNs. And identity providers such as AD FS (Active Directory Federation Services), Keycloak and Entra ID use Kerberos as the first step before issuing SAML or OIDC tokens. When it breaks, the symptoms are vague (a password prompt appears, or a 401 loops), and the cause is usually one of a handful of configuration mistakes this chapter makes visible.

## Kerberos in plain words

RFC 4120 describes Kerberos as a way of "verifying the identities of principals … on an open (unprotected) network … under the assumption that packets traveling along the network can be read, modified, and inserted at will", using "a trusted third-party authentication service" and shared secret keys ([RFC 4120 §1.1](https://www.rfc-editor.org/rfc/rfc4120#section-1.1)).

The cast:

| Party | In AD | Holds |
|---|---|---|
| **Principal** | A user (`asha@EXAMPLE.COM`) or a service (`HTTP/app.example.com@EXAMPLE.COM`) | A long-term secret key derived from its password, or a random key for services |
| **KDC** (key distribution center) | Every domain controller | Every principal's long-term key. It has two roles: the authentication service (AS) and the ticket-granting service (TGS) |
| **Client** | Asha's laptop | Her password only long enough to derive her key, then tickets in a credential cache |
| **Service** | The web app at `app.example.com` | Its own long-term key, in a **keytab** file |
| **Realm** | The AD domain, in capitals: `EXAMPLE.COM` | The administrative boundary of one KDC database |

The idea: a **ticket** is a message encrypted with the *service's* key that says "this client is Asha, and here is a session key for the two of you". The client cannot read or forge it, but can deliver it. The service decrypts it with its keytab and knows who the client is, without contacting anyone.

```mermaid
sequenceDiagram
    participant C as Asha's machine
    participant K as KDC (dc1.example.com)
    participant S as app.example.com
    Note over C,K: 1. AS exchange, once per login
    C->>K: AS-REQ: I am asha, I want a TGT (with pre-authentication)
    K-->>C: AS-REP: TGT (encrypted for krbtgt) + session key (encrypted with Asha's key)
    Note over C,K: 2. TGS exchange, once per service
    C->>K: TGS-REQ: TGT + authenticator, I want HTTP/app.example.com
    K-->>C: TGS-REP: service ticket (encrypted with the app's key) + new session key
    Note over C,S: 3. AP exchange, inside HTTP
    C->>S: GET / with Authorization: Negotiate (service ticket + authenticator)
    S-->>C: 200 OK, optional proof of the server's identity
    Note over S: The app never contacts the KDC
```

1. **AS exchange** ([RFC 4120 §3.1](https://www.rfc-editor.org/rfc/rfc4120#section-3.1)): the client proves it knows Asha's key and gets a **ticket-granting ticket (TGT)**, a ticket for the KDC's own service principal `krbtgt/EXAMPLE.COM`. On Windows this happens at desktop login; on Linux, with `kinit`.
2. **TGS exchange** ([§3.3](https://www.rfc-editor.org/rfc/rfc4120#section-3.3)): to reach a service, the client presents the TGT and asks for a ticket for the service's principal name. The KDC encrypts the service ticket with the service's key.
3. **AP exchange** ([§3.2](https://www.rfc-editor.org/rfc/rfc4120#section-3.2)): the client sends the service ticket plus a fresh **authenticator** (a timestamp encrypted with the session key) to the service. The service decrypts the ticket with its keytab, checks the authenticator, and optionally proves itself back (mutual authentication).

Microsoft's overview says the same from the Windows side: "The KDC returns a service ticket, which the client presents directly to the target service. Because the ticket already contains the information that the service needs to verify the client's identity, the service can authenticate the client without contacting a domain controller for each connection" ([Microsoft Learn: Kerberos authentication overview](https://learn.microsoft.com/en-us/windows-server/security/kerberos/kerberos-authentication-overview), read 2026-11-29).

### What each party trusts

| Party | Trusts | Because |
|---|---|---|
| Client | The KDC | It shares Asha's key with it, so only the real KDC could produce an AS-REP she can decrypt |
| Service | The KDC, and nothing else | Only the KDC (and the service itself) knows the service's key, so a ticket that decrypts with the keytab was issued by the KDC |
| KDC | Its database | It holds every key |

Two consequences follow. Anyone who steals a service's keytab can forge tickets for that service as any user (a "silver ticket"), and anyone who steals the `krbtgt` key can forge TGTs for the whole realm (a "golden ticket"). Keytabs are passwords.

### Time

Authenticators carry timestamps, so RFC 4120 requires that "Each host on the network MUST have a clock which is 'loosely synchronized' to the time of the other hosts", "typically on the order of 5 minutes", and that a network time protocol used for this "MUST itself be secured from network attackers" ([§1.6](https://www.rfc-editor.org/rfc/rfc4120#section-1.6)). MIT Kerberos's `clockskew` default is "300 seconds, or five minutes" ([MIT krb5.conf documentation](https://web.mit.edu/kerberos/krb5-latest/doc/admin/conf_files/krb5_conf.html)). A server whose clock drifts more than that rejects every ticket.

### Service principal names and keytabs

A service is named by an **SPN** of the form `service/host`, for HTTP `HTTP/app.example.com` (always `HTTP`, also for HTTPS). The client builds the SPN from the hostname it is talking to, so the SPN must match the name in the URL (browsers may first resolve CNAMEs; see below). In AD an SPN is an attribute (`servicePrincipalName`) of the account the service runs as, must be unique in the forest, and the KDC uses that account's keys to encrypt tickets. A **keytab** is a file with the service's principal name and keys, one per encryption type.

### The PAC

Active Directory adds a **Privilege Attribute Certificate (PAC)** to tickets, carrying the user's security identifier (SID) and the SIDs of their security groups (Microsoft's Kerberos extensions, MS-KILE and MS-PAC). A service that reads the PAC knows Asha's groups without querying LDAP (the Lightweight Directory Access Protocol). Microsoft notes the server does not need to contact a DC "unless it needs to validate a Privilege Attribute Certificate (PAC)".

## SPNEGO and HTTP Negotiate

Kerberos messages are carried inside applications through the GSS-API (Generic Security Service API). **SPNEGO** ([RFC 4178](https://www.rfc-editor.org/rfc/rfc4178)) is a GSS-API "pseudo security mechanism that enables GSS-API peers to determine in-band whether their credentials support a common set of one or more GSS-API security mechanisms" ([§1](https://www.rfc-editor.org/rfc/rfc4178#section-1)); in practice it chooses between Kerberos and NTLM. **HTTP Negotiate** ([RFC 4559](https://www.rfc-editor.org/rfc/rfc4559), an Informational RFC documenting Microsoft's scheme) carries SPNEGO tokens in HTTP headers (an illustrative exchange with the client's token shortened; the demo below captures the real one):

```http
GET / HTTP/1.1
Host: app.example.com

HTTP/1.1 401 Unauthorized
WWW-Authenticate: Negotiate

GET / HTTP/1.1
Host: app.example.com
Authorization: Negotiate YIIGBQYGKwYBBQUCoIIF+TCCBfWgDTALBgkqhkiG9xIBAgKiggXi...

HTTP/1.1 200 OK
WWW-Authenticate: Negotiate oRQwEqADCgEAoQsGCSqGSIb3EgECAg==
```

RFC 4559 §4.1: the first challenge "will not carry any gssapi-data", and "A status code 200 status response can also carry a 'WWW-Authenticate' response header containing the final leg of an authentication." Its security considerations matter for design: the scheme "provides no facilities for protecting the HTTP headers or data … Alternate mechanisms such as TLS can be used to provide confidentiality", it is not for proxies, and a proxy that shares one authenticated connection between clients breaks it ([§6](https://www.rfc-editor.org/rfc/rfc4559#section-6)). Negotiate authenticates a TCP connection, not each request, so it fits badly with HTTP/2 multiplexing and connection-sharing proxies; most deployments use it only at an identity provider (IdP) login endpoint, which then issues a normal session cookie or token.

### Browsers

Browsers do not send Kerberos tickets to every site that asks; that would let any website make a domain-joined browser authenticate to it. The Chromium design document says integrated authentication "is only enabled when Chrome receives an authentication challenge from a proxy, or when it receives a challenge from a server which is in the permitted list", configured by policy (`AuthServerWhitelist` in that document, renamed `AuthServerAllowlist` in current Chrome policy), and that on Windows without the policy the list comes from the Local Intranet zone. It also documents SPN generation: "The default SPN is: HTTP/<host name>, where <host name> is the canonical DNS name of the server", optionally without CNAME resolution (`DisableAuthNegotiateCnameLookup`) or with the port (`EnableAuthNegotiatePort`), and that delegation of the user's ticket to the server is off unless allowed by policy ([Chromium: HTTP authentication](https://www.chromium.org/developers/design-documents/http-authentication/)). Firefox uses its own `network.negotiate-auth.trusted-uris` preference.

> [!question] Verify against current documentation
> Browser policy names and defaults change. Check the current Chrome Enterprise policy list and Firefox enterprise policies for your versions.

## NTLM

NTLM is the older Windows challenge-response family. Microsoft: "The NTLM authentication protocols authenticate users and computers based on a challenge response mechanism that proves to a server or domain controller that a user knows the password associated with an account", and the server must "Contact a domain authentication service on the domain controller" for domain accounts ([Microsoft Learn: NTLM overview](https://learn.microsoft.com/en-us/windows-server/security/kerberos/ntlm-overview)). The Kerberos overview contrasts it: "NTLM authentication … requires an application server to connect to a domain controller to authenticate every client". NTLM has no mutual authentication of the server, is relayable unless protected by signing or channel binding, and its responses can be cracked offline when passwords are weak.

Microsoft's deprecated features list says: "All versions of NTLM, including LANMAN, NTLMv1, and NTLMv2, are no longer under active feature development and are deprecated … Calls to NTLM should be replaced by calls to Negotiate, which tries to authenticate with Kerberos and only falls back to NTLM when necessary", and, from a November 2024 update, "NTLMv1 is removed starting in Windows 11, version 24H2 and Windows Server 2025" ([Microsoft Learn: Deprecated features](https://learn.microsoft.com/en-us/windows/whats-new/deprecated-features)). SPNEGO's ability to fall back to NTLM is exactly why a Kerberos misconfiguration often goes unnoticed: things keep working, slower and weaker, over NTLM.

## Seeing it: a ticket from a Samba KDC into a Go web app

The demo reuses the Samba AD domain controller from [[06 - Active Directory for IAM Engineers]], whose built-in KDC (based on Heimdal, embedded in Samba) serves the realm `EXAMPLE.COM`. It adds two containers and two networks:

```mermaid
flowchart LR
    subgraph corp["network u07-corp"]
        dc["dc1.example.com: Samba AD DC and KDC"]
    end
    subgraph appnet["network u07-appnet"]
        app["app.example.com: Go app with keytab"]
    end
    client["client: kinit, klist, curl --negotiate"]
    client -->|"AS and TGS on port 88"| dc
    client -->|"HTTP with Negotiate"| app
```

The app is on a network with no route to the domain controller. If Asha still gets in, the app must be authenticating her from the ticket alone.

`app/main.go` (Go 1.27.4, `github.com/jcmturner/gokrb5/v8` v8.4.4) wraps a handler in gokrb5's SPNEGO middleware, which decrypts the ticket with the keytab, and prints the user and the group SIDs from the PAC. A small wrapper logs the mechanism the client proposed:

```go
// A web app that accepts Kerberos tickets through SPNEGO (RFC 4559) and reads AD groups from the PAC.
package main

import (
	"encoding/base64"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"

	"github.com/jcmturner/goidentity/v6"
	"github.com/jcmturner/gokrb5/v8/credentials"
	"github.com/jcmturner/gokrb5/v8/keytab"
	"github.com/jcmturner/gokrb5/v8/service"
	"github.com/jcmturner/gokrb5/v8/spnego"
)

func logToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := r.Header.Get("Authorization")
		if !strings.HasPrefix(h, "Negotiate ") {
			log.Printf("request without Authorization header -> 401 + WWW-Authenticate: Negotiate")
		} else {
			b, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(h, "Negotiate "))
			var t spnego.SPNEGOToken
			if err := t.Unmarshal(b); err == nil && t.Init {
				log.Printf("Authorization: Negotiate <%d bytes>, SPNEGO NegTokenInit mechTypes=%v", len(b), t.NegTokenInit.MechTypes)
			} else {
				log.Printf("Authorization: Negotiate <%d bytes>, not a SPNEGO init token: %v", len(b), err)
			}
		}
		next.ServeHTTP(w, r)
	})
}

func hello(w http.ResponseWriter, r *http.Request) {
	id := goidentity.FromHTTPRequestContext(r)
	creds, _ := id.(*credentials.Credentials)
	fmt.Fprintf(w, "hello %s@%s\n", creds.UserName(), creds.Domain())
	if ad, ok := creds.Attributes()[credentials.AttributeKeyADCredentials].(credentials.ADCredentials); ok {
		fmt.Fprintf(w, "PAC: logon domain %s, effective name %s\n", ad.LogonDomainName, ad.EffectiveName)
		fmt.Fprintf(w, "PAC group SIDs: %s\n", strings.Join(ad.GroupMembershipSIDs, " "))
	}
	log.Printf("authenticated %s@%s", creds.UserName(), creds.Domain())
}

func main() {
	kt, err := keytab.Load(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	l := log.New(os.Stdout, "[gokrb5] ", 0)
	h := spnego.SPNEGOKRB5Authenticate(http.HandlerFunc(hello), kt, service.Logger(l))
	log.SetFlags(0)
	log.SetPrefix("[app] ")
	log.Println("listening on :8080, keytab", os.Args[1])
	log.Fatal(http.ListenAndServe(":8080", logToken(h)))
}
```

> [!warning] Toy code
> The app runs plain HTTP on a private container network to keep the output readable. RFC 4559 says Negotiate does not protect the HTTP exchange; a real deployment needs TLS (Transport Layer Security).

The client image (`client/Dockerfile`) is Debian with MIT Kerberos tools and curl (built with GSS-API), and this `krb5.conf`, which turns off DNS-based guessing so the demo depends only on names it controls:

```dockerfile
FROM docker.io/library/debian:trixie-20261104-slim
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends krb5-user curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY krb5.conf /etc/krb5.conf
```

```ini
[libdefaults]
    default_realm = EXAMPLE.COM
    dns_lookup_kdc = false
    dns_lookup_realm = false
    dns_canonicalize_hostname = false
    rdns = false

[realms]
    EXAMPLE.COM = {
        kdc = dc1.example.com
    }

[domain_realm]
    .example.com = EXAMPLE.COM
```

`run.sh` (keytabs are written to `work/`, which is git-ignored and deleted at the end):

```bash
#!/usr/bin/env bash
# Kerberos login and SPNEGO HTTP authentication against a Samba AD domain controller's KDC.
set -u
cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}
DC=u07-krb-dc APP=u07-krb-app CLI=u07-krb-client
RUN=$DOCKER EXTRA=""
case "$DOCKER ${DOCKER_HOST:-}" in
  podman*|*podman.sock)
    RUN=podman EXTRA="--uidmap 0:0:60000 --uidmap 3000000:60000:5536 --gidmap 0:0:60000 --gidmap 3000000:60000:5536" ;;
esac
BUILD="$RUN build"; [ "$RUN" = docker ] && BUILD="docker build --load"
cleanup() { $RUN rm -f $DC $APP $CLI >/dev/null 2>&1; $RUN network rm u07-corp u07-appnet >/dev/null 2>&1; rm -rf work; }
cleanup; mkdir -p work

$BUILD -q -t iam-book/samba-ad:4.22.11 ../06-06-active-directory/samba >/dev/null || exit 1
$BUILD -q -t iam-book/krb5-client:1 client >/dev/null || exit 1
(cd app && CGO_ENABLED=0 go build -o ../bin/app .) || exit 1
$RUN network create u07-corp >/dev/null && $RUN network create u07-appnet >/dev/null

# The domain controller (KDC) is only on the corporate network.
$RUN run -d --name $DC --hostname dc1.example.com --network u07-corp --network-alias dc1.example.com \
  --privileged --tmpfs /var/lib/samba:rw,size=512m $EXTRA \
  -v "$PWD/../06-06-active-directory/samba/seed.sh:/seed.sh:ro,Z" iam-book/samba-ad:4.22.11 >/dev/null || exit 1
for i in $(seq 1 120); do
  $RUN exec $DC sh -c 'test -f /var/log/seed.log && ldapsearch -x -H ldap://localhost -s base -b "" dn' >/dev/null 2>&1 && break
  sleep 1
done
sleep 2

echo "== 1. Register the web app as a Kerberos service: account, SPN, keytab"
$RUN exec $DC sh -c "samba-tool user create svc-web 'Svc-web-secret-1' --description='Service account for app.example.com' >/dev/null &&
  samba-tool spn add HTTP/app.example.com svc-web && samba-tool spn list svc-web &&
  samba-tool domain exportkeytab /tmp/app.keytab --principal=HTTP/app.example.com >/dev/null"
$RUN exec $DC klist -k -e /tmp/app.keytab 2>/dev/null | grep HTTP
echo "-- only an RC4 key: the account does not advertise AES. Set msDS-SupportedEncryptionTypes = 24 (AES128 + AES256)"
$RUN exec -i $DC ldbmodify -H /var/lib/samba/private/sam.ldb >/dev/null <<'L'
dn: CN=svc-web,CN=Users,DC=example,DC=com
changetype: modify
replace: msDS-SupportedEncryptionTypes
msDS-SupportedEncryptionTypes: 24
L
$RUN exec $DC sh -c 'rm /tmp/app.keytab && samba-tool domain exportkeytab /tmp/app.keytab --principal=HTTP/app.example.com >/dev/null'
$RUN exec $DC klist -k -e /tmp/app.keytab 2>/dev/null | grep HTTP
$RUN cp $DC:/tmp/app.keytab work/app.keytab

# The app is only on the application network: it cannot reach the KDC at all.
$RUN run -d --name $APP --hostname app.example.com --network u07-appnet --network-alias app.example.com \
  -v "$PWD/bin/app:/app:ro,Z" -v "$PWD/work/app.keytab:/app.keytab:ro,Z" \
  docker.io/library/debian:trixie-20261104-slim /app /app.keytab >/dev/null || exit 1
# The client (Asha's machine) is on both.
$RUN run -d --name $CLI --network u07-corp iam-book/krb5-client:1 sleep infinity >/dev/null || exit 1
$RUN network connect u07-appnet $CLI
sleep 1
c() { $RUN exec -i $CLI "$@" 2>&1; }

echo "== 2. The app cannot resolve or reach the domain controller"
$RUN exec $APP sh -c 'getent hosts dc1.example.com || echo "dc1.example.com: no such host from the app network"'
echo "== 3. No ticket yet: the app answers 401 with a Negotiate challenge"
c curl -s -o /dev/null -D - http://app.example.com:8080/ | grep -i -E '^HTTP|WWW-Authenticate'
echo "== 4. Asha logs in to the realm (kinit = AS exchange, gets a TGT)"
echo 'Asha-secret-1' | c kinit asha@EXAMPLE.COM >/dev/null
c klist | sed -E 's/[0-9]{2}\/[0-9]{2}\/[0-9]{2} [0-9:]{8}/<time>/g'
echo "== 5. curl --negotiate: TGS exchange for HTTP/app.example.com, then SPNEGO to the app"
c curl -s --negotiate -u : -D - http://app.example.com:8080/ | grep -E -v '^(Date|Content-Length|Content-Type):|^\s*$'
c klist -e | sed -E 's/[0-9]{2}\/[0-9]{2}\/[0-9]{2} [0-9:]{8}/<time>/g' | grep -E -A1 'krbtgt|HTTP' | grep -v -- '--'
echo "== 6. Same app, addressed by IP: no SPN HTTP/<ip> exists"
IP=$($RUN exec $CLI getent hosts app.example.com | awk 'NR==1{print $1}')
c curl -s -o /dev/null -w '%{http_code}\n' --negotiate -u : http://$IP:8080/ | sed "s/^/HTTP status via $IP: /"
echo "== 7. Kerberos errors at kinit"
echo 'wrong' | c kinit asha@EXAMPLE.COM | tail -1
echo 'Mallory-secret-1' | c kinit mallory@EXAMPLE.COM | tail -1
echo "== 8. What the app logged"
$RUN logs $APP 2>&1
cleanup
```

Output (Samba 4.22.11 KDC, MIT Kerberos client tools and curl from Debian trixie, Go 1.27.4, gokrb5 v8.4.4, rootless Podman 5.4.2, captured 2026-11-29; ticket times are replaced by `<time>` in the script; a second run differed only in the domain SID, the container IP addresses, the client's source port in the `[gokrb5]` log line and the size of the Negotiate token; curl's header lines end in CR LF, shown here without the CR):

```text
== 1. Register the web app as a Kerberos service: account, SPN, keytab
svc-web
User CN=svc-web,CN=Users,DC=example,DC=com has the following servicePrincipalName: 
	 HTTP/app.example.com
Export one principal to /tmp/app.keytab
   2 HTTP/app.example.com@EXAMPLE.COM (DEPRECATED:arcfour-hmac) 
-- only an RC4 key: the account does not advertise AES. Set msDS-SupportedEncryptionTypes = 24 (AES128 + AES256)
Export one principal to /tmp/app.keytab
   2 HTTP/app.example.com@EXAMPLE.COM (aes256-cts-hmac-sha1-96) 
   2 HTTP/app.example.com@EXAMPLE.COM (aes128-cts-hmac-sha1-96) 
== 2. The app cannot resolve or reach the domain controller
dc1.example.com: no such host from the app network
== 3. No ticket yet: the app answers 401 with a Negotiate challenge
HTTP/1.1 401 Unauthorized
Www-Authenticate: Negotiate
== 4. Asha logs in to the realm (kinit = AS exchange, gets a TGT)
Ticket cache: FILE:/tmp/krb5cc_0
Default principal: asha@EXAMPLE.COM

Valid starting     Expires            Service principal
<time>  <time>  krbtgt/EXAMPLE.COM@EXAMPLE.COM
	renew until <time>
== 5. curl --negotiate: TGS exchange for HTTP/app.example.com, then SPNEGO to the app
HTTP/1.1 200 OK
Www-Authenticate: Negotiate oRQwEqADCgEAoQsGCSqGSIb3EgECAg==
hello asha@EXAMPLE.COM
PAC: logon domain EXAMPLE, effective name asha
PAC group SIDs: S-1-5-21-628686587-4066364132-872592047-513 S-1-5-21-628686587-4066364132-872592047-1108 S-1-5-21-628686587-4066364132-872592047-1109 S-1-18-1 S-1-5-21-0-0-0-497 S-1-5-21-628686587-4066364132-872592047-1110
<time>  <time>  krbtgt/EXAMPLE.COM@EXAMPLE.COM
	renew until <time>, Etype (skey, tkt): aes256-cts-hmac-sha1-96, aes256-cts-hmac-sha1-96 
<time>  <time>  HTTP/app.example.com@EXAMPLE.COM
	renew until <time>, Etype (skey, tkt): aes256-cts-hmac-sha1-96, aes256-cts-hmac-sha1-96 
== 6. Same app, addressed by IP: no SPN HTTP/<ip> exists
HTTP status via 10.89.1.2: 401
== 7. Kerberos errors at kinit
kinit: Password incorrect while getting initial credentials
kinit: Client's credentials have been revoked while getting initial credentials
== 8. What the app logged
[app] listening on :8080, keytab /app.keytab
[app] request without Authorization header -> 401 + WWW-Authenticate: Negotiate
[app] Authorization: Negotiate <1537 bytes>, SPNEGO NegTokenInit mechTypes=[1.2.840.113554.1.2.2]
[gokrb5] 10.89.1.3:46812 asha@EXAMPLE.COM - SPNEGO authentication succeeded
[app] authenticated asha@EXAMPLE.COM
[app] request without Authorization header -> 401 + WWW-Authenticate: Negotiate
```

### Reading the output

**Section 1, registering the service.** A web app becomes a Kerberos service through three objects: an account (`svc-web`), an SPN on that account (`HTTP/app.example.com`), and a keytab holding the account's keys. The first export contained only an RC4 key, which MIT's `klist` labels `DEPRECATED:arcfour-hmac`: the account did not advertise AES support. RC4 for Kerberos was deprecated by [RFC 8429](https://www.rfc-editor.org/rfc/rfc8429) in 2018, and an RC4 key is derived from the password without salt, which makes cracking a captured service ticket faster. After setting `msDS-SupportedEncryptionTypes` to 24 (AES128 and AES256), the keytab had AES keys. The version number (`KVNO 2`) must match the account's current key version; it changes every time the account's password changes, which silently breaks keytabs that were not re-exported.

**Section 2, no route to the DC.** The app cannot even resolve `dc1.example.com`. Everything after this happened without the app ever talking to the KDC.

**Section 3, the challenge.** Without credentials, the app answered 401 with a bare `WWW-Authenticate: Negotiate`, exactly as RFC 4559 §4.1 describes. Go's HTTP server prints the header name in canonical form (`Www-Authenticate`); header names are case-insensitive.

**Section 4, the AS exchange.** `kinit` sent Asha's password-derived proof to the KDC (pre-authentication) and stored a TGT for `krbtgt/EXAMPLE.COM@EXAMPLE.COM` in the credential cache. Her password is no longer needed until the TGT expires.

**Section 5, the TGS and AP exchanges.** `curl --negotiate` received the 401, built the SPN `HTTP/app.example.com` from the URL, asked the KDC for a service ticket with the TGT (the second line in `klist`), wrapped it in a SPNEGO token and retried. The app's log shows the token's proposed mechanism: `1.2.840.113554.1.2.2`, the Kerberos v5 GSS-API mechanism. gokrb5 decrypted the ticket with the keytab and the response says `hello asha@EXAMPLE.COM`. The 200 response also carries a `WWW-Authenticate: Negotiate oRQw…` header: decoded, it is a SPNEGO `negTokenResp` with state `accept-completed` and the Kerberos mechanism, the final leg RFC 4559 mentions. Both tickets used AES256.

**The PAC.** Without any LDAP query, the app knows Asha's group SIDs: RID 513 (Domain Users), 1108 (engineering), 1109 (all-staff) and 1110 (vpn-users), the same groups as `tokenGroups` in [[06 - Active Directory for IAM Engineers]], and two well-known SIDs that Microsoft's MS-DTYP defines: `S-1-18-1`, "AUTHENTICATION_AUTHORITY_ASSERTED_IDENTITY … the client's identity is asserted by an authentication authority based on proof of possession of client credentials", and `S-1-5-21-0-0-0-497`, "CLAIMS_VALID" ([MS-DTYP 2.4.2.4](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-dtyp/81d92bba-d22b-4a8c-908a-554ab29148ab)). Group changes reach the app only when Asha gets a new ticket, so group-based access lags group changes by up to a ticket lifetime.

**Section 6, the wrong name.** The same app reached by its IP address returned 401 and curl gave up: curl asked the KDC for a ticket for `HTTP/10.89.1.2`, which no account has. In a browser this is the moment a password prompt appears (or NTLM is silently used, if the server offers it). Users must reach Kerberos-protected sites by the name in the SPN.

**Section 7, KDC errors.** A wrong password failed at the AS exchange ("Password incorrect"), and disabled Mallory got "Client's credentials have been revoked". The app never sees failed logins; they are only visible in the KDC's logs.

**Section 8, the app's view.** One unauthenticated request, one token with the Kerberos mechanism, one success; and the final request from section 6, which never got past the challenge.

## How it looks in Ory

Ory has no Kerberos or SPNEGO support: no Go file in the Kratos, Hydra, Keto or Oathkeeper v26.2.0 sources mentions SPNEGO, Kerberos or Negotiate authentication, and the Kratos self-service strategy directories (`code`, `idfirst`, `link`, `lookup`, `oidc`, `passkey`, `password`, `profile`, `saml`, `totp`, `webauthn` under `selfservice/strategy/`) include no Kerberos strategy. The open-source routes:

- **An IdP in front.** Keycloak (Kerberos user federation and a SPNEGO authenticator) or AD FS performs the Negotiate step on domain-joined machines and federates to Kratos with OIDC, so Kratos users get "no password prompt" without Kratos speaking Kerberos.
- **A small SPNEGO front end** like the demo app, used only as an authentication step for a custom Kratos login UI, is technically possible but means writing and owning an identity bridge; prefer an IdP that does it.
- **Polis** brokers customers' AD FS or Entra ID over SAML, so a customer's Windows SSO reaches your app without your servers touching Kerberos ([[01 - Ory Polis - Enterprise SSO as OAuth]]).

> [!question] Verify against current documentation
> This was checked by searching the v26.2.0 sources on 2026-11-29. Check current Ory documentation before assuming no Kerberos support exists in Ory Network or the Enterprise License builds.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Browser shows a password prompt on an intranet site | Site not in the browser's integrated-authentication allowlist; or no SPN for the hostname used |
| Works by short name, fails by full name (or the reverse) | SPN registered for only one form; browser CNAME canonicalisation produced a different name |
| Works by name, fails by IP | No SPN for the IP; use names |
| Intermittent 401s after a password change of the service account | Keytab KVNO is stale; re-export after every password change |
| Every ticket rejected after a VM restore | Clock skew beyond 5 minutes |
| "KDC has no support for encryption type" or RC4 tickets | Service account without AES in `msDS-SupportedEncryptionTypes`, or keytab without AES keys |
| Kerberos fails for one service only, everyone else fine | Duplicate SPN on two accounts; the KDC uses one account's key, the service has the other's |
| Everything "works" but traffic shows NTLM | SPNEGO fell back to NTLM because Kerberos failed; fix the SPN and allowlist, then restrict NTLM |
| Logins through a reverse proxy break | Proxy shares or reuses backend connections between users; Negotiate is connection-based |

## Debugging

- **On the client, look at the ticket cache.** `klist` (Linux and macOS) or `klist` in a Windows command prompt: is there a TGT, and after visiting the site, a ticket for `HTTP/<exact host>`?
- **Request a service ticket by hand:** `kvno HTTP/app.example.com` (MIT) asks the KDC directly and prints a precise error if the SPN does not exist.
- **Check the keytab:** `klist -k -e app.keytab` for principal, KVNO and encryption types; compare the KVNO with the account's `msDS-KeyVersionNumber`.
- **Check time** on client, server and DC.
- **Turn on tracing:** `KRB5_TRACE=/dev/stderr curl --negotiate -u : -v https://…` shows every KDC exchange with MIT libraries.
- **Look for duplicate SPNs:** `setspn -X` on Windows, or an LDAP search for `(servicePrincipalName=HTTP/app.example.com)` that must return exactly one account.
- **Watch for NTLM:** an `Authorization: Negotiate TlRMTVNTUAAB…` header (base64 of `NTLMSSP`) means the client fell back to NTLM.

## When to use it

| Situation | Choice |
|---|---|
| Internal apps for domain-joined Windows clients, no password prompt wanted | Kerberos at an IdP (AD FS, Keycloak, Entra ID with seamless SSO), which then issues OIDC or SAML to the apps |
| A Linux service in an AD estate (database, file server) | Kerberos with a keytab and SSSD or GSS-API |
| Public internet users, mobile apps, partners | Not Kerberos. OIDC or SAML ([[10 - SAML vs OIDC]]) |
| A legacy app that offers only NTLM | Put it behind a proxy or IdP that authenticates with modern protocols, and plan to retire NTLM |
| Service-to-service in Kubernetes | Not Kerberos; workload identity ([[01 - Machine Identity Basics]]) |

## Key takeaways

- Kerberos authenticates with tickets issued by a trusted KDC: a TGT from the AS exchange, service tickets from the TGS exchange, and the AP exchange with the service.
- The service decrypts tickets with its keytab and never contacts the KDC; keytabs are passwords, and the `krbtgt` key is the realm's master key.
- SPNs tie hostnames to service accounts; the client builds the SPN from the URL, so names must match exactly.
- HTTP Negotiate carries SPNEGO tokens in `Authorization` and `WWW-Authenticate`; browsers only send tickets to allowlisted sites.
- AD puts group SIDs in the PAC, so the app learns groups from the ticket, and group changes lag until the next ticket.
- Clock skew over about five minutes, stale keytabs, duplicate SPNs and RC4-only accounts are the usual failures.
- NTLM is deprecated and weaker; SPNEGO's silent fallback hides Kerberos misconfigurations.
- Ory has no Kerberos support; put a Kerberos-capable IdP in front and federate with OIDC or SAML.

## Common misconceptions

- **"The web server checks the password with the domain controller."** With Kerberos it never sees the password and never talks to the DC.
- **"HTTPS sites need an `HTTPS/` SPN."** The SPN service class is `HTTP` for both.
- **"Kerberos works with any URL that reaches the server."** Only with names that have an SPN.
- **"If Windows SSO works, it's Kerberos."** It may be NTLM after a silent fallback.
- **"Negotiate replaces sessions."** It authenticates a connection; apps still need sessions, and most use Negotiate only at the IdP.

## Self-check questions

1. Name the three Kerberos exchanges, what each sends and what each returns.
2. How did the demo prove that the app authenticates users without contacting the KDC?
3. Why did the request to the app's IP address fail, while the same request by name succeeded?
4. What was wrong with the first keytab, and what fixed it?
5. Where did the app get Asha's group SIDs from, and what is the consequence when she is removed from a group?
6. Why does a Kerberos misconfiguration often go unnoticed in Windows environments?

> [!success]- Answers
> 1. AS exchange: the client proves knowledge of the user's key and receives a TGT. TGS exchange: the client presents the TGT and receives a service ticket for a named SPN. AP exchange: the client presents the service ticket and an authenticator to the service, which may answer with proof of its own identity.
> 2. The app was on a network with no route to the domain controller and could not resolve its name, yet it accepted Asha's ticket, because it decrypts tickets with its keytab.
> 3. The client builds the SPN from the hostname in the URL. For the IP address that was `HTTP/10.89.1.2`, which no account has, so no service ticket could be obtained.
> 4. It contained only an RC4 key because the service account did not advertise AES. Setting `msDS-SupportedEncryptionTypes` to 24 and re-exporting produced AES256 and AES128 keys, and the tickets used AES256.
> 5. From the PAC inside the service ticket. Removing her from a group takes effect for the app only when she obtains a new ticket, so access lags by up to the ticket lifetime.
> 6. SPNEGO negotiates between Kerberos and NTLM; when Kerberos fails (missing SPN, wrong name), clients fall back to NTLM and authentication still works, slower and weaker.

## Exercises

1. Add `KRB5_TRACE=/dev/stderr` to the `curl --negotiate` command and identify the TGS request for `HTTP/app.example.com` and the encryption type the KDC chose.
2. Add a second SPN `HTTP/app` (short name) to `svc-web`, give the app container that network alias too, and show that `http://app:8080/` now works. What does this mean for SPN uniqueness across the forest?
3. Change `svc-web`'s password with `samba-tool user setpassword`, keep the old keytab, and record what the app logs. Then re-export and confirm recovery.
4. Run the client with its clock shifted (for example with `faketime` installed in the client image) by ten minutes and record the KDC's error.

## What changed in your mental model?

Before: Windows SSO is a Microsoft feature that somehow logs people in. After: it is Kerberos, a ticket protocol in which a trusted KDC issues tickets that services verify alone with their keys, carried over HTTP by SPNEGO. It depends on exact names (SPNs), synchronised clocks, current keytabs and modern encryption types, and it falls back silently to the deprecated NTLM when any of those is wrong.

## Can you explain this to a teammate?

A teammate says the new intranet portal "asks for a password on some laptops and not others, and works on the old server name but not the new one". Using sections 5 and 6 of the demo output and the browser allowlist, explain in two minutes the two most likely causes and how to confirm each.

## Red-team this design

> To give employees passwordless login, a team writes their own SPNEGO handler in front of the company portal. The service account `svc-portal` has a 10-character password, is a member of Domain Admins "to read groups", supports only RC4, and its keytab is baked into the container image pushed to a shared registry. The portal accepts NTLM if Kerberos fails, runs on plain HTTP inside the office network, and caches the PAC groups in a session cookie that lasts 30 days. A load balancer in front reuses backend connections across clients.

What can go wrong?

> [!success]- Discussion
> - **Keytab in a shared image:** anyone who can pull the image can forge service tickets for the portal as any user (silver tickets). Keytabs belong in a secret store, mounted at run time.
> - **Weak, RC4-only service account:** any domain user can request a ticket for the SPN and crack the password offline (Kerberoasting); RC4 makes it faster. Use a long random password (or a managed service account) and AES only.
> - **Domain Admins membership:** cracking that password compromises the domain. Group information is in the PAC; no privileges are needed to read it.
> - **NTLM fallback:** keeps a deprecated, relayable protocol alive and hides Kerberos failures.
> - **Plain HTTP:** RFC 4559 provides no protection of the HTTP exchange; session cookies and data travel in clear.
> - **30-day cached groups:** removals take a month to apply.
> - **Connection-reusing load balancer:** Negotiate authenticates connections; a shared backend connection can serve one user's request in another user's context.
> - Better: an IdP (Keycloak, AD FS) handles Kerberos and federates with OIDC, sessions are short and re-checked, TLS everywhere, NTLM disabled.

## Common interview and system-design question

*"Explain how Kerberos SSO works when a user on a domain-joined laptop opens an intranet site, and what can make it fail."* A strong answer walks through the TGT from desktop login, the 401 with `WWW-Authenticate: Negotiate`, the browser's allowlist check, the SPN built from the hostname, the TGS request, the SPNEGO token in `Authorization`, and the server decrypting the ticket with its keytab without contacting the DC, plus the PAC for groups. It lists failure causes: missing or duplicate SPNs, names versus IPs or CNAMEs, browser policy, clock skew, stale keytabs, RC4-only accounts, and silent NTLM fallback. Strong candidates mention keytab protection, Kerberoasting, and that modern designs terminate Kerberos at an IdP and issue OIDC or SAML to applications.

## What to build next

Turn the demo app into a minimal "Kerberos to OIDC bridge" design document rather than code: list what a Keycloak realm with Kerberos user federation needs (SPN, keytab, allowlisted hostname, LDAP connection for attributes) and how Kratos would receive the result as an OIDC provider, and compare it with letting users log in to Kratos with passkeys instead. Then read [[08 - LDAP Injection and Directory Security]].

**Next:** [[08 - LDAP Injection and Directory Security]]
