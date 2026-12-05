#iam-ory #ops #polis

# Reading SAML messages

> [!abstract] What you will learn
> - Where SAML messages sit in a browser capture for each binding (query string, form body, or only a reference), and the exact decoding steps for each.
> - Why a captured `SAMLResponse` is a credential, and how to read one without pasting it into a website, including decrypting an encrypted assertion with the service provider's key on your own machine.
> - A reading order for a response: status first, then the request it answers, who signed it with which certificate, where it was addressed, for whom, and for how long.
> - A small offline reader, `samlread.py`, run against five real Keycloak logins captured in Chrome: a success, a bookmarked IdP login page, a passive login check that the IdP refused, a signing key rotated too early, and a service provider the IdP never heard of.
> - Why the service provider's error message is often the least useful clue, and which other log (the IdP's, or the message itself) holds the real reason.
> - Where SAML messages surface in the Ory stack: between the customer's IdP and Ory Polis, and inside Polis's stored SSO traces.

## The problem

SAML (Security Assertion Markup Language) logins fail with messages like "Forbidden", "Invalid Request" or "signature validation failed". The service provider (SP, the application) and the identity provider (IdP, the login server) each know part of the story, and the user sees neither. The part both sides agree on is the messages: an `AuthnRequest` from the SP and a `Response` from the IdP, carried through the browser. Read those and most SAML incidents explain themselves.

They are not pleasant to read. A response is XML, base64-encoded, often 10 to 15 KB, sometimes with the interesting part encrypted, and it carries signatures that make it a usable login token for whoever holds it. This chapter is the reading discipline: where to find the messages, how to decode them safely, what to look at in which order, and how to correlate what you read with the logs of both parties. It applies the hop-by-hop method of [[03 - Tracing OAuth and OIDC Redirect Chains]] to SAML. The theory lives in the SAML chapters, especially [[05 - Bindings - Redirect, POST and Artifact]], [[06 - SP-Initiated SSO Annotated]] (the reference capture of a working login) and [[08 - SAML Validation Rules]] (every check an SP must make).

## Where the messages hide

```mermaid
sequenceDiagram
    participant B as Browser (Asha)
    participant SP as app.example.com (SP)
    participant IdP as idp.example.com (IdP)
    B->>SP: GET /hello
    SP-->>B: 302 Location: IdP?SAMLRequest=...&RelayState=...&SigAlg=...&Signature=...
    Note over B,SP: HTTP-Redirect: the request is in the URL, DEFLATE + base64 + URL-encoding
    B->>IdP: GET with SAMLRequest
    IdP-->>B: 200 login page
    B->>IdP: POST username and password
    IdP-->>B: 200 HTML form, hidden fields SAMLResponse and RelayState, submitted by script
    B->>SP: POST /saml/acs with SAMLResponse=...&RelayState=...
    Note over B,SP: HTTP-POST: the response is in the form body, base64 only
```

| Binding | Where to look in DevTools | Encoding | How to decode |
|---|---|---|---|
| HTTP-Redirect | The `Location` header of the SP's `302`, or the query string of the next request (Payload tab, "Query String Parameters") | DEFLATE compression, then base64, then URL-encoding ([saml-bindings-2.0-os §3.4.4.1](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf)) | URL-decode, base64-decode, raw-inflate (no zlib header) |
| HTTP-POST | The form body of the `POST` to the Assertion Consumer Service (ACS, the SP endpoint that receives responses): Payload tab, "Form Data" | Base64 only: "applying the base-64 encoding rules to the XML representation of the message and placing the result in a hidden form control" (§3.5.4) | URL-decode if you copied the raw body, then base64-decode |
| HTTP-Artifact | `SAMLart=` in a URL or form | A 44-byte reference, not a message | Nothing to decode in the browser; the real message goes server to server, so read the SP's and IdP's back-channel logs ([[05 - Bindings - Redirect, POST and Artifact]]) |

Two details trip people up:

- **The redirect signature is not in the XML.** In the Redirect binding, any XML signature is removed before compression ("Any signature on the SAML protocol message, including the `<ds:Signature>` XML element itself, MUST be removed", §3.4.4.1), and a new signature is computed over the query string `SAMLRequest=value&RelayState=value&SigAlg=value`. The decoded XML of a signed `AuthnRequest` therefore shows no `<Signature>`. That is correct, not a sign of an unsigned request.
- **Copy the value, not the page.** Use DevTools with Preserve log on ([[01 - Browser DevTools for Identity]]) and copy the field from the Payload tab. The view source of the IdP's auto-posting page also contains the response, but it is gone once the page submits itself.

## Decoding safely

> [!danger] Production-critical: a captured SAMLResponse is a login token
> A signed response with a bearer assertion logs in whoever presents it, within its validity window: the bearer confirmation method means "the subject of the assertion is the bearer of the assertion" ([saml-profiles-2.0-os §3.3](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)). SPs are required to stop replays ("The service provider MUST ensure that bearer assertions are not replayed", §4.1.4.5), but [[08 - SAML Validation Rules]] showed a widely used library that does not do it by default. Treat a captured response like a session cookie: do not paste it into an online decoder, a chat or a public ticket, and decode it on your own machine. Responses also carry personal data (NameID, email, groups), whether or not anyone can replay them.

By hand, the two decodings are one line each:

```bash
# HTTP-Redirect: URL-decode, base64-decode, raw DEFLATE (wbits -15 = no zlib header)
python3 -c 'import sys,base64,zlib,urllib.parse; print(zlib.decompress(base64.b64decode(urllib.parse.unquote(sys.argv[1])), -15).decode())' "$SAMLREQUEST"
# HTTP-POST: base64 only
printf '%s' "$SAMLRESPONSE" | base64 -d
```

**Encrypted assertions.** If the SP published an encryption key in its metadata, many IdPs encrypt the assertion to it. The response then carries `<EncryptedAssertion>`: the assertion encrypted with a random content key (for example AES-256-GCM, the Advanced Encryption Standard in Galois/Counter Mode), and that key wrapped with RSA-OAEP (RSA encryption with Optimal Asymmetric Encryption Padding) to the SP's certificate, as defined by W3C [XML Encryption 1.1](https://www.w3.org/TR/xmlenc-core1/). Without the SP's private key you can read the envelope (status, issuer, destination, the response signature) but not the subject, conditions or attributes. With the key, decrypt locally, on the SP host or a machine trusted with that key. Never copy the SP's private key to a laptop to debug a ticket; copy the response to where the key already is.

## A reading order

Read a response in the order that classifies the failure fastest:

