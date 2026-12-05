#iam-ory #protocols

# Binds, LDAPS and StartTLS

> [!abstract] What you will learn
> - The three kinds of simple bind (anonymous, unauthenticated, name/password) and why "the bind succeeded" does not always mean "the password was right".
> - What SASL binds are (EXTERNAL, GSSAPI, SCRAM) and when to prefer them over simple binds.
> - How service accounts and "bind as the user" logins work, and what changes when you rebind on a pooled connection.
> - The two ways to protect LDAP with TLS, LDAPS on port 636 and StartTLS on port 389, and exactly what a network observer sees in each case.
> - The TLS failure modes that matter: hostname mismatch, untrusted CA, disabled verification, and StartTLS stripping against clients that "try" TLS.
> - How servers enforce TLS (OpenLDAP security strength factors, Active Directory LDAP signing and channel binding).

## The problem

Almost every LDAP (Lightweight Directory Access Protocol) integration sends a password. The application binds as its service account with a password from its configuration, and in the classic login pattern it then binds again as the user with the password the user just typed. On port 389 without TLS (Transport Layer Security), both cross the network in clear text, readable by anyone on the path: a compromised switch, a shared Wi-Fi, a sidecar, a packet capture saved for debugging.

The protocol also has a trap that has caused real authentication bypasses: a bind with a valid DN (distinguished name) and an **empty** password is a legitimate protocol operation that means "anonymous", and some servers answer it with success. An application that concludes "bind succeeded, so the user is authenticated" lets anyone log in as anyone by leaving the password field blank.

## Binds

