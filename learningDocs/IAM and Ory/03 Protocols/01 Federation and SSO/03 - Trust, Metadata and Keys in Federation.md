#iam-ory #protocols #kratos

# Trust, metadata and keys in federation

> [!abstract] What you will learn
> - The three layers of federation trust: an agreement between organisations, identifiers and keys exchanged securely, and checks the relying party (RP) makes on every assertion.
> - What a metadata document is (OpenID Connect discovery, OAuth server metadata, SAML metadata), what it asserts and what it does not.
> - Why the issuer identifier, not a key or a URL in a token, is the root of everything an RP trusts, and why TLS is the root under it.
> - How bilateral trust, multilateral federations and OpenID Federation 1.0 differ.
> - Key rollover: why an RP should trust a key-set location rather than a fixed key, and what breaks if it pins keys.
> - The trust-on-first-use trap: an RP that trusts whatever issuer a token names, shown against a real Hydra and a self-consistent attacker IdP.
> - How Hydra publishes and rotates keys, and how Kratos and Polis establish trust in upstream identity providers.

## The problem

Every federated login ends with the RP holding a signed statement: "this is Asha". The signature proves only that the holder of some private key signed it. Whether the RP should believe it depends on decisions made long before the login: which issuer is allowed to speak for which users, where its keys come from, and how the RP learns when they change.

Get those decisions wrong and the cryptography protects nothing. An RP that accepts any well-formed token from any issuer lets an attacker run their own identity provider (IdP) and sign "this is Asha" with their own key. An RP that pins one key breaks the day the IdP rotates it. An RP that fetches keys over a channel an attacker can tamper with has outsourced its trust to the attacker.

## Three layers of trust