1. **Which message and which direction.** `AuthnRequest` (SP to IdP), `Response` (IdP to SP), `LogoutRequest` or `LogoutResponse` ([[09 - Single Logout and Its Limits]]). Note the hop it travelled on and the URL it was sent to.
2. **`Status`.** Anything but `urn:oasis:names:tc:SAML:2.0:status:Success` means the IdP refused, and no assertion should follow. The top level says whose fault it is: `Requester` ("an error on the part of the requester") or `Responder` ("an error on the part of the SAML responder or SAML authority"); the nested, second-level code says why ([saml-core-2.0-os §3.2.2.2](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)).
3. **`InResponseTo`.** It must equal the `ID` of an `AuthnRequest` this browser sent to this SP. Absent means unsolicited (IdP-initiated, [[07 - IdP-Initiated SSO and RelayState]]).
4. **Who signed it, with which certificate.** Which element each `<Signature>` covers (its `Reference URI` must point at the element's own `ID`), and whether the certificate in `KeyInfo` is one the SP holds in its copy of the IdP metadata ([[04 - Metadata and Certificates]]).
5. **Where it was addressed.** `Destination` on the response and `Recipient` in the bearer confirmation must equal the ACS URL it was posted to, byte for byte.
6. **For whom.** `Audience` must contain the SP's entity ID, which is the `Issuer` of the request.
7. **For how long.** `IssueInstant`, `Conditions` `NotBefore`/`NotOnOrAfter`, the confirmation `NotOnOrAfter`, against the clock of the SP and the time the browser posted it.
8. **What it says about the user.** NameID and its format, `AuthnStatement` (when and how the user authenticated, `SessionIndex`), attributes ([[03 - Assertions, Subjects, NameID and Conditions]]).

```mermaid
flowchart TD
    A["Login fails"] --> B{"Did a SAMLResponse reach the ACS?"}
    B -->|"no, chain ends on the IdP"| C["IdP refused the request: read the AuthnRequest Issuer, ACS URL, signature and the IdP's own log"]
    B -->|"yes"| D{"Status Success?"}
    D -->|"no"| E["Read the second-level status code and StatusMessage"]
    D -->|"yes"| F{"InResponseTo matches a request this browser sent?"}
    F -->|"no"| G["Lost tracking state: bookmark, other tab or browser, expired cookie, SameSite"]
    F -->|"yes"| H{"Signing certificate in the SP's metadata copy?"}
    H -->|"no"| I["Key rollover or wrong IdP metadata"]
    H -->|"yes"| J{"Destination, Recipient, Audience match?"}
    J -->|"no"| K["SP URL or entity ID configured differently on the two sides, proxy rewriting"]
    J -->|"yes"| L["Times against the SP clock, replay, attribute mapping"]
```

## Seeing it: five logins, read offline

The demo reuses the SAML harness from [[06 - SP-Initiated SSO Annotated]] (`demos/03-protocols/05-00-saml-lab/`: the Keycloak 26.8.2 distribution on OpenJDK 21, a Go SP on `github.com/crewjam/saml` v0.6.3, the realm with Asha, Ravi and Mallory) on this chapter's own ports: Keycloak at `idp.example.com:22700`, the SP at `app.example.com:22710`. Unlike the earlier SAML chapters, it keeps Keycloak's default for an SP that publishes an encryption key: the response is signed and the assertion is encrypted. Logins run in headless Google Chrome 148, recorded into HAR (HTTP Archive) files by `cdp_har.py` from [[01 - Browser DevTools for Identity]]; `har.py` only teaches it Keycloak's login form field name.

`samlread.py` (Python 3.13 standard library, plus the `cryptography` package for decryption) takes a HAR file, a URL or a pasted form value. It lists the page loads with the cookies each sets, decodes each SAML message as its binding requires, decrypts encrypted assertions when given the SP's key, prints the fields from the reading order, and ends with cross-checks between request, response, metadata and capture. It does not verify signatures: that needs exclusive XML canonicalization and is the SP's job ([[02 - XML and XML Signatures for Non-XML People]]). It only reports what each signature claims to cover and whether the certificate it carries appears in the IdP metadata you give it. The cross-checks:

```python
def checks(x, m, ctx, codes, idp, requests, args):
    print("  -- reading checks (the SP must still verify the signatures)")
    out = []
    out.append(("status", "Success" if codes and codes[0] == "Success" else
                f"NOT Success: top level {codes[0] if codes else '?'}, reason {' / '.join(codes[1:]) or 'not given'}"))
    irt = x.get("InResponseTo")
    req = next((r for r in requests if r["id"] == irt), None)
    if not irt:
        out.append(("InResponseTo", "absent: an unsolicited (IdP-initiated) response"))
    elif req and req["issued_here"]:
        out.append(("InResponseTo", f"answers the AuthnRequest in message {req['n']}"))
    elif req:
        out.append(("InResponseTo", f"answers the AuthnRequest in message {req['n']}, but no SP redirect led to that "
                    "request in this capture: it was opened directly (bookmark, old link), so the SP has no record of it"))
    else:
        out.append(("InResponseTo", f"no AuthnRequest with ID {irt[:14]}... in this capture: "
                    "the request was sent from another browser, tab or session"))
    if m["url"]:
        out.append(("Destination", "matches the URL it was posted to" if x.get("Destination") == m["url"]
                    else f"MISMATCH: posted to {m['url']}"))
        if "recipient" in ctx:
            out.append(("Recipient", "matches the URL it was posted to" if ctx["recipient"] == m["url"]
                        else f"MISMATCH: posted to {m['url']}"))
    if m["sent"] is not None:
        out.append(("ACS cookies", "sent: " + ", ".join(m["sent"]) if m["sent"] else
                    "none sent with the POST: an SP that remembers its request in a cookie cannot find it"))
    if idp:
        iss = x.findtext("saml:Issuer", namespaces=NS)
        out.append(("Issuer", "matches the IdP metadata entityID" if iss == idp["entity"] else f"MISMATCH: metadata says {idp['entity']}"))
    if "aud" in ctx:
        sp = req["issuer"] if req else None
        if sp:
            out.append(("Audience", f"contains the requesting SP {sp}" if sp in ctx["aud"] else f"MISMATCH: request came from {sp}"))
    if m["relay"] is not None and req and req["relay"] is not None:
        out.append(("RelayState", "echoed unchanged" if m["relay"] == req["relay"] else "CHANGED between request and response"))
    issued = parse_time(x.get("IssueInstant"))
    if m["when"] and issued:
        d = round((m["when"] - issued).total_seconds() + 0.5)
        t = f"posted about {d} s after IssueInstant (HAR times have 1 s resolution)"
        if "cond" in ctx and ctx["cond"][1]:
            t += f"; Conditions end at {secs(issued, ctx['cond'][1])}"
        if ctx.get("scd_end"):
            t += f", confirmation at {secs(issued, ctx['scd_end'])}"
        out.append(("timing", t))
    for k, v in out:
        row(k, v)
```

The five scenarios:

1. **ok.** Asha signs in. Read once without and once with the SP's key.
2. **bookmark.** Asha saved the IdP login page as a bookmark (the URL carries a `SAMLRequest` the SP generated earlier) and opens it in a fresh browser.
3. **passive.** A silent "is she already logged in?" check from a browser with no IdP session. The demo SP cannot send `IsPassive`, so `passive.py` plays the browser and swaps the SP's request for one with the same `ID`, the same `RelayState` and an SP signature, plus `IsPassive="true"`. The SP's tracking cookie stays valid, so the SP judges the answer as it would a real one. This scenario uses the harness's scripted browser instead of Chrome and passes the messages to `samlread.py` as a URL and a pasted form value, the way you would copy them out of DevTools.
4. **rotated.** Keycloak gets a new signing key that is active at once, while the SP still holds the metadata it loaded at start ([[04 - Metadata and Certificates]] shows the safe rollover).
5. **unregistered.** A second SP, `app2.example.com:22711`, was never registered at Keycloak.

`passive.py`:

```python
import re
import sys
import urllib.parse

import kc
import lab

run = sys.argv[1]
b = lab.Browser(log=lambda s: print("  " + s.replace("\n", "\n  ")))
status, headers, _ = b.request("GET", kc.SP + "/hello")
q = urllib.parse.parse_qs(urllib.parse.urlsplit(headers["Location"]).query)
req_id = re.search(r'ID="([^"]+)"', lab.inflate_redirect(q["SAMLRequest"][0])).group(1)
url = kc.passive_url(f"{run}/sp.key", req_id, q["RelayState"][0])
print(f"  (the script replaces the SP's request {req_id[:14]}... with an IsPassive one carrying the same ID)")
b.messages.clear()
status, body = b.go(url)
open(f"{run}/passive.request-url", "w").write(url)
open(f"{run}/passive.response-value", "w").write(next(m["raw"] for m in b.messages if m["kind"] == "SAMLResponse"))
print(f"  final page: HTTP {status} {body.strip()}")
```

`kc.passive_url` builds the `AuthnRequest`, DEFLATEs and base64-encodes it, and signs `SAMLRequest=...&RelayState=...&SigAlg=...` with the SP's key using RSA-SHA256, exactly as bindings §3.4.4.1 describes. `kc.py` also sets the harness's Keycloak URL to this demo's port and adds the rotated key.

`run.sh`:

```bash
#!/usr/bin/env bash
# Five SAML logins against Keycloak, captured in Chrome (one in a scripted browser), read with samlread.py.
set -u
cd "$(dirname "$0")"
PY=${PYTHON:-python3}
$PY -c 'import cryptography' 2>/dev/null || { echo "needs cryptography: pip install -r requirements.txt, or set PYTHON"; exit 1; }
source ../../03-protocols/05-00-saml-lab/env.sh   # kc_fetch, sp_build, sp_keys, cleanup, KC_HOME
RUN=$PWD/tmp.run
trap 'cleanup; rm -rf "$RUN"' EXIT
rm -rf "$RUN"; mkdir -p "$RUN"
MAP="--map app.example.com --map app2.example.com --map idp.example.com"
ASHA="--fill username=asha --fill password=asha-password-123"

kc_fetch
printf "127.0.0.1 localhost idp.example.com app.example.com app2.example.com\n::1 localhost\n" > "$RUN/hosts"
JDK_JAVA_OPTIONS="-Djdk.net.hosts.file=\"$RUN/hosts\"" KC_BOOTSTRAP_ADMIN_USERNAME=admin KC_BOOTSTRAP_ADMIN_PASSWORD=admin-demo-only \
  "$KC_HOME/bin/kc.sh" start-dev --db=dev-mem --http-host=127.0.0.1 --http-port=22700 --http-management-port=22701 \
  --hostname=http://idp.example.com:22700 --health-enabled=true > "$RUN/keycloak.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 120); do curl -sf http://127.0.0.1:22701/health/ready > /dev/null && break; sleep 1; done
$PY kc.py realm > /dev/null
sp_build; sp_keys
curl -sf http://127.0.0.1:22700/realms/example/protocol/saml/descriptor > "$RUN/idp-metadata.xml"
start_sp() { # name port
  "$RUN/sp" -name "$1" -port "$2" -idp-metadata "$RUN/idp-metadata.xml" -key "$RUN/sp.key" -cert "$RUN/sp.crt" > "$RUN/$1.log" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 1 40); do curl -sf "http://127.0.0.1:$2/saml/metadata" > /dev/null && break; sleep 0.25; done
}
start_sp app 22710
$PY kc.py client http://app.example.com:22710/saml/metadata > /dev/null
read_saml() { $PY samlread.py "$@" --idp-metadata "$RUN/idp-metadata.xml" --sp-key "$RUN/sp.key"; }
declare -A SEEN
take_new() { local n; n=$(wc -l < "$1"); tail -n +$((${SEEN[$1]:-0} + 1)) "$1" | head -n $((n - ${SEEN[$1]:-0})) > "$RUN/new"; SEEN[$1]=$n; }
sp_log() { take_new "$RUN/$1.log"; echo "SP log:"; grep -v listening "$RUN/new" | sed 's/^/  /' | grep . || echo "  (nothing)"; }
idp_log() { take_new "$RUN/keycloak.log"; echo "Keycloak event log:"
  grep -a 'type="' "$RUN/new" | sed -E 's/^[0-9-]+ ([0-9:]+),[0-9]+ +WARN +\[\S+\] +\([^)]*\) /  \1 /;s/, ipAddress="[^"]*"//;s/realmId="[^"]*", //' | grep . || echo "  (no warnings)"; }
take_new "$RUN/keycloak.log"
echo "Keycloak $KC_VERSION, crewjam/saml SP, $(google-chrome --version), Python $($PY -c 'import platform; print(platform.python_version())')"

echo; echo "== 1. ok: Asha signs in; Keycloak signs the response and encrypts the assertion to the SP"
$PY har.py http://app.example.com:22710/hello --har "$RUN/ok.har" $MAP $ASHA 2> /dev/null
echo "-- without the SP's key:"
$PY samlread.py "$RUN/ok.har" | grep -A1 ENCRYPTED
echo "-- with the SP's key and the IdP metadata the SP holds:"
read_saml "$RUN/ok.har"
sp_log app
idp_log

echo; echo "== 2. bookmark: Asha opens a saved IdP login URL in a fresh browser"
URL=$(curl -s -o /dev/null -w '%{redirect_url}' http://127.0.0.1:22710/hello)
$PY har.py "$URL" --har "$RUN/bookmark.har" $MAP $ASHA 2> /dev/null
read_saml "$RUN/bookmark.har" | sed -n '/^capture/,/^\[message 2/p;/reading checks/,$p'
sp_log app
idp_log

echo; echo "== 3. passive: a silent 'already logged in?' check from a browser with no IdP session"
$PY passive.py "$RUN"
read_saml "$(cat "$RUN/passive.request-url")" "@$RUN/passive.response-value" | grep -v "^IdP metadata"
sp_log app
idp_log

echo; echo "== 4. rotated: Keycloak signs with a new key; the SP still holds the old metadata"
$PY kc.py rotate
curl -sf http://127.0.0.1:22700/realms/example/protocol/saml/descriptor > "$RUN/idp-metadata.now.xml"
echo -n "current "; $PY samlread.py --idp-metadata "$RUN/idp-metadata.now.xml"
$PY har.py http://app.example.com:22710/hello --har "$RUN/rotated.har" $MAP $ASHA 2> /dev/null
read_saml "$RUN/rotated.har" | sed -n '1p;/^\[message 2/,/decrypted with/p;/reading checks/,$p'
sp_log app
idp_log

echo; echo "== 5. unregistered: a second SP, app2, was never registered at the IdP"
start_sp app2 22711
$PY har.py http://app2.example.com:22711/hello --har "$RUN/app2.har" $MAP $ASHA 2> /dev/null
read_saml "$RUN/app2.har" | grep -v "^IdP metadata"
sp_log app2
idp_log
```

Podman users set `DOCKER_HOST` only for other demos; this one needs no containers. Set `PYTHON` to an interpreter that has `cryptography` (`pip install -r requirements.txt`), and `KC_HOME` to an existing Keycloak 26.8.2 directory if you do not want the harness to download it.

Output (Keycloak 26.8.2 distribution on OpenJDK 21.0.11, crewjam/saml v0.6.3, Google Chrome 148.0.7778.178, Python 3.13.5 with cryptography 50.0.2, Go 1.27.4, captured 2026-11-29). A second run produced the same verdicts, hops, cookies and log lines. Random per run: every ID, RelayState, key name and certificate fingerprint, the NameID, `SessionIndex`, all timestamps, and the encoded sizes, which vary by a few characters because the random IDs compress differently.

```text
Keycloak 26.8.2, crewjam/saml SP, Google Chrome 148.0.7778.178 , Python 3.13.5

== 1. ok: Asha signs in; Keycloak signs the response and encrypts the assertion to the SP
-- without the SP's key:
  assertion       ENCRYPTED: aes256-gcm, content key wrapped with rsa-oaep (sha256, mgf1 sha256)
                  pass --sp-key to read it; without the SP's private key only the SP can
-- with the SP's key and the IdP metadata the SP holds:
IdP metadata: entityID http://idp.example.com:22700/realms/example, signing certificates sha256 C8:38:76:93:3B:10:31:D2...
capture ok.har: 5 page loads, 2 SAML messages
   1 GET  app  /hello                               302
            sets cookie saml_<RelayState>
   2 GET  idp  /realms/example/protocol/saml        200  SAMLRequest (HTTP-Redirect, 472 chars)
            sets cookie AUTH_SESSION_ID, KC_AUTH_SESSION_HASH, KC_RESTART
   3 POST idp  /realms/example/login-actions/authen 200
            sets cookie KEYCLOAK_IDENTITY, KEYCLOAK_SESSION
   4 POST app  /saml/acs                            302  SAMLResponse (HTTP-POST, 13244 chars)
            sets cookie app_session
   5 GET  app  /hello                               200
  final page: hello from app.example.com | SessionIndex = 5RSUXA2tk-o-GvTM9MPVLX2N: | email = asha@example.com | givenName = Asha
[message 1] AuthnRequest via HTTP-Redirect at hop 2: base64 -> raw DEFLATE -> 679 bytes of XML
  RelayState      GVjE3Xy77ESIgMl07xH3huNk...
  ID              id-a6dd13b8926c0c0c6b310a2e3d4eba4bcd53c285
  IssueInstant    2026-11-29T15:04:01.563Z
  Issuer          http://app.example.com:22710/saml/metadata  (the SP's entity ID)
  Destination     http://idp.example.com:22700/realms/example/protocol/saml
  ACS URL         http://app.example.com:22710/saml/acs, answer by HTTP-POST
  NameIDPolicy    transient, AllowCreate=true
  asks for        nothing special (no ForceAuthn, IsPassive or AuthnContext)
  signature       in the query string (rsa-sha256), not in the XML
[message 2] Response via HTTP-POST at hop 4: base64 -> 9931 bytes of XML (no compression in the POST binding)
  RelayState      GVjE3Xy77ESIgMl07xH3huNk...
  Status          Success
  ID              ID_6282892a-5d7c-409d-b7f7-ea03686b0d4a
  InResponseTo    id-a6dd13b8926c0c0c6b310a2e3d4eba4bcd53c285
  IssueInstant    2026-11-29T15:04:02.111Z
  Destination     http://app.example.com:22710/saml/acs
  Issuer          http://idp.example.com:22700/realms/example
  signature       covers this element, rsa-sha256/sha256, KeyName _ksZEVzZyuFx...
  signature       KeyInfo certificate sha256 C8:38:76:93:3B:10:31:D2... (listed in the IdP metadata)
  assertion       ENCRYPTED: aes256-gcm, content key wrapped with rsa-oaep (sha256, mgf1 sha256)
                  decrypted with the SP's private key:
  -- assertion
  ID              ID_3104e1f3-7834-48dd-ab1e-2c0a3e8fcea4
  Issuer          http://idp.example.com:22700/realms/example
  signature       covers this element, rsa-sha256/sha256, KeyName _ksZEVzZyuFx...
  signature       KeyInfo certificate sha256 C8:38:76:93:3B:10:31:D2... (listed in the IdP metadata)
  NameID          G-1329d50f-9250-420a-be73-9af5b3ce1328  (transient)
  confirmation    bearer: Recipient http://app.example.com:22710/saml/acs
                  InResponseTo id-a6dd13b8926c0c0c6b310a2e3d4eba4bcd53c285, NotOnOrAfter 2026-11-29T15:09:00.109Z
  Conditions      2026-11-29T15:04:00.109Z .. 2026-11-29T15:05:00.109Z (60s window)
  Audience        http://app.example.com:22710/saml/metadata
  AuthnStatement  AuthnInstant 2026-11-29T15:04:02.111Z, class unspecified
                  SessionIndex 5RSUXA2tk-o-GvTM9MPVLX2N..., SessionNotOnOrAfter 2026-11-30T01:04:02.111Z
  attributes      email=asha@example.com, givenName=Asha, groups=engineering
  -- reading checks (the SP must still verify the signatures)
  status          Success
  InResponseTo    answers the AuthnRequest in message 1
  Destination     matches the URL it was posted to
  Recipient       matches the URL it was posted to
  ACS cookies     sent: saml_<RelayState>
  Issuer          matches the IdP metadata entityID
  Audience        contains the requesting SP http://app.example.com:22710/saml/metadata
  RelayState      echoed unchanged
  timing          posted about 0 s after IssueInstant (HAR times have 1 s resolution); Conditions end at +58s, confirmation at +298s
SP log:
  [app] ACCEPTED assertion ID_3104e1f3-7834-48dd-ab1e-2c0a3e8fcea4 for NameID "G-1329d50f-9250-420a-be73-9af5b3ce1328"
Keycloak event log:
  (no warnings)

== 2. bookmark: Asha opens a saved IdP login URL in a fresh browser
capture bookmark.har: 3 page loads, 2 SAML messages
   1 GET  idp  /realms/example/protocol/saml        200  SAMLRequest (HTTP-Redirect, 472 chars)
            sets cookie AUTH_SESSION_ID, KC_AUTH_SESSION_HASH, KC_RESTART
   2 POST idp  /realms/example/login-actions/authen 200
            sets cookie KEYCLOAK_IDENTITY, KEYCLOAK_SESSION
   3 POST app  /saml/acs                            403  SAMLResponse (HTTP-POST, 13244 chars)
  final page: Forbidden
[message 1] AuthnRequest via HTTP-Redirect at hop 1: base64 -> raw DEFLATE -> 679 bytes of XML
  RelayState      PwFc4agd07Jcavwp95rDDblz...
  ID              id-dcd64205ef26ad514ee548a8fdbac18df1330720
  IssueInstant    2026-11-29T15:04:04.181Z
  Issuer          http://app.example.com:22710/saml/metadata  (the SP's entity ID)
  Destination     http://idp.example.com:22700/realms/example/protocol/saml
  ACS URL         http://app.example.com:22710/saml/acs, answer by HTTP-POST
  NameIDPolicy    transient, AllowCreate=true
  asks for        nothing special (no ForceAuthn, IsPassive or AuthnContext)
  signature       in the query string (rsa-sha256), not in the XML
[message 2] Response via HTTP-POST at hop 3: base64 -> 9931 bytes of XML (no compression in the POST binding)
  -- reading checks (the SP must still verify the signatures)
  status          Success
  InResponseTo    answers the AuthnRequest in message 1, but no SP redirect led to that request in this capture: it was opened directly (bookmark, old link), so the SP has no record of it
  Destination     matches the URL it was posted to
  Recipient       matches the URL it was posted to
  ACS cookies     none sent with the POST: an SP that remembers its request in a cookie cannot find it
  Issuer          matches the IdP metadata entityID
  Audience        contains the requesting SP http://app.example.com:22710/saml/metadata
  RelayState      echoed unchanged
  timing          posted about 0 s after IssueInstant (HAR times have 1 s resolution); Conditions end at +58s, confirmation at +298s
SP log:
  [app] REJECTED /saml/acs: `InResponseTo` does not match any of the possible request IDs (expected [])
Keycloak event log:
  (no warnings)

== 3. passive: a silent 'already logged in?' check from a browser with no IdP session
   1. GET  http://app.example.com:22710/hello
      -> 302 Location: http://idp.example.com:22700/realms/example/protocol/saml?SAMLRequest=nJLRbts8DIVfRdC9LVlNnFqoDeR...
  (the script replaces the SP's request id-9c6c9dd312d... with an IsPassive one carrying the same ID)
   2. GET  http://idp.example.com:22700/realms/example/protocol/saml?SAMLRequest=hVJdTwIxEPwrl75De%2BdxQgMkCDGS%2BHEB9...
      -> 200
      (auto-submitting form carries SAMLResponse to http://app.example.com:22710/saml/acs)
   3. POST http://app.example.com:22710/saml/acs
      -> 403
  final page: HTTP 403 Forbidden
[message 1] AuthnRequest via HTTP-Redirect: base64 -> raw DEFLATE -> 638 bytes of XML
  RelayState      OrtIetaTgk8hKQCgpKqXmL-v...
  ID              id-9c6c9dd312d0906c9fa4736e4121e8255f05bc46
  IssueInstant    2026-11-29T15:04:06.848Z
  Issuer          http://app.example.com:22710/saml/metadata  (the SP's entity ID)
  Destination     http://idp.example.com:22700/realms/example/protocol/saml
  ACS URL         http://app.example.com:22710/saml/acs, answer by HTTP-POST
  NameIDPolicy    transient, AllowCreate=true
  asks for        IsPassive=true
  signature       in the query string (rsa-sha256), not in the XML
[message 2] Response via HTTP-POST: base64 -> 2773 bytes of XML (no compression in the POST binding)
  Status          Responder / NoPassive
  ID              ID_cedc2ec2-669d-4030-8540-29ca13db289f
  InResponseTo    id-9c6c9dd312d0906c9fa4736e4121e8255f05bc46
  IssueInstant    2026-11-29T15:04:06.954Z
  Destination     http://app.example.com:22710/saml/acs
  Issuer          http://idp.example.com:22700/realms/example
  signature       covers this element, rsa-sha256/sha256, KeyName _ksZEVzZyuFx...
  signature       KeyInfo certificate sha256 C8:38:76:93:3B:10:31:D2... (listed in the IdP metadata)
  assertion       none
  -- reading checks (the SP must still verify the signatures)
  status          NOT Success: top level Responder, reason NoPassive
  InResponseTo    answers the AuthnRequest in message 1
  Issuer          matches the IdP metadata entityID
SP log:
  [app] REJECTED /saml/acs: urn:oasis:names:tc:SAML:2.0:status:Responder
Keycloak event log:
  (no warnings)

== 4. rotated: Keycloak signs with a new key; the SP still holds the old metadata
keycloak: new RS256 signing key rsa-new, priority 200, active at once
current IdP metadata: entityID http://idp.example.com:22700/realms/example, signing certificates sha256 CB:E4:E5:B9:18:76:05:B6..., C8:38:76:93:3B:10:31:D2...
IdP metadata: entityID http://idp.example.com:22700/realms/example, signing certificates sha256 C8:38:76:93:3B:10:31:D2...
[message 2] Response via HTTP-POST at hop 4: base64 -> 9931 bytes of XML (no compression in the POST binding)
  RelayState      4yvBHSa7OUDc3ONPoicEzCbk...
  Status          Success
  ID              ID_6e194bd4-a2ff-449f-8a65-f8941b77c7b6
  InResponseTo    id-9d8dbe796cee25019e3b6061c56d8252a4a38bdb
  IssueInstant    2026-11-29T15:04:08.506Z
  Destination     http://app.example.com:22710/saml/acs
  Issuer          http://idp.example.com:22700/realms/example
  signature       covers this element, rsa-sha256/sha256, KeyName kpZFDfMXuFiX...
  signature       KeyInfo certificate sha256 CB:E4:E5:B9:18:76:05:B6... (NOT in the IdP metadata the SP holds)
  assertion       ENCRYPTED: aes256-gcm, content key wrapped with rsa-oaep (sha256, mgf1 sha256)
                  decrypted with the SP's private key:
  -- reading checks (the SP must still verify the signatures)
  status          Success
  InResponseTo    answers the AuthnRequest in message 1
  Destination     matches the URL it was posted to
  Recipient       matches the URL it was posted to
  ACS cookies     sent: saml_<RelayState>
  Issuer          matches the IdP metadata entityID
  Audience        contains the requesting SP http://app.example.com:22710/saml/metadata
  RelayState      echoed unchanged
  timing          posted about 0 s after IssueInstant (HAR times have 1 s resolution); Conditions end at +58s, confirmation at +298s
SP log:
  [app] REJECTED /saml/acs: cannot validate signature on Response: Could not verify certificate against trusted certs
Keycloak event log:
  (no warnings)

== 5. unregistered: a second SP, app2, was never registered at the IdP
capture app2.har: 2 page loads, 1 SAML messages
   1 GET  app2 /hello                               302
            sets cookie saml_<RelayState>
   2 GET  idp  /realms/example/protocol/saml        400  SAMLRequest (HTTP-Redirect, 476 chars)
  final page: EXAMPLE | We are sorry... | Invalid Request
[message 1] AuthnRequest via HTTP-Redirect at hop 2: base64 -> raw DEFLATE -> 681 bytes of XML
  RelayState      vepZ7WtykDATyDZABnZRMzTi...
  ID              id-1751be36208144357f6dd9c4a29699a411654e63
  IssueInstant    2026-11-29T15:04:10.708Z
  Issuer          http://app2.example.com:22711/saml/metadata  (the SP's entity ID)
  Destination     http://idp.example.com:22700/realms/example/protocol/saml
  ACS URL         http://app2.example.com:22711/saml/acs, answer by HTTP-POST
  NameIDPolicy    transient, AllowCreate=true
  asks for        nothing special (no ForceAuthn, IsPassive or AuthnContext)
  signature       in the query string (rsa-sha256), not in the XML
SP log:
  (nothing)
Keycloak event log:
  20:34:10 type="LOGIN_ERROR", realmName="example", clientId="null", userId="null", error="client_not_found", reason="Cannot_match_source_hash"
```

### Reading the output

**Scenario 1 (`ok`): the reference reading.**

- **Without the SP's key** the reader could say only that the assertion is AES-256-GCM encrypted with the content key wrapped by RSA-OAEP (SHA-256 digest, MGF1 mask generation with SHA-256). The envelope stays readable: status, IDs, destination, issuer and the response signature. This is the right default for production: the NameID and attributes never appear in browser history, HAR files or anything that logs form posts. It also means a support engineer with only a HAR cannot see the attributes, by design.
- **The page loads** are the five hops of [[06 - SP-Initiated SSO Annotated]], now from a real browser: the SP's tracking cookie `saml_<RelayState>` at hop 1, Keycloak's flow cookies at hop 2, its session cookies at hop 3, the POST to the ACS at hop 4 carrying that tracking cookie back, and `app_session` set in exchange.
- **The request** is 472 characters of base64 once URL-decoded (the reader counts decoded parameter values) and 679 bytes of XML after inflating. Its signature is in the query string (`rsa-sha256`), not in the XML, which is what bindings §3.4.4.1 requires.
- **The response** grew from 9,931 bytes of XML to 13,244 characters of base64 (base64 adds a third; URL-encoding the form body on the wire adds a little more). It is signed over its own `ID`; so is the decrypted assertion, with the same key (`KeyName _ksZ...`, certificate `C8:38...`), and that certificate is in the metadata the SP holds.
- **The checks** line up every pair from the reading order: `InResponseTo` equals the request `ID`, `Destination` and `Recipient` equal the ACS URL the browser posted to, `Audience` equals the request's `Issuer`, `RelayState` came back unchanged. **Timing:** posted within a second of `IssueInstant` (the HAR clock has one-second resolution, so some runs print 1); the `Conditions` window closes 58 seconds after issue, the bearer confirmation after 298. An SP with a clock more than a minute fast would therefore reject a fresh response unless it allows skew, and `crewjam/saml` refuses responses older than 90 seconds regardless ([[08 - SAML Validation Rules]]).

**Scenario 2 (`bookmark`): the IdP was happy, the SP was not.** The capture starts at the IdP: there is no SP redirect before hop 1. Keycloak accepted the old, signed request (it was still within its validity), authenticated Asha and issued a perfectly good response. Every field matches; the reader's checks say so. Two lines give it away: the request "was opened directly", and **no cookies were sent with the POST to the ACS**. The SP remembers its outstanding requests in the `saml_<RelayState>` cookie; a fresh browser does not have it, so the SP had no request IDs to compare with, and its log says exactly that: "`InResponseTo` does not match any of the possible request IDs (expected [])". The empty list is the clue. Keycloak's log is silent because nothing went wrong on its side. The same symptom appears when the user starts the login in one browser and finishes it in another (a link sent to a phone), when the tracking cookie expires (10 minutes in `crewjam/saml`), or when it is blocked by `SameSite` on a cross-site POST ([[06 - SP-Initiated SSO Annotated]], [[03 - Cookies in Depth]]). The fix is on the SP: when the request cannot be matched, start a new login instead of showing "Forbidden". Never "fix" it by accepting unmatched responses: `InResponseTo` binding is what stops an attacker from logging Asha into the attacker's account ([[07 - IdP-Initiated SSO and RelayState]]).

**Scenario 3 (`passive`): the real reason was only in the message.** The request asked `IsPassive=true`: "the identity provider and the user agent itself MUST NOT visibly take control of the user interface" ([saml-core §3.4.1](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)). Asha had no Keycloak session, so Keycloak could not log her in silently. It answered with a signed response, no assertion, and the status `Responder` / `NoPassive`, which core §3.2.2.2 defines as "the responding provider cannot authenticate the principal passively, as has been requested". The request binding is fine (`InResponseTo` matches a tracked request). Now compare the SP's log: `REJECTED /saml/acs: urn:oasis:names:tc:SAML:2.0:status:Responder`. `crewjam/saml` reports only the top-level code (`ErrBadStatus{Status: response.Status.StatusCode.Value}` in `service_provider.go`), and "Responder" reads like "the IdP is broken". The second-level code says the opposite: the IdP did exactly what it was asked, and the SP should fall back to an interactive login. Keycloak logged nothing. Some IdPs add a `StatusMessage` with more detail; the core specification also lets responders "omit subordinate status codes in order to prevent attacks that seek to probe for additional information" (§3.2.2.2), so the second level is a gift, not a guarantee. Other second-level codes you will meet are `AuthnFailed`, `InvalidNameIDPolicy` (the IdP cannot produce the NameID format the SP asked for) and `NoAuthnContext` (it cannot meet the requested authentication strength).

**Scenario 4 (`rotated`): read the certificate, not the error.** After the rotation, Keycloak's current metadata lists two signing certificates (`CB:E4...` new, `C8:38...` old) and signs with the new one. The response is otherwise flawless: every check passes. The reader's signature line is the only one that differs from scenario 1: the `KeyInfo` certificate `CB:E4...` is "NOT in the IdP metadata the SP holds". The SP's log says "Could not verify certificate against trusted certs", which is accurate but does not tell you whether the message was tampered with, the IdP is misconfigured, or the SP is stale. Comparing fingerprints answers it in one line: the IdP's current metadata has the new certificate, the SP's copy does not, so the SP needs fresh metadata. Do not "fix" this by making the SP trust the certificate in `KeyInfo`: anyone can put any certificate there, and trusting it means trusting whoever signed the message. The certificate in the message is a hint for you, never a trust anchor for the SP ([[04 - Metadata and Certificates]]). A decryption failure has the mirror-image cause: the IdP encrypting to an old SP certificate after the SP rotated its encryption key.

**Scenario 5 (`unregistered`): no response at all.** The chain ends at hop 2 with `400` and Keycloak's page "We are sorry... Invalid Request". No `SAMLResponse` exists, so there is nothing for the SP to log, and it logged nothing. The only message is the request, and it holds the answer: its `Issuer` is `http://app2.example.com:22711/saml/metadata`, which Keycloak has no client for. Keycloak's event log confirms it with `error="client_not_found"`. When a SAML chain ends on the IdP's own error page, the IdP refused the request: unknown entity ID (a typo, `http` versus `https`, a trailing slash), an ACS URL not registered for that client, or a request signature the IdP cannot verify with the SP certificate it holds. Read the request's `Issuer`, `AssertionConsumerServiceURL` and signature, then the IdP's log. This is the SAML counterpart of an OAuth redirect URI mismatch ending on the authorization server ([[03 - Tracing OAuth and OIDC Redirect Chains]]).

**Two things to notice across all five.**

- **Log clocks.** Keycloak's event line in scenario 5 says `20:34:10`; the request it refused says `15:04:10.708Z`. Keycloak logs in the host's local time (here UTC+05:30), SAML always in UTC (core §1.3.3 requires UTC `xs:dateTime` values). Convert before you correlate.
- **Each party sees a different slice.** The browser sees the messages; the SP sees the response and its own verdict; the IdP sees the request and its own decision. Only scenario 5 had an IdP log line, and only scenario 3 needed the message to find the cause.

## How it looks in Ory

Ory Kratos and Ory Hydra do not speak SAML. In this book's open-source stack, enterprise SAML goes through **Ory Polis**: the customer's IdP sends its response to Polis's ACS (`EXTERNAL_URL` + `/api/oauth/saml`), Polis validates it, and Kratos receives an OpenID Connect ID token from Polis instead ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[Lab 13 - SAML SSO Through Polis]]). So:

- **The SAML hops are nested inside the OIDC hops.** A capture of a Polis login shows Kratos's login flow, then Polis's authorize endpoint, then the customer IdP with a `SAMLRequest`, the IdP's login page, the `POST` of `SAMLResponse` to `/api/oauth/saml`, and back through Polis to Kratos's callback. Read the SAML part with this chapter and the OIDC part with [[03 - Tracing OAuth and OIDC Redirect Chains]]. The [[01 - Ory Polis - Enterprise SSO as OAuth]] demo shows that Polis 26.2.0 signs its `AuthnRequest` inside the XML (an embedded signature) rather than in the query string, so expect a `<Signature>` in the decoded request there.
- **Polis keeps failed responses.** Polis v26.2.0 saves an "SSO trace" for each failed login, readable through its admin API (`/api/v1/sso-traces`), unless `SSO_TRACES_DISABLE=true`. For a SAML failure the trace context includes `samlResponse: rawResponse`, the raw response as posted, plus the parsed `profile` (`npm/src/controller/oauth.ts`, the `catch` around SAML response handling). These fields are removed only when `SSO_TRACES_REDACT=true` (`SSO_TRACES_REDACT_KEYS = ['profile', 'oidcTokenSet', 'samlResponse']` in `npm/src/sso-traces/index.ts`, read from the environment in `lib/env.ts`). A daily cleanup deletes traces older than one week (`INTERVAL_1_WEEK_MS` in `cleanUpStaleTraces`), and the trace store is also created with a seven-day time-to-live that `SSO_TRACES_TTL` (in hours) overrides (`TRACES_TTL_DEFAULT` in `npm/src/index.ts`). That is a ready-made capture for debugging, decodable with `samlread.py`, and also a store of signed, possibly still valid responses and personal data. Protect the Polis admin API accordingly, and decide deliberately whether to set `SSO_TRACES_REDACT`.
- **Polis's log** records `SAMLResponse error: <description>` at error level for the same failures (`npm/src/controller/oauth.ts`). Correlate its timestamp, in UTC, with the trace and the browser capture ([[06 - Reading Ory Logs and Errors]]).

> [!question] Verify against current documentation
> The SSO trace fields and the redaction switch above come from the Polis v26.2.0 source; I did not run a failing login through Polis for this chapter. Check what your deployed version stores by provoking one failure in a test tenant and reading the trace through the admin API.

## Failure modes

| What you read | Where | Likely cause | Fix |
|---|---|---|---|
| Chain ends on the IdP error page; only an `AuthnRequest` exists | IdP | Unknown entity ID, unregistered ACS URL, request signature not verifiable | Compare the request's `Issuer` and ACS URL with the IdP's client configuration; check the IdP log |
| `Status` not `Success` | Response | IdP refused: `NoPassive`, `AuthnFailed`, `InvalidNameIDPolicy`, `NoAuthnContext`, or a policy denial | Read the second-level code and `StatusMessage`; fix the request or fall back to an interactive login |
| SP says `InResponseTo` does not match, expected list empty | ACS | SP lost its tracking state: bookmark, other browser, expired cookie, `SameSite` | Restart the login on unmatched responses; check the tracking cookie on the ACS POST |
| SP says `InResponseTo` does not match, expected list has other IDs | ACS | Response from an older attempt or another tab, or a response injected by someone else | Treat as suspicious unless explained by parallel tabs |
| Signing certificate in `KeyInfo` not in the SP's metadata copy | Response | IdP rotated keys before the SP refreshed metadata, or the SP has the wrong IdP's metadata | Refresh metadata; adopt the passive-key rollover ([[04 - Metadata and Certificates]]) |
| `EncryptedAssertion` that the SP cannot decrypt | Response | IdP encrypts to an old SP certificate | Update the SP certificate at the IdP; keep the old decryption key until the switch is done |
| `Destination` or `Recipient` differs from the posted URL | Response | SP behind a proxy (scheme, host or port rewritten), ACS URL registered differently | Configure the SP's external URL; register the exact ACS URL |
| `Audience` differs from the SP entity ID | Assertion | IdP configured with the SP's URL instead of its entity ID, or a response meant for another SP | Fix the IdP client's entity ID or audience |
| Times outside the window | Assertion | SP clock skew, slow login page, response posted late | NTP on both sides; [[08 - SAML Validation Rules]] |
| Attributes missing or empty | Assertion | IdP attribute mappers, or the SP reads other names | Compare attribute `Name` values with the SP's mapping |

## Debugging

1. **Capture.** A fresh browser profile, a test account, DevTools open with Preserve log, or a HAR recording. Note the time in UTC.
2. **Locate the messages.** Redirect binding: the URL after the SP's `302`. POST binding: the form body of the request to the ACS. Artifact: only a reference; go to the back-channel logs.
3. **Decode offline,** with the SP's key only where the key already lives. Never use an online decoder for production messages.
4. **Read in order:** status, `InResponseTo`, signer certificate against metadata, `Destination`/`Recipient`, `Audience`, times, subject and attributes.
5. **Check the cookies on the ACS POST.** An SP that keeps request state in a cookie fails without it.
6. **Correlate with both logs.** The SP's verdict (often only the first check that failed, sometimes only the top-level status), and the IdP's log for the same minute (converted from local time).
7. **Compare with a known-good capture,** such as scenario 1 here or the capture in [[06 - SP-Initiated SSO Annotated]]. The first field that differs is usually the answer.
8. **Share the reading, not the response.** The reader's output carries no signature values and no encrypted blobs, so nobody can replay it, but it still contains personal data: share it in an access-controlled ticket, and redact the NameID and attributes when they do not matter.

## When to use which tool

| Situation | Tool |
|---|---|
| Your own browser, one login | DevTools Network with Preserve log; copy the field from the Payload tab; decode locally |
| A user's failing login | Ask for the time and the final page; reproduce with a test account; read the IdP and SP logs for that minute |
| Repeatable comparison of a good and a bad login | HAR files and an offline reader like `samlread.py` |
| Encrypted assertions | Decrypt on a host that already holds the SP key |
| Signature questions | The SP's own validation log, or an offline validator with a fake clock as in [[08 - SAML Validation Rules]]; never a reader that only parses |
| Failures behind Polis | Polis SSO traces and its error log, then the browser capture |
| Sharing with a vendor or a customer's IT team | The decoded fields that matter (status, IDs, issuer, destination, audience, times, certificate fingerprint), not the raw response |

## Key takeaways

- The Redirect binding puts a DEFLATE-compressed, base64, URL-encoded message in the URL, with its signature in the query string; the POST binding puts a base64 message in a form body; the Artifact binding puts only a reference in the browser.
- A captured `SAMLResponse` is a bearer credential until its `NotOnOrAfter`. Decode it on your own machine, never in an online tool.
- Read a response in order: status, `InResponseTo`, signer certificate, `Destination`/`Recipient`, `Audience`, times, subject. Each step points at a different owner and fix.
- The SP's error message names the first check that failed, sometimes only the top-level status: `Responder` hid `NoPassive`, and "Could not verify certificate" hid a stale metadata copy.
- A response that matches every field can still fail because the browser did not bring back the SP's tracking cookie. The empty expected-ID list is the clue.
- When the chain ends on the IdP's error page, no response exists; the request's `Issuer` and ACS URL and the IdP's log hold the answer.
- Behind Ory Polis, SAML happens between the customer's IdP and Polis; Polis stores failed raw responses in SSO traces unless told to redact them.

## Common misconceptions

- **"The decoded `AuthnRequest` has no `<Signature>`, so it is unsigned."** In the Redirect binding the signature travels in the `Signature` query parameter over the encoded string.
- **"Base64 is encryption."** Base64 is an encoding. Only an `EncryptedAssertion` hides content, and only the assertion.
- **"`Responder` means the IdP crashed."** It means the responder declined or failed; the second-level code often says it did exactly what the request demanded.
- **"If the SP rejects with a signature error, the response was tampered with."** Far more often the SP holds an old metadata copy. Compare certificate fingerprints first.
- **"The certificate inside the response proves who signed it."** It proves nothing until it matches a certificate obtained out of band, from metadata.
- **"Online SAML decoders are fine for test data."** Habits from test data reach production data. Use a local tool every time.

## Self-check questions

1. Which three transformations does the Redirect binding apply to a `SAMLRequest`, and in what order do you undo them?
2. In scenario 1, what could someone holding only the HAR file read, and what not?
3. In scenario 2, every field of the response matched. Why did the SP reject it, and which two facts in the capture show it?
4. In scenario 3, the SP's log said `Responder`. What did the message say, and what should the SP have done?
5. In scenario 4, why must the SP not trust the certificate in the response's `KeyInfo`, even though it is the IdP's genuine new certificate?
6. A login ends on the IdP's "Invalid Request" page. Which fields of which message do you read, and which log do you open?

> [!success]- Answers
> 1. DEFLATE compression, base64, URL-encoding (bindings §3.4.4.1). Undo them in reverse: URL-decode, base64-decode, raw-inflate.
> 2. The page loads and cookies, the full `AuthnRequest`, and the response envelope: status, IDs, `InResponseTo`, `Destination`, `Issuer`, and the response signature with its certificate. Not the assertion: subject, conditions, audience, authentication statement and attributes were encrypted to the SP's key.
> 3. The SP keeps its outstanding request IDs in the `saml_<RelayState>` cookie, and the fresh browser had none, so the SP had nothing to match `InResponseTo` against ("expected []"). The capture shows that the first hop went straight to the IdP (no SP redirect issued the request) and that no cookies were sent with the POST to the ACS.
> 4. `Responder` / `NoPassive`: the IdP could not authenticate Asha without user interaction, as the `IsPassive` request required. The SP should treat that as "not logged in at the IdP" and start a normal, interactive login (or show its own login button), not report an IdP failure.
> 5. Anyone can put any certificate into `KeyInfo` and sign with its key. Trust must come from a channel the attacker does not control: the IdP metadata (or a configured certificate). The new certificate becomes trustworthy when it arrives through refreshed metadata.
> 6. The `AuthnRequest`: its `Issuer` (the entity ID the IdP must know), its `AssertionConsumerServiceURL`, and its signature (`SigAlg`, and whether the IdP has the SP's current certificate). Then the IdP's log for that minute, where Keycloak recorded `error="client_not_found"`.

## Exercises

1. Run the demo. Then register the SP at Keycloak with `saml.encrypt=false` (`kc.py client ... saml.encrypt=false`) and read scenario 1 without `--sp-key`. What becomes visible, and who can now see it?
2. Edit `samlread.py` to print the `StatusMessage` and `StatusDetail` if present, then find a way to make Keycloak return a non-`Success` status with a message.
3. Re-register the SP with a different ACS URL at Keycloak (`kc.py client http://app.example.com:22710/saml/metadata saml_assertion_consumer_url_post=http://app.example.com:22710/saml/acs/`, with a trailing slash). Predict where the chain stops, what the reader's checks say and what each party logs, then run scenario 1 and compare.
4. Add a check to `samlread.py` that flags an assertion whose bearer confirmation `NotOnOrAfter` lies outside its `Conditions` window, as Keycloak's does ([[08 - SAML Validation Rules]]).
5. Run the [[01 - Ory Polis - Enterprise SSO as OAuth]] demo with a wrong IdP certificate configured in Polis, fetch the resulting SSO trace from the admin API, and read its `samlResponse` with `samlread.py`. Then set `SSO_TRACES_REDACT=true` and repeat.

## What changed in your mental model?

Before: SAML debugging is staring at a wall of base64 and guessing. After: each binding hides the message in a known place with a known encoding, a response is read in a fixed order where each step points at an owner, and the SP's error is just the first check that tripped, not the cause. The message often knows more than either log: `NoPassive` behind `Responder`, a new certificate behind "could not verify". And the message is a credential, so reading it happens on your machine, not on someone's website.

## Can you explain this to a teammate?

A teammate says: "SAML login for one customer fails with 'Forbidden', but their IT team says the IdP logs show a successful login." Using scenarios 2 and 4, explain in two minutes how both can be true, what you would ask them to capture, and which two lines of the decoded response you would look at first.

## Red-team this design

> To speed up SAML support, the team adds a "debug mode" to the SP: when a login fails, the ACS logs the full base64 `SAMLResponse` at info level, the logs ship to a SaaS log platform that 40 people can search, and support engineers paste responses into a popular online SAML decoder. To stop "certificate not trusted" tickets after customer key rotations, the SP is changed to trust the certificate in the response's `KeyInfo` when the issuer matches.

What can go wrong?

> [!success]- Discussion
> - **Logged responses are credentials.** Anyone who can search the logs can replay a signed response within its window, and the SP in [[08 - SAML Validation Rules]] does not reject replays by default. Responses also put personal data in a third-party system.
> - **Online decoders** receive production responses, attributes and sometimes decrypted content, outside any contract or retention control.
> - **Trusting `KeyInfo`** turns signature verification into "is it signed by anyone at all": Mallory can sign her own response, put her certificate in `KeyInfo`, set the customer's issuer, and log in as any user of that customer. This is a complete authentication bypass.
> - **Info-level debug logging** tends to stay on forever and to log successes as well as failures.
> - **Better design:** log the decoded fields that matter (status codes, IDs, issuer, destination, audience, times, certificate fingerprint, the library's private error) and never the raw response; keep a short-lived, access-controlled capture only when explicitly enabled for one tenant; decode locally; handle rotations with metadata refresh and passive keys; if you run Polis, decide on `SSO_TRACES_REDACT` and restrict its admin API.

## Common interview and system-design question

*"A customer's SAML SSO broke this morning. How do you debug it?"* A strong answer captures a failing login from a test account (DevTools with Preserve log, or a HAR) and finds the messages by binding: request in the redirect URL, response in the POST to the ACS. It decodes them locally, never online, because the response is a bearer credential. It reads the response in order: status and second-level code, `InResponseTo` against the request and the SP's tracking state, the signing certificate against the SP's metadata copy (key rotation is the classic "this morning" cause), `Destination`/`Recipient` and `Audience` against the SP's configuration, and the time window against both clocks. It correlates with the IdP's and the SP's logs in UTC, and notes when the chain ended on the IdP (request rejected, no response at all). Strong candidates mention that the SP's error is only the first failed check, that encrypted assertions need the SP's key, that `KeyInfo` must never be trusted, and that debug captures must not end up in shared logs.

## What to build next

Do exercise 5: reading a real failure out of Polis's SSO trace connects this chapter to the stack you will run, and makes the `SSO_TRACES_REDACT` decision concrete. Then move from federation to directories with [[05 - Debugging LDAP Binds and Searches]], where the protocol is binary and the logs matter even more.

**Next:** [[05 - Debugging LDAP Binds and Searches]]