The Bind operation sets the **authorization identity** of the connection. RFC 4513 says that a new session starts anonymous, and that a client "may send any operation request prior to performing a Bind operation, and the server MUST treat it as if it had been performed after an anonymous Bind operation" ([RFC 4513 §4](https://www.rfc-editor.org/rfc/rfc4513#section-4)). A later bind on the same connection replaces the identity.

### Simple binds

A simple bind carries a DN and a password. RFC 4513 §5.1 defines three mechanisms, distinguished only by which fields are empty:

| Mechanism | Name | Password | Result |
|---|---|---|---|
| Anonymous ([§5.1.1](https://www.rfc-editor.org/rfc/rfc4513#section-5.1.1)) | empty | empty | Anonymous state |
| Unauthenticated ([§5.1.2](https://www.rfc-editor.org/rfc/rfc4513#section-5.1.2)) | a DN | empty | **Anonymous state**; the DN is "intended to be used for trace (e.g., logging) purposes only. The value is not to be authenticated or otherwise validated" |
| Name/password ([§5.1.3](https://www.rfc-editor.org/rfc/rfc4513#section-5.1.3)) | a DN | non-empty | Authenticated as the DN if the password matches |

RFC 4513 is explicit about the danger of the second row: "users intending to perform Name/Password Authentication may inadvertently provide an empty password and thus cause poorly implemented clients to request Unauthenticated access. Clients SHOULD be implemented to require user selection of the Unauthenticated Authentication Mechanism by means other than user input of an empty password. … Additionally, Servers SHOULD by default fail Unauthenticated Bind requests with a resultCode of unwillingToPerform." Its security considerations add: "LDAP server implementations may return a success response to an unauthenticated Bind request. This may erroneously leave the client with the impression that the server has successfully authenticated the identity represented by the distinguished name when in reality, an anonymous authorization state has been established" ([§6.3.1](https://www.rfc-editor.org/rfc/rfc4513#section-6.3.1)).

The name/password mechanism also has a limit RFC 4513 states plainly: it "is not suitable for authentication in environments without confidentiality protection" (§5.1.3), and it "discloses the password to the server, which is an inherent security risk" ([§6.3.2](https://www.rfc-editor.org/rfc/rfc4513#section-6.3.2)).

### SASL binds

SASL (Simple Authentication and Security Layer, [RFC 4422](https://www.rfc-editor.org/rfc/rfc4422)) is a framework that lets LDAP use other authentication mechanisms through one bind type ([RFC 4513 §5.2](https://www.rfc-editor.org/rfc/rfc4513#section-5.2)). The server lists its mechanisms in the root DSE attribute `supportedSASLMechanisms`. The ones you will meet:

| Mechanism | What proves identity | Notes |
|---|---|---|
| `EXTERNAL` | Something outside LDAP: a TLS client certificate, or the operating-system user on a local socket (`ldapi://`) | No password at all. The demo uses it for administration |
| `GSSAPI` | A Kerberos ticket ([[07 - Kerberos, SPNEGO and NTLM]]) | The normal bind for Windows and SSSD (the System Security Services Daemon) in an Active Directory (AD) domain; can also sign and seal the connection |
| `GSS-SPNEGO` | Kerberos or NTLM, negotiated | What Windows clients use against AD |
| `SCRAM-SHA-256` and friends ([RFC 5802](https://www.rfc-editor.org/rfc/rfc5802), [RFC 7677](https://www.rfc-editor.org/rfc/rfc7677)) | A password, through a challenge-response that never sends it | Supported by OpenLDAP through Cyrus SASL when the SCRAM module is installed |
| `DIGEST-MD5` | A password, challenge-response | Moved to Historic by [RFC 6331](https://www.rfc-editor.org/rfc/rfc6331); do not use |

### Service accounts and "bind as the user"

The usual login integration is **search then bind**:

```mermaid
sequenceDiagram
    participant U as Asha's browser
    participant A as app.example.com
    participant D as Directory
    U->>A: POST /login (asha, password)
    A->>D: Bind as cn=svc-app with its password
    D-->>A: success
    A->>D: Search ou=people for (uid=asha), attributes 1.1
    D-->>A: one entry: uid=asha,ou=people,dc=example,dc=com
    A->>D: Bind as uid=asha,... with Asha's password
    D-->>A: success (49 if wrong)
    Note over A,D: The connection is now bound as Asha, not as svc-app
    A-->>U: Session cookie
```

Three details decide whether this is safe. The application must **reject an empty password before binding**. It must **escape the username in the filter** ([[08 - LDAP Injection and Directory Security]]). And because the second bind changes the connection's identity, it must **not return that connection to a pool** shared with service-account work, or it must rebind as the service account first; otherwise later searches run with Asha's permissions, or with whatever identity the last login left behind.

## TLS: LDAPS and StartTLS

There are two ways to put LDAP inside TLS.

**LDAPS** opens a TLS connection first and speaks LDAP inside it, on port 636. IANA (the Internet Assigned Numbers Authority) registers port 636 as `ldaps`, "ldap protocol over TLS/SSL (was sldap)" ([IANA service names registry](https://www.iana.org/assignments/service-names-port-numbers/service-names-port-numbers.xhtml)), but the LDAPv3 RFCs never specified it; it is a long-standing convention every major server supports.

**StartTLS** is the standard way: the client connects to port 389 in plain text and sends the StartTLS extended operation (object identifier, OID, `1.3.6.1.4.1.1466.20037`, [RFC 4511 §4.14](https://www.rfc-editor.org/rfc/rfc4511#section-4.14)); if the server answers success, both sides run a TLS handshake on the same connection and continue inside it. If the server answers with an error, "the LDAP session is left without a TLS layer" ([§4.14.2](https://www.rfc-editor.org/rfc/rfc4511#section-4.14.2)).

Both give the same protection once TLS is up. The difference is what happens before. With LDAPS, a client that cannot complete TLS has nothing to fall back to. With StartTLS, the decision to continue without TLS is the client's, and RFC 4513 warns that "All security gained via use of the StartTLS operation is gained by the use of TLS itself. The StartTLS operation, on its own, does not provide any additional security", that "a man-in-the-middle attacker can remove the StartTLS extended operation from the 'supportedExtension' attribute of the root DSE", and that clients "MUST either warn the user when the security level achieved does not provide an acceptable level of data confidentiality and/or data integrity protection, or be configurable to refuse to proceed without an acceptable level of security" ([§6.2](https://www.rfc-editor.org/rfc/rfc4513#section-6.2)).

### The server identity check

TLS protects nothing if the client accepts any certificate. RFC 4513 requires that "the client MUST verify the server's identity (as presented in the server's Certificate message)", comparing the name the client used to connect (the "reference identity") with the certificate's `subjectAltName` values ([§3.1.3](https://www.rfc-editor.org/rfc/rfc4513#section-3.1.3)). So the client must connect by the name in the certificate (`ldap.example.com`, not an IP address unless the certificate has an IP SAN, a subject alternative name of type IP address), and must trust the CA (certificate authority) that issued it. Settings called `InsecureSkipVerify`, `TLS_REQCERT never` or "ignore certificate errors" turn TLS into encryption to whoever answers, which a man in the middle can be.

### How servers enforce it

- **OpenLDAP** measures each connection's **security strength factor (SSF)**, roughly the effective key size in bits, and `olcSecurity` can require a minimum for simple binds, updates, or everything. A simple bind below the threshold fails with result 13, `confidentialityRequired`.
- **Active Directory** has two settings. **LDAP signing** ("Domain controller: LDAP server signing requirements") rejects SASL binds that do not request signing and "LDAP simple binds that are performed on a clear text (non-SSL/TLS-encrypted) connection" ([Microsoft Learn: LDAP signing](https://learn.microsoft.com/en-us/troubleshoot/windows-server/active-directory/enable-ldap-signing-in-windows-server), read 2026-11-29). **LDAP channel binding** ties a bind over TLS to that TLS session so it cannot be relayed through a man in the middle ([KB4520412](https://support.microsoft.com/en-us/topic/2020-2023-and-2024-ldap-channel-binding-and-ldap-signing-requirements-for-windows-kb4520412-ef185fb8-00f7-167d-744c-f299a66fc00a)). Microsoft's KB says its March 2020 updates "did not change LDAP signing or LDAP channel binding default policies" on new or existing domain controllers (it says the same of its August and October 2023 updates), and lists audit events 2887 and 2888 to find clients that still bind insecurely. For Windows Server 2025, Microsoft says "All new Active Directory deployments require LDAP signing (sealing) by default for all LDAP client communication after a Simple Authentication and Security Layer (SASL) bind" ([What's new in Windows Server 2025](https://learn.microsoft.com/en-us/windows-server/get-started/whats-new-windows-server-2025)).

> [!question] Verify against current documentation
> Microsoft has been tightening LDAP signing and channel-binding defaults release by release. Check the current KB4520412 and the "What's new" page for your Windows Server version before relying on a default.

## Seeing it: binds and what the network sees

The demo starts the shared Example Corp directory ([[01 - What a Directory Is]]) with a throwaway CA and a certificate for `ldap.example.com`, so it serves LDAP on 389 (with StartTLS) and LDAPS on 636. A small Go program, `binds`, runs each kind of bind. A second Go program, `tap`, is an LDAP-aware TCP proxy that runs inside the container and prints what a network observer would see: every LDAP message it can decode, the password if a bind carries one in clear, and whether the service account's password appeared anywhere in the bytes it forwarded. In `strip` mode it plays an attacker who answers StartTLS requests itself with "unavailable".

> [!warning] Toy code
> `tap` is a teaching tool that decodes and prints passwords. Run it only against the local demo directory.

The certificate setup in `run.sh` (keys are created on every run and deleted at the end, never committed):

```bash
# Throwaway CA and server certificate for ldap.example.com, created on every run.
rm -rf tls && mkdir -p tls
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj "/CN=Example Demo CA" \
  -keyout tls/ca.key -out tls/ca.pem 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=ldap.example.com" \
  -keyout tls/server.key -out tls/server.csr 2>/dev/null
openssl x509 -req -in tls/server.csr -CA tls/ca.pem -CAkey tls/ca.key -CAcreateserial -days 1 \
  -extfile <(printf 'subjectAltName=DNS:ldap.example.com\nextendedKeyUsage=serverAuth') -out tls/server.pem 2>/dev/null
```

The container's entrypoint adds `olcTLSCertificateFile`, `olcTLSCertificateKeyFile` and `olcTLSCACertificateFile` to the configuration when certificates are mounted, and starts `slapd` listening on `ldap:///`, `ldaps:///` and `ldapi:///`.

`cmd/binds/main.go` (Go 1.27.4, go-ldap v3.4.15). The `naiveLogin` function is the bug the chapter is about: it treats a successful bind as proof of the password, and it disables go-ldap's empty-password guard the way older libraries and hand-written clients behave by default:

```go
package main

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"os"

	"github.com/go-ldap/ldap/v3"
)

const (
	asha   = "uid=asha,ou=people,dc=example,dc=com"
	svc    = "cn=svc-app,ou=services,dc=example,dc=com"
	svcPw  = "svc-app-secret"
	people = "ou=people,dc=example,dc=com"
)

func code(err error) string {
	if err == nil {
		return "0 success"
	}
	var le *ldap.Error
	if errors.As(err, &le) && le.ResultCode < 200 {
		return fmt.Sprintf("%d %s", le.ResultCode, ldap.LDAPResultCodeMap[le.ResultCode])
	}
	return "client error: " + err.Error()
}

func dial(url string) *ldap.Conn {
	c, err := ldap.DialURL(url)
	if err != nil {
		fmt.Println("dial:", err)
		os.Exit(1)
	}
	return c
}

func whoami(c *ldap.Conn) string {
	w, err := c.WhoAmI(nil)
	if err != nil {
		return code(err)
	}
	return fmt.Sprintf("%q", w.AuthzID)
}

// naiveLogin is the classic bug: "the bind succeeded, so the password was right".
func naiveLogin(url, user, password string) string {
	c := dial(url)
	defer c.Close()
	_, err := c.SimpleBind(&ldap.SimpleBindRequest{Username: "uid=" + user + "," + people, Password: password, AllowEmptyPassword: true})
	if err != nil {
		return "REJECTED (" + code(err) + ")"
	}
	return "ACCEPTED as " + user + ", server says whoami=" + whoami(c)
}

func tlsConfig(caFile, serverName string) *tls.Config {
	cfg := &tls.Config{ServerName: serverName, MinVersion: tls.VersionTLS12}
	if caFile != "" {
		pem, _ := os.ReadFile(caFile)
		pool := x509.NewCertPool()
		pool.AppendCertsFromPEM(pem)
		cfg.RootCAs = pool
	}
	return cfg
}

func main() {
	url := os.Args[2]
	switch os.Args[1] {
	case "anonymous":
		c := dial(url)
		fmt.Println("anonymous bind:", code(c.UnauthenticatedBind("")), " whoami:", whoami(c))
		_, err := c.Search(ldap.NewSearchRequest(people, ldap.ScopeSingleLevel, 0, 0, 0, false, "(uid=asha)", []string{"cn"}, nil))
		fmt.Println("anonymous search for asha:", code(err))
	case "empty-password":
		c := dial(url)
		fmt.Println("Bind(asha, \"\") with go-ldap defaults:", code(c.Bind(asha, "")))
		fmt.Println("UnauthenticatedBind(asha):", code(c.UnauthenticatedBind(asha)))
		fmt.Println("naive login asha with empty password:", naiveLogin(url, "asha", ""))
		fmt.Println("naive login asha with wrong password:", naiveLogin(url, "asha", "wrong"))
		fmt.Println("naive login asha with right password:", naiveLogin(url, "asha", "asha-secret"))
	case "plain":
		c := dial(url)
		fmt.Println("simple bind as svc-app over plain LDAP:", code(c.Bind(svc, svcPw)))
		c.Close()
	case "starttls":
		c := dial(url)
		fmt.Println("StartTLS:", code(c.StartTLS(tlsConfig(os.Args[3], "ldap.example.com"))))
		fmt.Println("simple bind as svc-app after StartTLS:", code(c.Bind(svc, svcPw)))
		c.Close()
	case "ldaps":
		ca := os.Args[3]
		for _, t := range []struct {
			label string
			cfg   *tls.Config
		}{
			{"trusted CA, no ServerName (host is 127.0.0.1)", tlsConfig(ca, "")},
			{"system roots only, ServerName ldap.example.com", tlsConfig("", "ldap.example.com")},
			{"trusted CA, ServerName ldap.example.com", tlsConfig(ca, "ldap.example.com")},
			{"InsecureSkipVerify", &tls.Config{InsecureSkipVerify: true}},
		} {
			c, err := ldap.DialURL(url, ldap.DialWithTLSConfig(t.cfg))
			if err != nil {
				fmt.Printf("%-50s -> %v\n", t.label, err)
				continue
			}
			state, _ := c.TLSConnectionState()
			fmt.Printf("%-50s -> connected, %s, bind: %s\n", t.label, tls.VersionName(state.Version), code(c.Bind(svc, svcPw)))
			c.Close()
		}
	}
}
```

`cmd/tap/main.go` (Go 1.27.4, `github.com/go-asn1-ber/asn1-ber` v1.5.8 to decode the BER-encoded LDAP messages):

```go
// tap is a tiny LDAP-aware TCP proxy that shows what a network observer sees.
package main

import (
	"bufio"
	"bytes"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"sync/atomic"

	ber "github.com/go-asn1-ber/asn1-ber"
)

const startTLSOID = "1.3.6.1.4.1.1466.20037"

var (
	listen = flag.String("listen", ":1389", "listen address")
	target = flag.String("target", "localhost:389", "LDAP server")
	mode   = flag.String("mode", "log", "log | strip | raw")
	needle = flag.String("needle", "", "report whether this string crosses the wire in clear")
	connID atomic.Int32
)

var opNames = map[ber.Tag]string{0: "BindRequest", 1: "BindResponse", 2: "UnbindRequest", 3: "SearchRequest",
	4: "SearchResultEntry", 5: "SearchResultDone", 23: "ExtendedRequest", 24: "ExtendedResponse"}

func describe(p *ber.Packet) string {
	if len(p.Children) < 2 {
		return "?"
	}
	op := p.Children[1]
	s := fmt.Sprintf("msg %v %s", p.Children[0].Value, opNames[op.Tag])
	switch op.Tag {
	case 0:
		if len(op.Children) == 3 && op.Children[2].Tag == 0 {
			s += fmt.Sprintf(" name=%q simple password=%q", op.Children[1].Value, op.Children[2].Data.String())
		}
	case 1, 5, 24:
		s += fmt.Sprintf(" resultCode=%v", op.Children[0].Value)
	case 23:
		s += fmt.Sprintf(" name=%s", op.Children[0].Data.String())
	}
	return s
}

func isStartTLS(p *ber.Packet) bool {
	return len(p.Children) > 1 && p.Children[1].Tag == 23 && p.Children[1].Children[0].Data.String() == startTLSOID
}

func refuse(p *ber.Packet) []byte {
	resp := ber.Encode(ber.ClassUniversal, ber.TypeConstructed, ber.TagSequence, nil, "LDAPMessage")
	resp.AppendChild(ber.NewInteger(ber.ClassUniversal, ber.TypePrimitive, ber.TagInteger, p.Children[0].Value, "messageID"))
	ext := ber.Encode(ber.ClassApplication, ber.TypeConstructed, 24, nil, "ExtendedResponse")
	ext.AppendChild(ber.NewInteger(ber.ClassUniversal, ber.TypePrimitive, ber.TagEnumerated, 52, "resultCode unavailable"))
	ext.AppendChild(ber.NewString(ber.ClassUniversal, ber.TypePrimitive, ber.TagOctetString, "", "matchedDN"))
	ext.AppendChild(ber.NewString(ber.ClassUniversal, ber.TypePrimitive, ber.TagOctetString, "", "diagnosticMessage"))
	resp.AppendChild(ext)
	return resp.Bytes()
}

type counter struct {
	seen bool
	n    int64
}

func (c *counter) Write(b []byte) (int, error) {
	if *needle != "" && bytes.Contains(b, []byte(*needle)) {
		c.seen = true
	}
	c.n += int64(len(b))
	return len(b), nil
}

func handle(client net.Conn, id int32) {
	defer client.Close()
	server, err := net.Dial("tcp", *target)
	if err != nil {
		log.Print(err)
		return
	}
	defer server.Close()
	say := func(f string, a ...any) { fmt.Printf("[tap %d] "+f+"\n", append([]any{id}, a...)...) }
	up := &counter{}
	upW := io.MultiWriter(server, up)
	defer func() {
		if *needle != "" {
			say("needle %q seen in client->server bytes: %v (%d bytes forwarded)", *needle, up.seen, up.n)
		}
	}()

	if *mode == "raw" {
		head := make([]byte, 3)
		if _, err := io.ReadFull(client, head); err != nil {
			return
		}
		say("first bytes from client: % x (0x16 = TLS handshake record)", head)
		upW.Write(head)
		go io.Copy(client, server)
		io.Copy(upW, client)
		return
	}

	cr, sr := bufio.NewReader(client), bufio.NewReader(server)
	tlsStarted := make(chan bool, 1)
	go func() {
		for {
			p, err := ber.ReadPacket(sr)
			if err != nil {
				return
			}
			say("server -> client: %s", describe(p))
			client.Write(p.Bytes())
			if len(p.Children) > 1 && p.Children[1].Tag == 24 {
				ok := p.Children[1].Children[0].Value == int64(0)
				tlsStarted <- ok
				if ok {
					io.Copy(client, sr)
					return
				}
			}
		}
	}()
	for {
		p, err := ber.ReadPacket(cr)
		if err != nil {
			return
		}
		if isStartTLS(p) && *mode == "strip" {
			say("client -> server: %s  [dropped; answering 'unavailable' ourselves]", describe(p))
			client.Write(refuse(p))
			continue
		}
		say("client -> server: %s", describe(p))
		upW.Write(p.Bytes())
		if isStartTLS(p) && <-tlsStarted {
			say("TLS handshake starts; from here on the tap sees only ciphertext")
			io.Copy(upW, cr)
			return
		}
	}
}

func main() {
	flag.Parse()
	l, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	for {
		c, err := l.Accept()
		if err != nil {
			log.Fatal(err)
		}
		go handle(c, connID.Add(1))
	}
}
```

The rest of `run.sh` (after the certificate step): it starts the container with three extra published ports for the taps (`20732` plain tap, `20733` stripping tap, `20737` LDAPS tap), copies the statically built `tap` binary in, starts it three times, and runs each scenario. `setcfg` applies a `cn=config` change through the local socket:

```bash
ldap_build || exit 1
LDAP_EXTRA_ARGS="-p 127.0.0.1:20732:1389 -p 127.0.0.1:20733:1390 -p 127.0.0.1:20737:1636" \
  ldap_start $NAME $PORT $SPORT "$PWD/tls" || exit 1
CGO_ENABLED=0 go build -o bin/tap ./cmd/tap && go build -o bin/binds ./cmd/binds || exit 1
$DOCKER cp bin/tap $NAME:/usr/local/bin/tap >/dev/null
$DOCKER exec -d $NAME sh -c 'tap -listen :1389 -target localhost:389 -mode log   -needle svc-app-secret > /tmp/tap-log.txt' >/dev/null
$DOCKER exec -d $NAME sh -c 'tap -listen :1390 -target localhost:389 -mode strip -needle svc-app-secret > /tmp/tap-strip.txt' >/dev/null
$DOCKER exec -d $NAME sh -c 'tap -listen :1636 -target localhost:636 -mode raw   -needle svc-app-secret > /tmp/tap-raw.txt' >/dev/null
# ... (in run.sh: a short sleep and the helpers tap_log, which prints the new lines of one tap's log, and setcfg, which pipes LDIF into ldapmodify -Y EXTERNAL -H ldapi:///)

echo "== 1. With a certificate configured, the root DSE advertises StartTLS"
lx $NAME ldapsearch -x -H ldap://localhost -LLL -s base -b "" supportedExtension | grep 20037
echo "== 2. Anonymous bind"
./bin/binds anonymous "ldap://127.0.0.1:$PORT"
echo "== 3. Empty password, server defaults"
./bin/binds empty-password "ldap://127.0.0.1:$PORT"
echo "== 3b. Empty password after 'olcAllows: bind_anon_dn'"
setcfg 'dn: cn=config\nchangetype: modify\nadd: olcAllows\nolcAllows: bind_anon_dn\n'
./bin/binds empty-password "ldap://127.0.0.1:$PORT"
setcfg 'dn: cn=config\nchangetype: modify\ndelete: olcAllows\n'
echo "== 4. What a network tap sees: simple bind over plain LDAP"
./bin/binds plain "ldap://127.0.0.1:20732"; tap_log log
echo "== 4b. What a network tap sees: StartTLS, then bind"
./bin/binds starttls "ldap://127.0.0.1:20732" tls/ca.pem; tap_log log
echo "== 4c. What a network tap sees: LDAPS (port 636)"
./bin/binds ldaps "ldaps://127.0.0.1:20737" tls/ca.pem; tap_log raw
echo "== 5. StartTLS stripping: the tap answers StartTLS with 'unavailable' itself"
echo "-- ldapsearch -Z (try StartTLS, continue without it)"
lx $NAME ldapsearch -x -Z -H ldap://localhost:1390 -LLL -D "$SVC_DN" -w svc-app-secret -b ou=people,dc=example,dc=com "(uid=asha)" cn 2>&1
echo "-- ldapsearch -ZZ (StartTLS required)"
lx $NAME ldapsearch -x -ZZ -H ldap://localhost:1390 -LLL -D "$SVC_DN" -w svc-app-secret -b ou=people,dc=example,dc=com "(uid=asha)" cn 2>&1
tap_log strip
echo "== 6. Server requires TLS for simple binds: olcSecurity simple_bind=128"
setcfg 'dn: cn=config\nchangetype: modify\nadd: olcSecurity\nolcSecurity: simple_bind=128\n'
./bin/binds plain "ldap://127.0.0.1:$PORT"
./bin/binds starttls "ldap://127.0.0.1:$PORT" tls/ca.pem
echo "== 7. SASL EXTERNAL over the local socket (ldapi)"
lx $NAME ldapwhoami -Q -Y EXTERNAL -H ldapi:///
echo "== 8. slapd's view of the svc-app binds (security strength factors)"
$DOCKER logs $NAME 2>&1 | grep -E 'BIND dn="cn=svc-app.*mech=|starttls|err=13' | sed -E 's/^[0-9a-f.]+ 0x[0-9a-f]+ //; s/conn=[0-9]+ (fd=[0-9]+ )?//'
ldap_stop $NAME
rm -rf tls
```

Output (OpenLDAP 2.6.10+dfsg-1 with OpenSSL-backed TLS from Debian trixie, Go 1.27.4, go-ldap v3.4.15, captured 2026-11-29; a second run with a freshly generated CA produced identical output apart from the byte counts of TLS connections and the timing fields):

```text
== 1. With a certificate configured, the root DSE advertises StartTLS
supportedExtension: 1.3.6.1.4.1.1466.20037
== 2. Anonymous bind
anonymous bind: 0 success  whoami: ""
anonymous search for asha: 32 No Such Object
== 3. Empty password, server defaults
Bind(asha, "") with go-ldap defaults: client error: LDAP Result Code 206 "Empty password not allowed by the client": ldap: empty password not allowed by the client
UnauthenticatedBind(asha): 53 Unwilling To Perform
naive login asha with empty password: REJECTED (53 Unwilling To Perform)
naive login asha with wrong password: REJECTED (49 Invalid Credentials)
naive login asha with right password: ACCEPTED as asha, server says whoami="dn:uid=asha,ou=people,dc=example,dc=com"
== 3b. Empty password after 'olcAllows: bind_anon_dn'
Bind(asha, "") with go-ldap defaults: client error: LDAP Result Code 206 "Empty password not allowed by the client": ldap: empty password not allowed by the client
UnauthenticatedBind(asha): 0 success
naive login asha with empty password: ACCEPTED as asha, server says whoami=""
naive login asha with wrong password: REJECTED (49 Invalid Credentials)
naive login asha with right password: ACCEPTED as asha, server says whoami="dn:uid=asha,ou=people,dc=example,dc=com"
== 4. What a network tap sees: simple bind over plain LDAP
simple bind as svc-app over plain LDAP: 0 success
[tap 1] client -> server: msg 1 BindRequest name="cn=svc-app,ou=services,dc=example,dc=com" simple password="svc-app-secret"
[tap 1] server -> client: msg 1 BindResponse resultCode=0
[tap 1] needle "svc-app-secret" seen in client->server bytes: true (68 bytes forwarded)
== 4b. What a network tap sees: StartTLS, then bind
StartTLS: 0 success
simple bind as svc-app after StartTLS: 0 success
[tap 2] client -> server: msg 1 ExtendedRequest name=1.3.6.1.4.1.1466.20037
[tap 2] server -> client: msg 1 ExtendedResponse resultCode=0
[tap 2] TLS handshake starts; from here on the tap sees only ciphertext
[tap 2] needle "svc-app-secret" seen in client->server bytes: false (1739 bytes forwarded)
== 4c. What a network tap sees: LDAPS (port 636)
trusted CA, no ServerName (host is 127.0.0.1)      -> LDAP Result Code 200 "Network Error": tls: failed to verify certificate: x509: cannot validate certificate for 127.0.0.1 because it doesn't contain any IP SANs
system roots only, ServerName ldap.example.com     -> LDAP Result Code 200 "Network Error": tls: failed to verify certificate: x509: certificate signed by unknown authority
trusted CA, ServerName ldap.example.com            -> connected, TLS 1.3, bind: 0 success
InsecureSkipVerify                                 -> connected, TLS 1.3, bind: 0 success
[tap 1] first bytes from client: 16 03 01 (0x16 = TLS handshake record)
[tap 1] needle "svc-app-secret" seen in client->server bytes: false (1519 bytes forwarded)
[tap 2] first bytes from client: 16 03 01 (0x16 = TLS handshake record)
[tap 2] needle "svc-app-secret" seen in client->server bytes: false (1544 bytes forwarded)
[tap 3] first bytes from client: 16 03 01 (0x16 = TLS handshake record)
[tap 3] needle "svc-app-secret" seen in client->server bytes: false (1708 bytes forwarded)
[tap 4] first bytes from client: 16 03 01 (0x16 = TLS handshake record)
[tap 4] needle "svc-app-secret" seen in client->server bytes: false (1683 bytes forwarded)
== 5. StartTLS stripping: the tap answers StartTLS with 'unavailable' itself
-- ldapsearch -Z (try StartTLS, continue without it)
ldap_start_tls: Server is unavailable (52)
dn: uid=asha,ou=people,dc=example,dc=com
cn: Asha Rao

-- ldapsearch -ZZ (StartTLS required)
ldap_start_tls: Server is unavailable (52)
[tap 1] client -> server: msg 1 ExtendedRequest name=1.3.6.1.4.1.1466.20037  [dropped; answering 'unavailable' ourselves]
[tap 1] client -> server: msg 2 BindRequest name="cn=svc-app,ou=services,dc=example,dc=com" simple password="svc-app-secret"
[tap 1] server -> client: msg 2 BindResponse resultCode=0
[tap 1] client -> server: msg 3 SearchRequest
[tap 1] server -> client: msg 3 SearchResultEntry
[tap 1] server -> client: msg 3 SearchResultDone resultCode=0
[tap 1] client -> server: msg 4 UnbindRequest
[tap 1] needle "svc-app-secret" seen in client->server bytes: true (145 bytes forwarded)
[tap 2] client -> server: msg 1 ExtendedRequest name=1.3.6.1.4.1.1466.20037  [dropped; answering 'unavailable' ourselves]
[tap 2] client -> server: msg 2 UnbindRequest
[tap 2] needle "svc-app-secret" seen in client->server bytes: false (7 bytes forwarded)
== 6. Server requires TLS for simple binds: olcSecurity simple_bind=128
simple bind as svc-app over plain LDAP: 13 Confidentiality Required
StartTLS: 0 success
simple bind as svc-app after StartTLS: 0 success
== 7. SASL EXTERNAL over the local socket (ldapi)
dn:gidNumber=0+uidNumber=0,cn=peercred,cn=external,cn=auth
== 8. slapd's view of the svc-app binds (security strength factors)
op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
op=1 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=256
op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=256
op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=256
op=0 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=0
op=0 RESULT tag=97 err=13 qtime=0.000010 etime=0.000095 text=confidentiality required
op=1 BIND dn="cn=svc-app,ou=services,dc=example,dc=com" mech=SIMPLE bind_ssf=0 ssf=256
```

### Reading the output

**Section 2, anonymous.** The anonymous bind succeeded and "Who am I?" returned an empty identity. The search for Asha returned 32, `noSuchObject`: the demo's access rules give anonymous users nothing below the root DSE, and a server hides what you may not see rather than saying "forbidden". Many real directories allow anonymous reads of the whole tree; check yours with exactly this test.

**Section 3, empty passwords with server defaults.** go-ldap's `Bind` refused on the client side with its own code 206, because the library implements RFC 4513's advice to disallow empty passwords. The explicit `UnauthenticatedBind` reached the server, and OpenLDAP refused it with 53, `unwillingToPerform`, as RFC 4513 says servers should by default. The naive login therefore rejected the empty password, but only because the server's default saved it.

**Section 3b, the bypass.** With `olcAllows: bind_anon_dn` (OpenLDAP's switch to permit unauthenticated binds), the same naive login printed **ACCEPTED as asha** with an empty password. The server's own answer to "Who am I?" shows what really happened: `""`, the anonymous identity. The application's conclusion was wrong, not the server. The fix is one line in the application: reject an empty password before binding, and if possible confirm the identity with "Who am I?" after the bind. Never depend on the server's default to cover for the client.

**Section 4, plain LDAP.** The tap decoded the bind request and printed the service account's password, and the needle check confirms it crossed the wire. Anyone with a packet capture of port 389 has every password your applications and users send.

**Section 4b, StartTLS.** The tap saw only the StartTLS request and the server's success response, both in clear (they contain no secrets), then the TLS handshake. The bind happened inside TLS, and the password never appeared in the forwarded bytes.

**Section 4c, LDAPS and certificate checks.** The first byte of every LDAPS connection was `0x16`, a TLS handshake record: LDAP never appears in clear. The four client configurations show the identity check in practice:
- Connecting to `127.0.0.1` without telling the client the expected name failed, because the certificate is for `ldap.example.com` and has no IP SAN.
- Using only the system's trusted roots failed with "certificate signed by unknown authority", because the demo CA is private. Real directories usually use an internal CA too, so clients need its certificate.
- The trusted CA plus the right `ServerName` succeeded with TLS 1.3.
- `InsecureSkipVerify` also succeeded, and that is the problem: it would succeed just as happily against a man in the middle presenting its own certificate.

**Section 5, StartTLS stripping.** The stripping tap dropped the StartTLS request and answered "unavailable" itself. `ldapsearch -Z` printed the error and **carried on in plain text**: the tap then decoded the bind and the service account's password. `ldapsearch -ZZ` treated the failure as fatal and sent only an unbind. This is RFC 4513's warning in action. A client that "tries" StartTLS is protected only from passive observers, never from an active attacker. Configure clients to require it (in OpenLDAP's client library, `-ZZ` or `TLS_REQCERT demand` together with mandatory StartTLS), or use LDAPS.

**Section 6, the server enforcing TLS.** After `olcSecurity: simple_bind=128`, a plain-text simple bind failed with 13, `confidentialityRequired`, while the same bind after StartTLS succeeded. Server-side enforcement turns a client misconfiguration into a visible error instead of a silent leak. One honest caveat: the password was still *sent* in the refused plain-text bind; the server can only refuse it after it has crossed the network. Enforcement stops the habit; it does not protect the first attempt.

**Section 7, SASL EXTERNAL.** On the local socket, the server identified the client by its operating-system user (`uidNumber=0`, root in the container) without any password. The demo's configuration grants that identity `manage` rights on `cn=config`, which is how all the configuration changes above were applied. TLS client certificates give remote clients the same password-less property.

**Section 8, the server's view.** Each svc-app bind is logged with its `ssf`: 0 for plain text (including the stripped connection), 256 for the TLS 1.3 connections (the key size of the negotiated cipher). `bind_ssf=0` means the bind mechanism itself added no security, which is always true for simple binds; the protection came from TLS. Searching server logs for `ssf=0` binds is the OpenLDAP equivalent of Active Directory's event 2887.

## How it looks in Ory

Ory components never bind to a directory, but two of the lessons apply directly when you connect a directory to Kratos:

- **Kratos's password migration hook** ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) sends a user's identifier and plain-text password to a webhook you write, which typically checks it by binding to LDAP. That webhook is exactly the "bind as the user" client in this chapter: it must reject empty passwords, escape the identifier, use LDAPS or required StartTLS with certificate verification, and return `{"status": "password_match"}` only after a real name/password bind. Kratos's side of the contract (`selfservice/hook/password_migration_hook.go` in v26.2.0) accepts only an HTTP 200 with that exact status as a match, and treats 403 as invalid credentials.
- **Federation through an IdP** (identity provider, [[Lab 14 - LDAP with OpenLDAP]]) moves the LDAP bind into Keycloak or Dex. Their LDAP connection settings (StartTLS, trusted CA, "skip verify") deserve the same review as your own code.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Anyone can log in with an empty password | Unauthenticated bind accepted by the server and treated as success by the application |
| Logins work but searches afterwards return wrong or no data | A pooled connection is still bound as the last user who logged in |
| `x509: cannot validate certificate for 10.0.0.5 because it doesn't contain any IP SANs` | Connecting by IP address to a certificate issued for a DNS name |
| `certificate signed by unknown authority` | The client does not trust the directory's internal CA |
| TLS "works" only with verification disabled | Wrong CA or wrong hostname; fixing verification is the job, not disabling it |
| Passwords visible in captures despite "StartTLS enabled" | Opportunistic StartTLS that falls back to plain text, or StartTLS stripped by an attacker |
| Result 13 `confidentialityRequired` | The server requires TLS for this operation; the client is on plain LDAP |
| Result 8 `strongerAuthRequired` from a Samba domain controller ([[06 - Active Directory for IAM Engineers]]), or a rejected bind from Active Directory with LDAP signing required | The server requires transport encryption or signing; use LDAPS, StartTLS or a signing SASL bind |
| Result 49 for a user whose password is correct | Wrong DN (search returned a different entry), account locked by password policy, or expired password ([[08 - LDAP Injection and Directory Security]]) |

## Debugging

- **Test the TLS layer alone:** `openssl s_client -connect ldap.example.com:636 -servername ldap.example.com -verify_return_error -CAfile ca.pem` for LDAPS, or add `-starttls ldap` with port 389. Read the certificate's SAN and the verification result.
- **Test with a CLI that refuses to downgrade:** `ldapwhoami -x -ZZ -H ldap://ldap.example.com -D <dn> -W`. If `-ZZ` fails, your application's "StartTLS" is probably not happening either.
- **Check the identity after binding:** `ldapwhoami` or the "Who am I?" operation shows the authorization identity the server actually assigned. An empty result after a bind with a DN means anonymous.
- **Look at the server's view:** OpenLDAP logs `ssf=` per connection; Active Directory logs events 2887 and 2888 for insecure binds when diagnostic logging is enabled.
- **Never debug with `InsecureSkipVerify` left on.** Write down the exact error, fix the CA or the hostname, then remove it.

## When to use which bind and transport

| Situation | Choice |
|---|---|
| Application reading the directory | Service account, name/password bind over LDAPS or required StartTLS, verified certificate; or SASL EXTERNAL with a client certificate |
| Checking a user's password | Search with the service account, then name/password bind as the user on a separate connection, after rejecting empty passwords |
| Linux hosts in an AD domain | SASL GSSAPI (Kerberos) through SSSD |
| Local administration on the server | SASL EXTERNAL over `ldapi://` |
| A client that cannot verify certificates | Fix the client. If impossible, isolate the network path; do not call it "TLS" |
| LDAPS versus StartTLS | Either, if the client *requires* TLS and verifies the certificate. LDAPS is harder to misconfigure into plain text |

## Key takeaways

- A bind sets the connection's identity. A DN with an empty password is the *unauthenticated* mechanism and yields an anonymous session; treating its success as a login is a classic authentication bypass.
- Reject empty passwords in the application, whatever the server does by default.
- Simple binds send the password in clear unless TLS protects the connection. SASL EXTERNAL and GSSAPI avoid sending passwords at all.
- LDAPS (636) starts with TLS; StartTLS (389) upgrades. Both are fine if the client requires TLS and verifies the certificate's name and CA.
- Opportunistic StartTLS is defeated by an active attacker who answers "unavailable". Require it.
- Servers can enforce TLS: OpenLDAP with `olcSecurity` (result 13), Active Directory with LDAP signing and channel binding.
- After binding as a user, do not reuse that connection for service-account work.

## Common misconceptions

- **"Bind success means the password is correct."** Not for the unauthenticated mechanism, and RFC 4513 says so explicitly.
- **"We use StartTLS, so we're encrypted."** Only if the client refuses to continue when StartTLS fails, and verifies the certificate.
- **"Disabling certificate verification still gives us encryption."** It gives you encryption to whoever answered, which may be the attacker.
- **"LDAPS is deprecated and StartTLS is the standard."** StartTLS is the one the RFCs define; LDAPS is a registered, universally supported convention. Neither is insecure when configured correctly.
- **"The server requires TLS, so passwords never cross in clear."** A misconfigured client still sends the password before the server refuses it.

## Self-check questions

1. What are the three simple bind mechanisms, and which fields distinguish them?
2. In section 3b, the naive login printed "ACCEPTED as asha" with an empty password. What identity did the server actually assign, and what one-line change fixes the application?
3. What did the tap see in sections 4, 4b and 4c, and why?
4. Why did `ldapsearch -Z` leak the password in section 5 while `-ZZ` did not?
5. Give two reasons the first LDAPS attempt in section 4c failed or might fail in production, and the correct fixes.
6. Why should a connection that was just used to bind as a user not go back into a shared pool?

> [!success]- Answers
> 1. Anonymous (empty name, empty password), unauthenticated (a DN, empty password) and name/password (a DN, non-empty password). The first two both yield an anonymous session.
> 2. The anonymous identity: "Who am I?" returned `""`. The application must reject an empty password before binding (and can confirm the identity with "Who am I?" after binding).
> 3. Plain LDAP: the decoded bind request with the password. StartTLS: only the StartTLS request and response, then ciphertext. LDAPS: a TLS handshake from the first byte (`0x16`), never LDAP. TLS encrypts everything after the handshake starts.
> 4. `-Z` treats a failed StartTLS as a warning and continues on the unencrypted connection, so the attacker's fake "unavailable" response downgraded it. `-ZZ` treats it as fatal and stops before binding.
> 5. Connecting by IP address to a certificate issued for a DNS name (fix: connect by the certificate's name, or issue a certificate with an IP SAN), and not trusting the private CA (fix: install the internal CA certificate in the client's trust store). Disabling verification is not a fix.
> 6. A bind changes the connection's authorization identity. Later operations on that connection run as the user, with the user's permissions, until another bind; a shared pool would hand that identity to unrelated requests.

## Exercises

1. Change `naiveLogin` so it rejects empty passwords and verifies the bound identity with `WhoAmI`, then rerun section 3b and confirm the bypass is gone even with `bind_anon_dn` enabled.
2. Use `openssl s_client -starttls ldap -connect 127.0.0.1:20731 -servername ldap.example.com -CAfile tls/ca.pem` while the demo is running (comment out the `rm -rf tls` line first) and read the negotiated protocol and certificate chain.
3. Configure OpenLDAP to require client certificates (`olcTLSVerifyClient: demand`), issue a client certificate from the demo CA, and bind with SASL EXTERNAL over LDAPS. Use `olcAuthzRegexp` to map the certificate subject to `cn=svc-app,ou=services,dc=example,dc=com` and check the result with `ldapwhoami`.
4. Add a `strip` scenario for the Go client: call `StartTLS`, and if it fails, abort before binding. Show that the tap then never sees the password.

## What changed in your mental model?

Before: binding is "logging in to LDAP", and enabling TLS is a checkbox. After: a bind sets a connection's authorization identity, and one of the three simple mechanisms authenticates nothing. Passwords in simple binds are only as safe as the transport, TLS only helps if the client verifies the server and refuses to downgrade, and servers can and should enforce TLS so that client mistakes become visible errors.

## Can you explain this to a teammate?

A teammate says "our LDAP login uses StartTLS and we set `InsecureSkipVerify` because the cert is internal; it's encrypted, so we're fine". Using sections 4c and 5 of the demo output, explain in two minutes what an attacker on the network path can still do, and what the two fixes are.

## Red-team this design

> A VPN appliance authenticates users against `ldap://dc1.example.com:389`. It is configured to "use StartTLS if available" and to "accept any certificate" because the domain controller uses an internal CA. It binds as `uid=<username>,ou=people,dc=example,dc=com` with the password the user typed, and grants access when the bind returns success. Its service account for group lookups is a domain administrator, and it reuses one long-lived connection for all logins and group searches.

What can go wrong?

> [!success]- Discussion
> - **Empty password bypass:** a user who submits an empty password triggers an unauthenticated bind; if the server allows it, the appliance grants access as any user it names.
> - **StartTLS stripping:** "if available" means an attacker on the path can answer "unavailable" and collect every user's password in clear.
> - **No certificate verification:** even when TLS happens, a man in the middle can present its own certificate.
> - **Domain administrator service account:** a compromise of the appliance (or its configuration backup) is a compromise of the domain. Use a read-only account limited to the needed attributes.
> - **One shared connection:** after a user bind, group lookups run as that user (or fail), and concurrent logins interfere with each other.
> - **Username built into a DN:** usernames with special characters break the DN or allow DN injection; search then bind instead ([[08 - LDAP Injection and Directory Security]]).
> - Better: LDAPS with the internal CA installed, reject empty passwords, search-then-bind on a separate connection, a least-privilege service account, and ideally RADIUS (Remote Authentication Dial-In User Service) or SAML/OIDC (Security Assertion Markup Language, OpenID Connect) through an IdP instead of raw LDAP.

## Common interview and system-design question

*"How do you securely authenticate users against LDAP from an application?"* A strong answer: LDAPS or required StartTLS with full certificate verification against the internal CA; a least-privilege service account to search for the user with an escaped, exact filter (exactly one result); reject empty passwords; bind as the found DN with the user's password on a separate connection; map result 49 to a generic "invalid credentials" without revealing whether the user exists; respect password-policy controls; never log passwords; and rate-limit attempts. Strong candidates explain the unauthenticated-bind pitfall from RFC 4513, StartTLS downgrade, connection identity after rebinding, and argue that federation through an IdP is better whenever the application can speak OIDC or SAML.

## What to build next

Turn `naiveLogin` into a correct `Authenticate(username, password)` package: required StartTLS with a pinned CA, empty-password rejection, escaped search with a size limit of 2, bind on a fresh connection, `WhoAmI` confirmation, and distinct errors for "not found", "wrong password" and "directory unavailable" (logged, not shown to the user). Write table-driven tests against the demo directory. You will reuse it as the core of a Kratos password migration hook in [[09 - Sync vs Federation vs Authenticating Against LDAP]]. Next, read [[05 - Groups and Membership]].

**Next:** [[05 - Groups and Membership]]