NIST SP 800-63C describes federation trust in layers ([SP 800-63C-4 §3.5 and §3.6](https://pages.nist.gov/800-63-4/sp800-63c.html#trust-agreement)). It is a useful checklist even outside government:

| Layer | Question | Examples | Who decides |
|---|---|---|---|
| Trust agreement | May these two parties federate at all, for which users, with which attributes and assurance levels? | A contract with a customer, an internal policy, the terms of "Sign in with GitHub" | People: security, legal, the business |
| Identifiers and keys | How does each side identify the other and get its keys, over what channel? | OIDC discovery and JSON Web Key Set (JWKS), SAML metadata, a registered `client_id` and redirect URIs | Administrators, then automation |
| Runtime checks | Is this assertion from the expected issuer, for me, fresh, signed with a trusted key? | `iss`, `aud`, `exp`, signature, `nonce`, `InResponseTo` | Code, on every login |

NIST is strict that the first layer exists even inside one company: "The establishment of a trust agreement is required for all federation transactions, even those for which the roles and applications exist within a single security domain or shared legal ownership, such as an enterprise system. In these cases, the establishment of the trust agreement can be an internal process and does not need to involve a formal agreement." The agreement decides, among other things, "The population of subscriber accounts for which the IdP can create assertions" ([§4.3.1](https://pages.nist.gov/800-63-4/sp800-63c.html#pre-established-trust-agreements)). That one line is the reason a company IdP should not be able to log in users of another company ([[07 - Social, Enterprise and B2B SSO]] builds it).

The second layer is the subject of this chapter. NIST: "While a trust agreement establishes permission to federate, it does not facilitate the secure connection of parties in the federation." Establishing an IdP's identifiers and keys at the RP is called **discovery**; establishing the RP's at the IdP is called **registration**, and both "SHALL be established in a secure fashion" ([§3.6](https://pages.nist.gov/800-63-4/sp800-63c.html#identifiers-keys)).

## The issuer is the root, and TLS is under it

In OpenID Connect (OIDC), the IdP (the OpenID Provider, OP) is named by its **issuer identifier**, an HTTPS URL such as `https://auth.example.com/`. Everything else hangs off it:

```mermaid
flowchart TD
    CFG["RP configuration<br/>issuer = https://auth.example.com/"] -->|"TLS, certificate for auth.example.com"| DISC["/.well-known/openid-configuration<br/>issuer must equal the configured value"]
    DISC -->|"jwks_uri"| JWKS["JWKS: public keys with kid"]
    DISC -->|"authorization_endpoint, token_endpoint"| EP["Endpoints the RP talks to"]
    TOK["ID token<br/>iss, aud, kid in header"] -->|"iss must equal the configured issuer"| CFG
    TOK -->|"kid selects a key"| JWKS
```

The rules that hold it together come from OIDC Discovery. "The issuer value returned MUST be identical to the Issuer URL that was used as the prefix to /.well-known/openid-configuration to retrieve the configuration information. This MUST also be identical to the iss Claim value in ID Tokens issued from this Issuer" ([OIDC Discovery §4.3](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfigurationValidation)). And the reason: an attacker "may also attempt to impersonate an OpenID Provider by publishing a Discovery document that contains an issuer Claim using the Issuer URL of the OP being impersonated, but with its own endpoints and signing keys" ([§7.2](https://openid.net/specs/openid-connect-discovery-1_0.html#Impersonation)).

Under the issuer sits TLS. The RP believes the discovery document and the JWKS because the TLS server certificate for `auth.example.com` checked out: "Checking that the server certificate is valid for the Issuer URL prevents man-in-middle and DNS-based attacks. These attacks could cause an RP to be tricked into using an attacker's keys and endpoints" (§7.2). NIST says the same in its own words: key material retrieved over a network "SHALL be made over an authenticated protected channel from a location that is associated with the IdP's identifier by the trust agreement" ([§4.4](https://pages.nist.gov/800-63-4/sp800-63c.html#discovery-registration)).

So the trust chain is: configured issuer, then TLS certificate for its host, then the discovery document, then the JWKS, then the token. Break any link and the rest is worthless.

## Metadata documents

A metadata document is the IdP describing itself in a machine-readable way, so administrators do not copy endpoints and keys by hand.

| Format | Where | What it carries | Integrity comes from |
|---|---|---|---|
| OIDC discovery | `<issuer>/.well-known/openid-configuration` | `issuer`, endpoints, `jwks_uri`, supported algorithms and features | TLS to the issuer host |
| OAuth 2.0 Authorization Server Metadata ([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)) | `/.well-known/oauth-authorization-server` | The OAuth subset, same idea and the same issuer-match rule | TLS |
| JWKS ([RFC 7517](https://www.rfc-editor.org/rfc/rfc7517)) | The `jwks_uri` | Public keys with `kid`, `kty`, `alg`, `use` | TLS, and the fact that the discovery document named it |
| SAML metadata ([SAML Metadata](https://docs.oasis-open.org/security/saml/v2.0/saml-metadata-2.0-os.pdf)) | A file or URL agreed out of band | `entityID`, endpoints with bindings, `<KeyDescriptor use="signing">` and `use="encryption"` with certificates, `validUntil`, `cacheDuration` | An XML signature over the document, or a secure channel |

SAML metadata deserves two notes. First, it can be signed, and signing matters when it travels through intermediaries: a signature "is not always required, for example if the relying party obtains the information directly from the publishing entity directly (with no intermediaries) through a secure channel", but otherwise "it is RECOMMENDED that at least the root element of a metadata instance be signed" ([SAML Metadata §3](https://docs.oasis-open.org/security/saml/v2.0/saml-metadata-2.0-os.pdf)). Second, it expires: the root element "MUST contain either a validUntil or cacheDuration attribute" (§2.3.1), where `cacheDuration` "indicates the maximum length of time a consumer should cache the metadata". The certificate inside a SAML `<KeyDescriptor>` is mostly a container for a public key; [[04 - Metadata and Certificates]] covers how SAML products treat its expiry and how rollover works there.

What metadata does **not** carry: permission. A perfectly valid discovery document says how to talk to an IdP. It says nothing about whether you should accept its assertions, or for which users. That is the trust agreement, encoded in your configuration as an allowlist of issuers.

The RP's side of registration is metadata too: `client_id`, redirect URIs, logout URIs, the client's authentication method and keys in OIDC; the SP's `entityID`, Assertion Consumer Service URL and certificates in SAML. NIST forbids wildcards here: "When domain names, URIs, or other structured identifiers are used to identify parties, wildcards SHALL NOT be used" ([§3.6](https://pages.nist.gov/800-63-4/sp800-63c.html#identifiers-keys)). Exact redirect URI matching ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) is the same principle.

## Bilateral and multilateral trust

**Bilateral:** each RP and IdP pair agrees directly and exchanges metadata directly. This is every "add an OIDC client" or "upload the IdP's metadata XML" you have done. It scales to dozens of partners, not thousands.

**Multilateral:** a federation authority vets members and publishes their metadata, so members trust the authority instead of each other. NIST: "the federation authority conducts vetting on that party to verify its compliance with the terms of the trust agreement" and "MAY provide a programmatic means for parties under the trust agreement to verify the membership of other parties" ([§3.5.2](https://pages.nist.gov/800-63-4/sp800-63c.html#authorities)). Research and education networks have long run SAML federations this way, with signed aggregates of many entities' metadata.

**OpenID Federation 1.0** is the OIDC-world standard for the multilateral case. It was published as Final on 17 February 2026. Its abstract: "A federation can be expressed as an agreement between parties that trust each other. In bilateral federations, direct trust can be established between two organizations belonging to the same federation. In a multilateral federation, bilateral agreements might not be practical, in which case, trust can be mediated by a third party" ([OpenID Federation 1.0](https://openid.net/specs/openid-federation-1_0.html)). Members publish signed statements about themselves, and trust anchors publish signed statements about members, so an RP can build a verifiable chain from an IdP it has never met to an anchor it already trusts.

> [!question] Verify against current documentation
> OpenID Federation is new as a final standard. Ory Hydra v26.2.0 does not implement it (no entity configuration endpoint exists in its source). Check product support before you plan around it.

## Keys and rollover

The RP should trust a **location** for keys (the `jwks_uri` named by the trusted discovery document), not a fixed list of keys. NIST describes the same pattern: "if the IdP is identified by a URL, the IdP could publish its current public key set at a location underneath that URL. The IdP can update which keys are published at that location as needed" ([§3.6.1](https://pages.nist.gov/800-63-4/sp800-63c.html#cryptographic-key-rotation)).

A JWKS entry carries a key ID (`kid`), and a signed token names its `kid` in the header. The usual RP behaviour, which [[12 - JWT Algorithms, Keys and JWKS]] demonstrated against Hydra:

1. Cache the JWKS.
2. On a token with an unknown `kid`, refetch the JWKS from the trusted `jwks_uri` once (with a rate limit), then look again.
3. Reject if still unknown.

Two refinements matter for trust. The `kid` only *selects* a key from the trusted set; it never *adds* one. And a header such as `jku` or `x5u` that points at another key location must be ignored unless it matches the trusted location exactly ([[13 - JWT Validation and Attacks]]).

To identify a key in logs, change tickets or a pinned configuration, use a fingerprint of the key itself rather than its `kid`, which is just a label the IdP chose. For JSON Web Keys that fingerprint is the JWK thumbprint of [RFC 7638](https://www.rfc-editor.org/rfc/rfc7638): a SHA-256 hash over a canonical JSON of the key's required members.

## Trust on first use, and the mix-up family

**Trust on first use (TOFU)** means accepting whatever you see the first time and pinning it. In federation it appears in three forms:

- **Dynamic issuers.** An RP that discovers the issuer from the token's own `iss` (or from a user-supplied email domain) and trusts any issuer that answers. Anyone can run an IdP with a valid certificate for their own domain, so this RP accepts tokens from anyone. The demo below shows it.
- **Bootstrapping over an unauthenticated channel.** The first metadata fetch happens over plain HTTP, or with certificate checks disabled "just for setup". Whatever an attacker served at that moment is now pinned.
- **Unvetted dynamic registration.** An IdP that lets any RP register itself (OIDC Dynamic Client Registration) has no idea who it is talking to. NIST permits dynamic registration only at FAL1 and FAL2 and says it "SHOULD be augmented by attestations about the RP software and device" ([§4.4.2](https://pages.nist.gov/800-63-4/sp800-63c.html#dynamic-registration)).

A related family appears when one RP trusts **several** IdPs. In a mix-up attack, the attacker tricks the RP into sending a code obtained from one IdP to another, or into believing a response came from the IdP it chose. [RFC 9207](https://www.rfc-editor.org/rfc/rfc9207) adds an `iss` parameter to the authorization response; it "serves as an effective countermeasure to 'mix-up attacks'". An RP that talks to more than one IdP should keep the expected issuer with its `state`, and compare it ([[12 - OAuth Attacks and the Security BCP]]).

## Seeing it: what an RP should believe

The demo runs Ory Hydra v26.2.0 on `https://auth.example.com:20100/`, logs Asha in through the federation toolkit from [[01 - What SSO Really Means]] to obtain a real ID token, and then runs a Python script that plays several RPs. The script uses only the standard library, including a hand-written RSA PKCS#1 v1.5 signature check, so nothing is hidden in a library. It also starts Mallory's IdP on `https://idp.example.net:20131/`: a complete, self-consistent OP with its own metadata, its own RSA key and its own JWKS. Mallory's site has a valid certificate (from the same throwaway demo CA), just as a real attacker can get a valid certificate for their own domain.

`trust.py` (Python 3.13, standard library only; `openssl` is used to create and use Mallory's key):

```python
"""How a relying party decides which issuer and which keys to trust (Python 3 standard library only)."""
import base64, hashlib, json, socket, ssl, subprocess, sys, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_real = socket.getaddrinfo
def _fake_dns(host, *a, **k):  # stand-in for DNS: every demo hostname is this machine
    if isinstance(host, str) and (host.endswith(".example.com") or host.endswith(".example.net")):
        host = "127.0.0.1"
    return _real(host, *a, **k)
socket.getaddrinfo = _fake_dns

DEMO_CA = ssl.create_default_context(cafile="cert.pem")
ISSUER = "https://auth.example.com:20100/"   # the one issuer this RP is configured to trust
CLIENT_ID = "app"
EVIL = "https://idp.example.net:20131/"

def get(url, ctx=DEMO_CA):
    with urllib.request.urlopen(url, context=ctx, timeout=5) as r:
        return json.load(r)

def b64d(s): return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
def b64e(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

def thumbprint(k):  # RFC 7638 JWK thumbprint for an RSA key
    return b64e(hashlib.sha256(json.dumps({"e": k["e"], "kty": "RSA", "n": k["n"]}, separators=(",", ":")).encode()).digest())

DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")
def rs256_ok(token, jwk):  # RSASSA-PKCS1-v1_5 with SHA-256, done by hand
    h, p, s = token.split(".")
    n, e = int.from_bytes(b64d(jwk["n"]), "big"), int.from_bytes(b64d(jwk["e"]), "big")
    k = (n.bit_length() + 7) // 8
    em = pow(int.from_bytes(b64d(s), "big"), e, n).to_bytes(k, "big")
    want = b"\x00\x01" + b"\xff" * (k - 3 - len(DIGEST_INFO) - 32) + b"\x00" + DIGEST_INFO + hashlib.sha256(f"{h}.{p}".encode()).digest()
    return em == want

def parts(token):
    h, p, _ = token.split(".")
    return json.loads(b64d(h)), json.loads(b64d(p))

def discover(issuer):
    """OpenID Connect Discovery 1.0 section 4: fetch the document and require issuer to match exactly."""
    doc = get(issuer.rstrip("/") + "/.well-known/openid-configuration")
    if doc["issuer"] != issuer:
        raise ValueError(f"issuer in document is {doc['issuer']!r}, but it was fetched for {issuer!r}")
    return doc

def validate(token, keys, issuer):
    hdr, claims = parts(token)
    jwk = next((k for k in keys if k["kid"] == hdr.get("kid")), None)
    if hdr.get("alg") != "RS256": return "rejected: alg " + str(hdr.get("alg"))
    if jwk is None: return f"rejected: no trusted key with kid {hdr.get('kid')!r}"
    if not rs256_ok(token, jwk): return "rejected: signature does not verify"
    if claims["iss"] != issuer: return f"rejected: iss {claims['iss']!r}"
    aud = claims["aud"] if isinstance(claims["aud"], list) else [claims["aud"]]
    if CLIENT_ID not in aud: return "rejected: aud"
    if claims["exp"] < time.time(): return "rejected: expired"
    return f"accepted: sub={claims['sub']} iss={claims['iss']} kid={hdr['kid'][:8]}..."

# ---- Mallory's identity provider on idp.example.net: its own key, its own metadata
def evil_server(mode):
    subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "evil.key"], check=True, capture_output=True)
    mod = subprocess.run(["openssl", "rsa", "-in", "evil.key", "-noout", "-modulus"], check=True, capture_output=True, text=True).stdout.split("=")[1].strip()
    evil_jwk = {"kty": "RSA", "kid": "mallory-key-1", "alg": "RS256", "use": "sig", "n": b64e(bytes.fromhex(mod)), "e": b64e((65537).to_bytes(3, "big"))}
    real_doc = get(ISSUER + ".well-known/openid-configuration")
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_GET(self):
            if self.path == "/.well-known/openid-configuration":
                body = real_doc if mode["copy"] else dict(real_doc, issuer=EVIL, jwks_uri=EVIL + ".well-known/jwks.json")
            elif self.path == "/.well-known/jwks.json":
                body = {"keys": [evil_jwk]}
            else:
                self.send_response(404); self.end_headers(); return
            data = json.dumps(body).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(data)
    srv = ThreadingHTTPServer(("127.0.0.1", 20131), H)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); tls.load_cert_chain("cert.pem", "key.pem")
    srv.socket = tls.wrap_socket(srv.socket, server_side=True)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    def mint(claims, kid="mallory-key-1"):
        h = b64e(json.dumps({"alg": "RS256", "kid": kid, "typ": "JWT"}).encode())
        p = b64e(json.dumps(claims).encode())
        sig = subprocess.run(["openssl", "dgst", "-sha256", "-sign", "evil.key"], input=f"{h}.{p}".encode(), check=True, capture_output=True).stdout
        return f"{h}.{p}.{b64e(sig)}"
    return mint, srv

def phase1(token):
    print("# 0. The trust anchor is TLS: fetching the issuer's metadata")
    try:
        get(ISSUER + ".well-known/openid-configuration", ctx=ssl.create_default_context())
    except Exception as e:
        print("   with the system CA store only:", type(e).__name__, str(getattr(e, "reason", e))[:80])
    print("   with the demo CA trusted:      ok")
    print("\n# 1. Bootstrap: discovery from the configured issuer, then the JWKS it names")
    doc = discover(ISSUER)
    print("   issuer      ", doc["issuer"], "(matches the configured value)")
    print("   jwks_uri    ", doc["jwks_uri"])
    keys = get(doc["jwks_uri"])["keys"]
    for k in keys:
        print(f"   key kid={k['kid'][:8]}... alg={k.get('alg')} use={k.get('use')} RFC 7638 thumbprint={thumbprint(k)}")
    json.dump(keys, open("pinned.json", "w"))
    print("\n# 2. Asha's real ID token from Hydra, checked against those keys")
    hdr, claims = parts(token)
    print("   header", hdr, "| iss", claims["iss"], "| aud", claims["aud"])
    print("  ", validate(token, keys, ISSUER))

    mode = {"copy": True}
    mint, srv = evil_server(mode)
    print("\n# 3. An RP misconfigured with Mallory's URL gets a copy of Hydra's real metadata")
    try:
        discover(EVIL)
    except ValueError as e:
        print("   rejected:", e)
    mode["copy"] = False
    now = int(time.time())
    forged = {"sub": "asha", "aud": CLIENT_ID, "iat": now, "exp": now + 3600, "email": "asha@example.com"}
    print("\n# 4. Mallory runs a complete, self-consistent IdP and mints a token for 'asha'")
    t_evil = mint(dict(forged, iss=EVIL))
    print("   a. strict RP (one configured issuer):          ", "rejected: iss is not the configured issuer" if parts(t_evil)[1]["iss"] != ISSUER else "?")
    d = discover(parts(t_evil)[1]["iss"])
    print("   b. naive RP (discovers whatever iss names):     ", validate(t_evil, get(d["jwks_uri"])["keys"], d["issuer"]))
    t_claim = mint(dict(forged, iss=ISSUER))
    print("   c. token claiming Hydra's iss, Mallory's key:   ", validate(t_claim, keys, ISSUER))
    t_kid = mint(dict(forged, iss=ISSUER), kid=keys[0]["kid"])
    print("   d. same, with the kid of Hydra's key copied in: ", validate(t_kid, keys, ISSUER))
    srv.shutdown()

def phase2(token):
    pinned = json.load(open("pinned.json"))
    print("# 6. The new ID token, signed after Hydra created a new key")
    hdr, _ = parts(token)
    print("   header kid", hdr["kid"])
    print("   a. RP with the keys pinned at bootstrap:        ", validate(token, pinned, ISSUER))
    fresh = get(discover(ISSUER)["jwks_uri"])["keys"]
    print("   b. RP that refetches jwks_uri on an unknown kid:", validate(token, fresh, ISSUER))
    print("   JWKS now:")
    for k in fresh:
        print(f"     kid={k['kid'][:8]}... thumbprint={thumbprint(k)}" + ("  (pinned)" if any(p["kid"] == k["kid"] for p in pinned) else "  (new)"))

if __name__ == "__main__":
    {"phase1": phase1, "phase2": phase2}[sys.argv[1]](sys.argv[2])
```

> [!warning] Toy code
> The script hand-rolls RSA verification for teaching. Use a maintained JOSE library in real code. The fake DNS (`getaddrinfo` patch) exists only so the example hostnames reach this machine.

`run.sh`:

```bash
#!/usr/bin/env bash
# Trust in federation: issuer binding, metadata, keys and rotation, against a real Hydra.
set -u
cd "$(dirname "$0")"
. ../01-00-fedkit/lib.sh
build_kit
make_certs "DNS:auth.example.com,DNS:login.example.com,DNS:app.example.com,DNS:idp.example.net"
: > server.log
hydra_up hydra.yml
hydra_client '{"client_id":"app","client_secret":"app-secret","redirect_uris":["https://app.example.com:20103/callback"],
  "grant_types":["authorization_code"],"response_types":["code"],"scope":"openid email"}'
start server.log $FEDKIT login -users users.json -cert cert.pem -key key.pem
start server.log $FEDKIT rp -name app -listen 127.0.0.1:20103 -public https://app.example.com:20103 -client-id app -client-secret app-secret
wait_url https://127.0.0.1:20102/login; wait_url https://127.0.0.1:20103/whoami
login() {
  visit GET "https://app.example.com:20103/login$1" > /dev/null
  visit POST https://login.example.com:20102/login --data-urlencode "challenge=$(qparam "$LAST_URL" login_challenge)" \
    -d username=asha -d password=asha-demo-password -d remember=true > /dev/null
  curl -s --cacert cert.pem --connect-to ::127.0.0.1: -b "$JAR" https://app.example.com:20103/debug/id-token
}
echo "Hydra: $($HYDRA version | head -1 | tr -s ' '); $(python3 --version)"
python3 -I trust.py phase1 "$(login "")"
echo; echo "# 5. Ravi rotates Hydra's ID token signing key (admin API)"
curl -s -X POST -H 'Content-Type: application/json' -d '{"alg":"RS256","use":"sig","kid":""}' \
  http://127.0.0.1:20101/admin/keys/hydra.openid.id-token | python3 -c 'import sys,json; print("   created kid", json.load(sys.stdin)["keys"][0]["kid"])'
echo
python3 -I trust.py phase2 "$(login "?prompt=login")"
rm -f pinned.json evil.key
```

Output (Ory Hydra v26.2.0, Python 3.13.5, captured 2026-11-29):

```text
Hydra: Version: v26.2.0; Python 3.13.5
# 0. The trust anchor is TLS: fetching the issuer's metadata
   with the system CA store only: URLError [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: self-signed certific
   with the demo CA trusted:      ok

# 1. Bootstrap: discovery from the configured issuer, then the JWKS it names
   issuer       https://auth.example.com:20100/ (matches the configured value)
   jwks_uri     https://auth.example.com:20100/.well-known/jwks.json
   key kid=a4d8dcde... alg=RS256 use=sig RFC 7638 thumbprint=WuICKAmvUu-PsfO1UosHn1Wy6e0Leb9JSkIntQqik9k
   key kid=fecdd409... alg=RS256 use=sig RFC 7638 thumbprint=m3_QODW7LvfgMtD53QrziO3Sh-zX1lCrsLpBGH__x6c

# 2. Asha's real ID token from Hydra, checked against those keys
   header {'alg': 'RS256', 'kid': 'a4d8dcde-1bda-436b-87df-a3b532deace7', 'typ': 'JWT'} | iss https://auth.example.com:20100/ | aud ['app']
   accepted: sub=asha iss=https://auth.example.com:20100/ kid=a4d8dcde...

# 3. An RP misconfigured with Mallory's URL gets a copy of Hydra's real metadata
   rejected: issuer in document is 'https://auth.example.com:20100/', but it was fetched for 'https://idp.example.net:20131/'

# 4. Mallory runs a complete, self-consistent IdP and mints a token for 'asha'
   a. strict RP (one configured issuer):           rejected: iss is not the configured issuer
   b. naive RP (discovers whatever iss names):      accepted: sub=asha iss=https://idp.example.net:20131/ kid=mallory-...
   c. token claiming Hydra's iss, Mallory's key:    rejected: no trusted key with kid 'mallory-key-1'
   d. same, with the kid of Hydra's key copied in:  rejected: signature does not verify

# 5. Ravi rotates Hydra's ID token signing key (admin API)
   created kid b49149d7-4627-4893-848f-c8acb440e2a4

# 6. The new ID token, signed after Hydra created a new key
   header kid b49149d7-4627-4893-848f-c8acb440e2a4
   a. RP with the keys pinned at bootstrap:         rejected: no trusted key with kid 'b49149d7-4627-4893-848f-c8acb440e2a4'
   b. RP that refetches jwks_uri on an unknown kid: accepted: sub=asha iss=https://auth.example.com:20100/ kid=b49149d7...
   JWKS now:
     kid=b49149d7... thumbprint=4vYALaKvovbsgCZ5T8BWSDIqdaqnpCmue55NcOhaUkM  (new)
     kid=a4d8dcde... thumbprint=WuICKAmvUu-PsfO1UosHn1Wy6e0Leb9JSkIntQqik9k  (pinned)
     kid=fecdd409... thumbprint=m3_QODW7LvfgMtD53QrziO3Sh-zX1lCrsLpBGH__x6c  (pinned)
```

A second run gave the same results line for line. Key IDs, thumbprints and the new key's ID are random per run.

### Reading the output

**Step 0: TLS is the anchor.** With only the system's certificate store, the metadata fetch failed certificate verification: the demo CA is not trusted there. With the demo CA trusted it worked. In production the issuer has a certificate from a public or company CA, and an RP that disables verification has removed the anchor.

**Step 1: bootstrap.** The discovery document's `issuer` matched the configured value, and it named the `jwks_uri`. Hydra published two keys: one signs ID tokens and the other is the key set for JWT access tokens. Hydra publishes both key sets whether or not JWT access tokens are enabled (see [[12 - JWT Algorithms, Keys and JWKS]]). The thumbprints identify the keys independently of their `kid` labels.

**Step 2: the real token.** Asha's ID token named the first key's `kid`, verified with it, and had the configured `iss` and `aud: ["app"]`.

**Step 3: a copied document at the wrong address.** Mallory served Hydra's real discovery document from her own URL. The issuer-match rule rejected it: the document says `auth.example.com`, but it was fetched from `idp.example.net`. Without this rule, an RP misconfigured with Mallory's URL would send its users and codes to Mallory while believing it talks to Hydra.

**Step 4: Mallory's own IdP.**
- **a.** The strict RP knows one issuer and rejected the token at once: its `iss` is not that issuer.
- **b.** The naive RP looked up whatever `iss` the token named, found a perfectly consistent IdP with a valid certificate, matching issuer, a JWKS and a valid signature, and **accepted "asha"**. Every cryptographic check passed. The flaw is that it trusted an issuer nobody agreed to trust.
- **c.** A token claiming Hydra's issuer but signed with Mallory's key failed: its `kid` is not in Hydra's key set.
- **d.** Copying the `kid` of Hydra's key into the header did not help: the `kid` only selected Hydra's key, and Mallory's signature does not verify with it.

**Steps 5 and 6: rollover.** After a new key was created through Hydra's admin API, Hydra signed the next ID token with it immediately. The RP that had pinned the keys from step 1 rejected Asha's genuine token; the RP that trusts the `jwks_uri` and refetched on an unknown `kid` accepted it. The JWKS now lists the new key next to the old ones, so tokens signed earlier still verify.

## How it looks in Ory

**Hydra as the IdP.** Hydra serves `/.well-known/openid-configuration` and `/.well-known/jwks.json` on its public port. Signing keys live in Hydra's database, encrypted with `secrets.system`; the ID token key set is `hydra.openid.id-token` and the JWT access token key set is `hydra.jwt.access-token`. A new key is created with `POST /admin/keys/{set}` (or `hydra create jwk`, alias `jwks`), and Hydra starts signing with the newest key immediately ([[07 - Hydra JWKS and Key Rotation]] covers safe rollover, including the timing problem this creates for RPs that cache aggressively).

**Hydra trusting other issuers.** Hydra can also be an RP-like consumer of other issuers' JWTs, for the JWT bearer grant: an administrator registers each trusted issuer, its subject scope and its public key under `/admin/trust/grants/jwt-bearer/issuers` (`oauth2/trust/handler.go`). This is bilateral trust, configured explicitly per issuer, which is exactly the opposite of the naive RP above.

**Kratos as an RP.** For a `generic` OIDC provider, Kratos needs `issuer_url` and performs discovery through Ory's fork of the `go-oidc` library, which refuses a document whose issuer differs from the configured one ("oidc: issuer did not match the issuer returned by provider" in `oidc/oidc.go` of `github.com/ory/go-oidc/v3`). Kratos does not trust issuers dynamically: each provider is a configured entry with its own `id`, and the stored identity credential is `<provider id>:<subject>` ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]).

**Polis for SAML.** Polis keeps one connection per customer, created from that customer's IdP metadata (URL or XML) for SAML, or from an OIDC discovery URL; the customer's signing certificate comes from that metadata ([[01 - Ory Polis - Enterprise SSO as OAuth]]).

## In the homelab

The capstone's requirements include sign-in with GitHub (R2 in [[01 - Capstone Requirements and Inventory]], built in [[07 - Federating GitHub]]). github.com does not publish an OIDC discovery document for user sign-in (a `GET` of its `/.well-known/openid-configuration` returns 404, [[09 - Identity Providers and the Role Map]]), and Kratos's `github` provider is an OAuth 2.0 integration that reads the user from GitHub's API. Trust in GitHub therefore rests on TLS to `github.com` and `api.github.com`, the registered OAuth app's client secret, and the stable numeric user ID Kratos uses as the subject. There are no ID token signatures to check. If Grafana and Airflow are connected to Hydra through OIDC (one of the options in [[09 - Grafana and Airflow via OIDC]]), they trust Hydra through discovery from a configured issuer URL under `sanskararora.in`, which makes the Hydra hostname and its TLS certificate part of the trust root: changing the issuer URL later breaks every client.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every login fails right after the IdP rotated keys | The RP pinned keys instead of trusting the `jwks_uri`, or caches the JWKS without refetching on an unknown `kid` |
| "issuer did not match" at startup | Issuer configured with a different trailing slash, scheme, host or port than the IdP's `issuer` value; they must be byte-for-byte identical |
| Tokens from a stranger's IdP are accepted | The RP derives the issuer from the token or from user input instead of an allowlist |
| SAML logins fail after a date nobody remembers | Metadata `validUntil` passed, or the IdP rolled its signing certificate and the SP's copy of the metadata is stale |
| Discovery works in a test, fails in production | Certificate verification disabled in the test, or the issuer URL differs between environments |
| A partner's IdP can log in your own employees | The trust agreement's user population is not enforced in configuration ([[07 - Social, Enterprise and B2B SSO]]) |

## Debugging

- **Fetch the discovery document yourself.** `curl -s https://auth.example.com/.well-known/openid-configuration | jq .issuer` and compare it byte for byte with your configuration.
- **Match the token to a key.** Decode the ID token header ([[02 - Inspecting and Validating Tokens Safely]]), note `kid`, and find it in the JWKS. If it is missing, the IdP rotated or you are looking at the wrong issuer.
- **Record key thumbprints, not only `kid`s.** When an incident involves "a key", the RFC 7638 thumbprint identifies it unambiguously.
- **Check certificate chains.** `openssl s_client -connect auth.example.com:443 -servername auth.example.com` shows what the RP's TLS stack sees.
- **For SAML, read `validUntil`, `cacheDuration` and the `<KeyDescriptor>` certificates** of the metadata your SP actually loaded, not the copy on the wiki.

## When to use which trust model

| Situation | Choice |
|---|---|
| A handful of IdPs you know (your own Hydra, GitHub, a few customers) | Bilateral: an allowlist of issuers in configuration, discovery from each configured issuer, JWKS by location |
| Customer IdPs added by your sales process | Bilateral per customer, created by an administrator from metadata the customer sends, stored per tenant (Polis) |
| Many organisations that must trust each other without pairwise contracts | A multilateral federation with signed metadata aggregates (SAML) or OpenID Federation, if your products support it |
| Machines asserting identity to you with JWTs | Explicitly registered issuers and keys (Hydra's JWT bearer trust, or workload identity in [[03 - CI and CD Workload Identity Federation]]) |
| "Accept any IdP the user names" | Do not, unless the only thing a login proves is "controls this IdP account", and nothing is authorised from it |

## Key takeaways

- Federation trust has three layers: an agreement on who may assert what for whom, identifiers and keys exchanged over a secure channel, and runtime checks on each assertion.
- The configured issuer is the root of OIDC trust; the discovery document's `issuer` and every token's `iss` must equal it exactly. TLS to the issuer's host is the anchor under it.
- Metadata says how to talk to an IdP, not whether to believe it. Permission comes from your allowlist.
- Trust a key location (`jwks_uri`, or signed SAML metadata), refetch on unknown `kid`, and identify keys by thumbprint. Pinning keys breaks rollover.
- An RP that trusts whatever issuer a token names accepts tokens from anyone who can run an IdP; every signature check can pass while the trust decision is wrong.
- Multilateral trust needs a federation authority; OpenID Federation 1.0 (Final, February 2026) standardises it for OIDC, but check product support.
- Hydra publishes and rotates keys by key set; Kratos and Polis trust upstream IdPs only through explicit per-provider configuration.

## Common misconceptions

- **"The token is signed, so it is trustworthy."** Signed by whom? A valid signature from an untrusted issuer proves nothing.
- **"The discovery document tells me the IdP is legitimate."** It tells you how to talk to whoever answered at that URL. The URL and its certificate are what you trust.
- **"Pinning the IdP's key is extra security."** It turns every key rotation into an outage and tempts teams to stop rotating.
- **"The `kid` points to the key."** It selects among keys you already trust; it never adds one.
- **"Inside one company we do not need a trust agreement."** NIST requires one anyway, possibly an internal document, because it is where the user population and attribute rules are written down.

## Self-check questions

1. In step 3 of the demo, Mallory served Hydra's genuine discovery document. Why was it rejected, and which rule did it?
2. In step 4b every cryptographic check passed. What was the actual mistake?
3. Why did the token in 4d, which carried the `kid` of Hydra's real key, still fail?
4. Why did the pinned RP in step 6 reject a genuine token, and what should it have done?
5. What is the difference between discovery and registration, in NIST's terms?
6. A SAML metadata file has no signature. Under what condition is that acceptable according to the SAML metadata specification?

> [!success]- Answers
> 1. The document's `issuer` was `https://auth.example.com:20100/`, but it was fetched from `https://idp.example.net:20131/`. OIDC Discovery §4.3 requires the returned issuer to be identical to the URL prefix used to fetch it.
> 2. The RP accepted an issuer it had never agreed to trust, by taking the issuer from the token itself. It should accept only issuers on a configured allowlist.
> 3. The `kid` only selects a key from the trusted set. It selected Hydra's key, and Mallory's signature does not verify with Hydra's public key.
> 4. Hydra started signing with a newly created key whose `kid` was not in the pinned set. It should trust the `jwks_uri` named by the trusted discovery document and refetch the JWKS (rate-limited) when it sees an unknown `kid`.
> 5. Discovery is the RP establishing the IdP's identifiers and keys; registration is the IdP establishing the RP's. Both must happen over a secure channel defined by the trust agreement.
> 6. When the relying party obtains it directly from the publishing entity, with no intermediaries, over a secure channel with the entity authenticated by other means (for example TLS). Otherwise at least the root element should be signed.

## Exercises

1. Change `ISSUER` in `trust.py` to the same URL without the trailing slash and run it. Explain the error and fix it the right way.
2. Add a JWKS cache with a minimum refetch interval to the "refetch" RP, and show that a burst of tokens with random `kid`s causes at most one refetch per interval.
3. Make Mallory's token carry a `jku` header pointing at her JWKS and write the RP check that ignores it.
4. Write the trust agreement, in one page, for the homelab's GitHub sign-in: population of users, attributes, assurance, and what happens when a GitHub account is deleted.

## What changed in your mental model?

Before: federation security is cryptography, and a valid signature is the goal. After: the cryptography only connects a token to a key; the security is in deciding which issuers you trust, getting their keys from a place you trust over a channel you trust, and letting keys change without changing that decision. The most dangerous RP is one whose every check passes against the wrong issuer.

## Can you explain this to a teammate?

A teammate proposes "support any OIDC provider: users type their email, we discover the IdP from the domain and log them in". Explain in two minutes, using step 4b of the demo, why that RP accepts tokens from anyone, and what would have to be true for the idea to be safe. Use *issuer*, *allowlist*, *discovery* and *trust agreement*.

## Red-team this design

> An internal tool trusts the company IdP. To survive IdP outages it copies the IdP's current public key into its config file and verifies ID tokens offline with it. To support partner logins it also accepts any ID token whose `iss` ends in `.partner-idp.example.net`, fetching that issuer's JWKS on demand. During setup, the team disabled TLS verification because of a proxy, and the setting stayed. The tool trusts the `email` claim to find the user's account.

What can go wrong?

> [!success]- Discussion
> - **Pinned key:** the next IdP key rotation locks everyone out, or the IdP stops rotating to avoid that.
> - **Suffix-matched issuers:** anyone who can get a hostname under that suffix (a forgotten DNS record, a partner's test tenant) runs a trusted IdP. NIST forbids wildcards for identifiers. Use an exact allowlist.
> - **TLS verification disabled:** an attacker on the network can serve their own discovery document and JWKS for any issuer, so every check after that is meaningless.
> - **Email as the account key:** two issuers can assert the same email; partners can assert addresses in your domain. Use `iss` plus `sub` ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]).
> - **No trust agreement:** nobody decided which partner users may log in or what they may do.

## Common interview and system-design question

*"How does an OIDC relying party know an ID token is genuine, and what happens when the IdP rotates its keys?"* A strong answer starts from the configured issuer and TLS, explains discovery and the exact issuer match, the JWKS at `jwks_uri`, `kid` selection and signature verification, then `iss`, `aud`, `exp` and `nonce`. For rotation it describes publishing the new key before using it, refetching on unknown `kid` with rate limiting, and keeping old keys published until their tokens expire. Strong candidates mention mix-up attacks with several IdPs and why the issuer must come from configuration, never from the token.

## What to build next

Do the exercises, then read [[04 - JIT Provisioning, Account Linking and Domain Claiming]]: once you trust an issuer, you still have to decide which local account its users map to.

**Next:** [[04 - JIT Provisioning, Account Linking and Domain Claiming]]
