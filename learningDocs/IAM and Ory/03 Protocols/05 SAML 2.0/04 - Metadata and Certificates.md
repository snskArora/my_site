#iam-ory #protocols

# Metadata and certificates

> [!abstract] What you will learn
> - What SAML metadata is: one XML document per entity listing its entity ID, endpoints, supported formats and keys.
> - How to read real IdP metadata (Keycloak 26.8.2) and real SP metadata (`crewjam/saml` v0.6.3), and what each attribute promises.
> - Signing keys versus encryption keys, and what an encrypted assertion looks like on the wire.
> - What the metadata spec says about trust, caching (`validUntil`, `cacheDuration`) and signed metadata.
> - Why certificates in SAML metadata are just key containers, and why expiry dates are mostly not enforced.
> - How to roll over an IdP signing key without an outage, demonstrated wrong (instant switch, SP breaks) and right (publish, then switch, then retire).

## The problem

Every SAML check depends on configuration agreed before the first login: which entity ID to expect, which URL to send requests to, which URL may receive assertions, and above all which public key verifies the IdP's signatures. Get the key wrong and nothing works; get it from the wrong place and Mallory's forged responses work ([[02 - XML and XML Signatures for Non-XML People]]). And keys change: certificates expire, keys leak, IdPs migrate. In OIDC, a relying party (RP) refetches the IdP's JWKS (JSON Web Key Set) and picks up new keys on its own ([[03 - Discovery, JWKS and Key Rotation]]). In SAML, a new signing key often means a support ticket for every connected SP. This chapter shows what is in metadata and how to rotate keys without breaking anyone.

## What metadata contains

SAML metadata ([saml-metadata-2.0-os](https://docs.oasis-open.org/security/saml/v2.0/saml-metadata-2.0-os.pdf)) describes an entity in an `EntityDescriptor`: its `entityID` and one role descriptor per role it plays. "A single entity may act in many different roles" (§2.3.2), but in browser SSO you meet two: `IDPSSODescriptor` and `SPSSODescriptor`.

| Element or attribute | In | Meaning |
|---|---|---|
| `entityID` | Both | The unique name of the entity; must match `Issuer` in messages |
| `validUntil`, `cacheDuration` | Both | "the expiration time of the metadata" and "the maximum length of time a consumer should cache" it (§2.3.2) |
| `KeyDescriptor use="signing"` / `"encryption"` | Both | Keys used to sign, or to receive encrypted keys. No `use` means both (§2.4.1.1, as amended by errata E62) |
| `SingleSignOnService` | IdP | Where to send `AuthnRequest`s, one per binding |
| `WantAuthnRequestsSigned` | IdP | The IdP requires signed requests; "If omitted, the value is assumed to be false" (§2.4.3) |
| `AssertionConsumerService` | SP | Indexed endpoints that receive responses, one per binding |
| `AuthnRequestsSigned`, `WantAssertionsSigned` | SP | The SP signs its requests; the SP requires signed assertions (§2.4.4) |
| `SingleLogoutService` | Both | Where logout messages go ([[09 - Single Logout and Its Limits]]) |
| `ArtifactResolutionService` | Both | SOAP (XML messaging over HTTP) endpoint that turns artifacts into messages ([[05 - Bindings - Redirect, POST and Artifact]]) |
| `NameIDFormat` | Both | Supported identifier formats ([[03 - Assertions, Subjects, NameID and Conditions]]) |

### Trust in metadata itself

The spec lists three sources of trust for a metadata document: a signed DNS zone, an XML signature on the document, and TLS authentication of the URL it came from. "Post-processing of the metadata document MUST include signature processing at the XML-document level and MAY include one of the other two processes", and consumers "MUST validate signatures, when present" ([saml-metadata §4.3.3](https://docs.oasis-open.org/security/saml/v2.0/saml-metadata-2.0-os.pdf)). Caching "MUST NOT exceed the validUntil or cacheDuration attribute", and once expired "the consumer MUST retrieve a fresh copy" (§4.3.1). Federations such as eduGAIN follow this to the letter: one signed aggregate, a short `validUntil` ([[01 - Why Enterprises Still Use SAML]]). Bilateral enterprise setups usually do not: the IdP's metadata is unsigned and someone pastes it into an admin console once.

## Seeing it: metadata, encryption and a key rollover

The demo uses the shared harness (`demos/03-protocols/05-00-saml-lab/`: Keycloak 26.8.2 from the official distribution on OpenJDK 21, the Go SP on `github.com/crewjam/saml` v0.6.3, Python 3.13 helpers). It:

1. prints Keycloak's IdP metadata and the SP's metadata;
2. registers the SP in Keycloak by uploading the SP's metadata (Keycloak's client import converter), keeps Keycloak's defaults, and logs in once to show the encrypted assertion that results;
3. rolls the IdP's signing key over twice: once wrong, once right, logging in after every step and printing which key signed the response.

`run.sh` (the helpers in `md.py` call the Keycloak admin REST API to add, activate and disable RSA key providers, and use `openssl x509` for fingerprints):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
source ../05-00-saml-lab/env.sh
trap cleanup EXIT
rm -rf "$RUN"
kc_start > /dev/null
sp_start app 20610
echo "== 1. IdP metadata (Keycloak descriptor), certificates shortened"
python3 md.py show "$RUN/idp-metadata.xml"
echo "== 2. SP metadata (crewjam/saml)"
curl -sf "${RESOLVE[@]}" http://app.example.com:20610/saml/metadata > "$RUN/sp-metadata.xml"
python3 md.py show "$RUN/sp-metadata.xml"
echo "== 3. Keycloak builds the client from the SP metadata (defaults kept)"
python3 "$LAB/setup.py" client http://app.example.com:20610/saml/metadata
echo "   the SP listed an encryption key, so the assertion arrives encrypted to it:"
python3 md.py encrypted
python3 "$LAB/setup.py" client http://app.example.com:20610/saml/metadata saml.encrypt=false > /dev/null
echo "== 4. Certificates the SP trusts (from the IdP metadata it loaded at start)"
python3 md.py keys "$RUN/idp-metadata.xml"
python3 md.py keycloak_keys
python3 md.py login "login with the original key"
echo "== 5. Rollover done wrong: a new key becomes active at once"
python3 md.py add_key rsa-new 200 true
python3 md.py keycloak_keys
python3 md.py login "login, SP still has the old metadata"
tail -1 "$RUN/app.log"
echo "== 6. Rollover done right, step 1: publish the new key as passive"
python3 md.py set_active rsa-new false
python3 md.py keycloak_keys
idp_metadata
echo "   IdP metadata now lists:"
python3 md.py keys "$RUN/idp-metadata.xml"
sp_stop_all; sp_start app 20610
python3 md.py login "login, SP reloaded metadata, old key still signing"
echo "== 7. Step 2: activate the new key (SP already trusts it)"
python3 md.py set_active rsa-new true
python3 md.py keycloak_keys
python3 md.py login "login signed with the new key"
echo "== 8. Step 3: retire the old key"
python3 md.py disable rsa-generated
python3 md.py keycloak_keys
idp_metadata
python3 md.py keys "$RUN/idp-metadata.xml"
python3 md.py login "login after the old key is gone"
echo "== SP log"
cat "$RUN/app.log"
```

Output, sections 1 and 2 (Keycloak 26.8.2, crewjam/saml v0.6.3, captured 2026-11-29; certificates shortened, the SP's encryption methods trimmed to two lines):

```text
== 1. IdP metadata (Keycloak descriptor), certificates shortened
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="http://idp.example.com:20600/realms/example">
  <md:IDPSSODescriptor WantAuthnRequestsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo>
        <ds:KeyName>nfzanOBRjYazFtR2zMclrIqodiSvX8UAnZE-zFet6nc</ds:KeyName>
        <ds:X509Data>
          <ds:X509Certificate>MIICnTCCAYUCBgGiJW3q9TAN...</ds:X509Certificate>
        </ds:X509Data>
      </ds:KeyInfo>
    </md:KeyDescriptor>
    <md:ArtifactResolutionService Binding="urn:oasis:names:tc:SAML:2.0:bindings:SOAP" Location="http://idp.example.com:20600/realms/example/protocol/saml/resolve" index="0"/>
    <md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="http://idp.example.com:20600/realms/example/protocol/saml"/>
    <md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="http://idp.example.com:20600/realms/example/protocol/saml"/>
    <md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Artifact" Location="http://idp.example.com:20600/realms/example/protocol/saml"/>
    <md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:SOAP" Location="http://idp.example.com:20600/realms/example/protocol/saml"/>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:2.0:nameid-format:persistent</md:NameIDFormat>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:2.0:nameid-format:transient</md:NameIDFormat>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified</md:NameIDFormat>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="http://idp.example.com:20600/realms/example/protocol/saml"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="http://idp.example.com:20600/realms/example/protocol/saml"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:SOAP" Location="http://idp.example.com:20600/realms/example/protocol/saml"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Artifact" Location="http://idp.example.com:20600/realms/example/protocol/saml"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>
== 2. SP metadata (crewjam/saml)
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" validUntil="2026-12-01T03:51:31.638Z" entityID="http://app.example.com:20610/saml/metadata">
  <SPSSODescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" validUntil="2026-12-01T03:51:31.638Z" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol" AuthnRequestsSigned="true" WantAssertionsSigned="true">
    <KeyDescriptor use="encryption">
      <KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#">
        <X509Data xmlns="http://www.w3.org/2000/09/xmldsig#">
          <X509Certificate xmlns="http://www.w3.org/2000/09/xmldsig#">MIIDFTCCAf2gAwIBAgIUPjl4...</X509Certificate>
        </X509Data>
      </KeyInfo>
      <EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
      ...
      <EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>
      <EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#rsa-oaep"/>
    </KeyDescriptor>
    <KeyDescriptor use="signing">
      <KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#">
        <X509Data xmlns="http://www.w3.org/2000/09/xmldsig#">
          <X509Certificate xmlns="http://www.w3.org/2000/09/xmldsig#">MIIDFTCCAf2gAwIBAgIUPjl4...</X509Certificate>
        </X509Data>
      </KeyInfo>
    </KeyDescriptor>
    <SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="http://app.example.com:20610/saml/slo" ResponseLocation="http://app.example.com:20610/saml/slo"/>
    <SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="http://app.example.com:20610/saml/slo" ResponseLocation="http://app.example.com:20610/saml/slo"/>
    <NameIDFormat>urn:oasis:names:tc:SAML:2.0:nameid-format:transient</NameIDFormat>
    <AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="http://app.example.com:20610/saml/acs" index="1"/>
    <AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Artifact" Location="http://app.example.com:20610/saml/acs" index="2"/>
  </SPSSODescriptor>
</EntityDescriptor>
```

### Reading the metadata

- **Keycloak's IdP metadata is unsigned and has no `validUntil` or `cacheDuration`.** Nothing in the document tells a consumer how long to trust it. Trust has to come from fetching it over HTTPS from a URL you trust (the demo uses plain HTTP on localhost only), or from someone reviewing it before import. Section 4.3.3 expects document-level signature processing; in bilateral setups like this one, that does not happen.
- **One signing key, named by `KeyName`.** The `KeyName` is Keycloak's key ID, the same value it puts in each response's `KeyInfo` ([[06 - SP-Initiated SSO Annotated]]). Keycloak publishes no encryption key in its IdP metadata.
- **`WantAuthnRequestsSigned="true"`**: the realm descriptor advertises this for the whole realm; it was fetched before any client existed. Whether Keycloak actually demands a signature is the per-client setting `saml.client.signature`, which section 3 shows being set from the SP's `AuthnRequestsSigned="true"`.
- **Endpoints for every binding.** Redirect, POST, SOAP and Artifact for SSO and logout, all on one URL.
- **The SP's metadata has a `validUntil` two days out.** `crewjam/saml` sets it from `DefaultValidDuration = time.Hour * 24 * 2` (`service_provider.go`). It also lists one certificate twice: `use="encryption"`, with the algorithms it can decrypt, and `use="signing"`.
- **Both ACS endpoints share one URL** and differ by binding and `index`.

Output, sections 3 to 8 and the SP log:

```text
== 3. Keycloak builds the client from the SP metadata (defaults kept)
client http://app.example.com:20610/saml/metadata registered from its metadata
  {"saml.assertion.signature": "true", "saml.authnstatement": "true", "saml.client.signature": "true", "saml.encrypt": "true", "saml.server.signature": "true", "saml.server.signature.keyinfo.ext": "false", "saml.signature.algorithm": "RSA_SHA256", "saml_artifact_binding_url": "http://app.example.com:20610/saml/acs", "saml_assertion_consumer_url_post": "http://app.example.com:20610/saml/acs", "saml_name_id_format": "transient", "saml_single_logout_service_url_post": "http://app.example.com:20610/saml/slo", "saml_single_logout_service_url_redirect": "http://app.example.com:20610/saml/slo"}
  redirectUris ['http://app.example.com:20610/saml/acs', 'http://app.example.com:20610/saml/acs']
   the SP listed an encryption key, so the assertion arrives encrypted to it:
<saml:EncryptedAssertion>
  <xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#" Type="http://www.w3.org/2001/04/xmlenc#Element">
    <xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
    <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
      <xenc:EncryptedKey>
        <xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#rsa-oaep">
          <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
          <xenc11:MGF xmlns:xenc11="http://www.w3.org/2009/xmlenc11#" Algorithm="http://www.w3.org/2009/xmlenc11#mgf1sha256"/>
        </xenc:EncryptionMethod>
        <xenc:CipherData>
          <xenc:CipherValue>thtspkqP5xTB6TO/uFy+4x0i...</xenc:CipherValue>
        </xenc:CipherData>
      </xenc:EncryptedKey>
    </ds:KeyInfo>
    <xenc:CipherData>
      <xenc:CipherValue>euKUablUiN6DdWSpBDtfGZRh...</xenc:CipherValue>
    </xenc:CipherData>
  </xenc:EncryptedData>
</saml:EncryptedAssertion>
   -> HTTP 200, hello from app.example.com
== 4. Certificates the SP trusts (from the IdP metadata it loaded at start)
   use=signing  CN=example  notAfter=Nov 29 03:51:30 2036 GMT  sha256=6E:C9:30:1F:B4:12:4C:8D...
   RSA-OAEP  use=ENC  status=ACTIVE   priority=100  kid=WRH7TZgtrGc-vmRV
   RS256     use=SIG  status=ACTIVE   priority=100  kid=nfzanOBRjYazFtR2
   login with the original key: response signed by sha256=6E:C9:30:1F:B4:12:4C:8D... -> HTTP 200, hello from app.example.com
== 5. Rollover done wrong: a new key becomes active at once
   RSA-OAEP  use=ENC  status=ACTIVE   priority=100  kid=WRH7TZgtrGc-vmRV
   RS256     use=SIG  status=ACTIVE   priority=200  kid=I5bAr4d9x9rt0OH-
   RS256     use=SIG  status=ACTIVE   priority=100  kid=nfzanOBRjYazFtR2
   login, SP still has the old metadata: response signed by sha256=E6:95:56:12:D3:EB:75:A4... -> HTTP 403, Forbidden
[app] REJECTED /saml/acs: cannot validate signature on Response: Could not verify certificate against trusted certs
== 6. Rollover done right, step 1: publish the new key as passive
   RSA-OAEP  use=ENC  status=ACTIVE   priority=100  kid=WRH7TZgtrGc-vmRV
   RS256     use=SIG  status=PASSIVE  priority=200  kid=I5bAr4d9x9rt0OH-
   RS256     use=SIG  status=ACTIVE   priority=100  kid=nfzanOBRjYazFtR2
   IdP metadata now lists:
   use=signing  CN=example  notAfter=Nov 29 03:51:30 2036 GMT  sha256=6E:C9:30:1F:B4:12:4C:8D...
   use=signing  CN=example  notAfter=Nov 29 03:51:33 2036 GMT  sha256=E6:95:56:12:D3:EB:75:A4...
   login, SP reloaded metadata, old key still signing: response signed by sha256=6E:C9:30:1F:B4:12:4C:8D... -> HTTP 200, hello from app.example.com
== 7. Step 2: activate the new key (SP already trusts it)
   RSA-OAEP  use=ENC  status=ACTIVE   priority=100  kid=WRH7TZgtrGc-vmRV
   RS256     use=SIG  status=ACTIVE   priority=200  kid=I5bAr4d9x9rt0OH-
   RS256     use=SIG  status=ACTIVE   priority=100  kid=nfzanOBRjYazFtR2
   login signed with the new key: response signed by sha256=E6:95:56:12:D3:EB:75:A4... -> HTTP 200, hello from app.example.com
== 8. Step 3: retire the old key
   RSA-OAEP  use=ENC  status=ACTIVE   priority=100  kid=WRH7TZgtrGc-vmRV
   RS256     use=SIG  status=ACTIVE   priority=200  kid=I5bAr4d9x9rt0OH-
   RS256     use=SIG  status=DISABLED priority=100  kid=nfzanOBRjYazFtR2
   use=signing  CN=example  notAfter=Nov 29 03:51:33 2036 GMT  sha256=E6:95:56:12:D3:EB:75:A4...
   login after the old key is gone: response signed by sha256=E6:95:56:12:D3:EB:75:A4... -> HTTP 200, hello from app.example.com
== SP log
[app] listening on http://app.example.com:20610 (entityID http://app.example.com:20610/saml/metadata)
[app] ACCEPTED assertion ID_cd9608b5-137d-42f1-a43d-8db9b102fc96 for NameID "G-64b20544-1171-48b5-8cb6-6a745d04f2b3"
[app] ACCEPTED assertion ID_a70dcbbe-57af-4318-a14f-7eff282fd2d6 for NameID "G-60350414-36d5-4342-8c81-dd615a863284"
[app] REJECTED /saml/acs: cannot validate signature on Response: Could not verify certificate against trusted certs
[app] listening on http://app.example.com:20610 (entityID http://app.example.com:20610/saml/metadata)
[app] ACCEPTED assertion ID_28feb6e1-3e9f-4bb4-b4fb-0c832fb4e72d for NameID "G-b512f057-7bf9-465c-a4ff-1c79e27ff9f2"
[app] ACCEPTED assertion ID_3ffae3d3-02e5-424e-894d-954d094ebd09 for NameID "G-db2ce83b-899a-423a-aade-b11f4e6b34d9"
[app] ACCEPTED assertion ID_7d36acdd-394e-4456-81ea-b0874395872e for NameID "G-fc297830-b053-4188-ad5d-75836941455d"
```

A second run produced the same sequence of accepts and the one reject; key IDs, fingerprints, dates and assertion IDs are random per run.

### Reading the rollover

**Section 3: metadata drives configuration.** Keycloak turned the SP's metadata into a client: ACS and logout URLs, "client signature required" (`saml.client.signature`, which matches the SP's `AuthnRequestsSigned="true"`), and `saml.encrypt: true` because the SP published an encryption key. The resulting assertion is an `EncryptedAssertion`: the assertion is encrypted with a fresh AES-256-GCM key, and that key is wrapped with RSA-OAEP (SHA-256 digest, MGF1 with SHA-256) to the SP's certificate. Only the SP can read the NameID and attributes, so the browser and anything logging form posts cannot. The rest of the demo turns encryption off to keep the messages readable.

**Section 4: the baseline.** The SP trusts one certificate, fingerprint `6E:C9...`, and the response was signed with it. Keycloak's self-signed realm certificate is valid for ten years (`notAfter ... 2036`).

**Section 5: the wrong way.** A new RSA key with higher priority became active at once. Keycloak immediately signed with it (`E6:95...`), and the SP, still holding the old metadata, rejected the login: "Could not verify certificate against trusted certs". In production this is an outage for every SP at the same moment.

**Sections 6 to 8: the right way.**
1. The new key was added as **passive**. Keycloak kept signing with the old key but **published both certificates** in its metadata. The SP reloaded metadata and logins kept working, signed by `6E:C9...`.
2. The new key was activated. Responses are now signed by `E6:95...`, and the SP accepts them because it already trusts that key.
3. The old key was disabled and disappears from metadata. Logins still work.

This works because a relying party should accept any listed key: errata E68 added to §2.4.1.1 that "multiple `<KeyDescriptor>` elements with the same use attribute (or no such attribute) indicates that any of the included keys may be used by the containing role", and "A relying party SHOULD allow for the use of any of the included keys" ([Errata 05, E68](https://docs.oasis-open.org/security/saml/v2.0/errata05/os/saml-v2.0-errata05-os.html)). `crewjam/saml` collects every signing certificate from the IdP's descriptor (`getIDPSigningCerts` in `service_provider.go`).

## Certificates are key containers

SAML metadata wraps keys in X.509 certificates, but the spec deliberately gives the certificate no meaning. Errata E69: "no implications of including an X.509 certificate by value or reference are to be assumed. Its validity period, extensions, revocation status, and other relevant content may or may not be enforced, at the discretion of the relying party" ([Errata 05, E69](https://docs.oasis-open.org/security/saml/v2.0/errata05/os/saml-v2.0-errata05-os.html)). Most IdPs use self-signed certificates, like Keycloak's `CN=example`. Trust comes from the metadata channel, not from a CA chain.

> [!info] Standard versus implementation: certificate expiry
> The spec leaves expiry enforcement to the relying party. `crewjam/saml` v0.6.3 does enforce the validity period by default (`IgnoreCertificateExpiry` turns it off), as do some other SPs; many do not. In [[08 - SAML Validation Rules]] a freshly generated Keycloak certificate caused "Cert is not valid at this time" when the SP clock was behind. Know what your SP does, and keep IdP certificate dates sane.

## Encryption keys

An SP that publishes a `use="encryption"` key receives `EncryptedAssertion`s (or encrypted NameIDs and attributes). Encryption hides assertion contents from the browser, from browser extensions and from logs of form posts. It does not replace signatures: an encrypted, unsigned assertion proves nothing about who made it.

- Prefer AES-GCM over AES-CBC. CBC has no integrity protection, and padding-oracle attacks against XML Encryption in CBC mode are a known class. `crewjam/saml` advertises both and offers `RequireSignedResponseForCBC` to accept CBC only inside a signed response. Keycloak chose AES-256-GCM here.
- Encryption key rollover runs in the opposite direction: the SP publishes a second encryption key, keeps decrypting with both (`DecryptionKeys` in `crewjam/saml`), and retires the old one only when no IdP still uses it.

## Rollover playbook

```mermaid
sequenceDiagram
    participant IdP as IdP
    participant SP as Every SP
    IdP->>IdP: 1. Generate new key, passive (not signing)
    IdP->>SP: 2. Publish metadata with old and new certificate
    SP->>SP: 3. Refresh metadata (automatic, or ticket per SP)
    Note over IdP,SP: Wait until every SP has refreshed
    IdP->>IdP: 4. Activate new key
    Note over IdP,SP: Wait out the cache period again
    IdP->>IdP: 5. Remove old key
    IdP->>SP: 6. Publish metadata with new certificate only
```

1. Overlap is everything: publish first, sign later, remove last.
2. The waiting time is the longest time any SP caches metadata. SPs that imported metadata by hand cache it forever, so they need a ticket each.
3. An IdP signing with a leaked key cannot wait; emergency rotation is an outage for manually configured SPs, which is why automatic metadata refresh matters.

## How it looks in Ory

Ory Polis is the SAML SP in the open-source stack, so it holds each customer IdP's metadata and must be updated when a customer rotates keys ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[Lab 13 - SAML SSO Through Polis]]). Hydra's own signing keys are JWKs, published at `/.well-known/jwks.json`, and Hydra signs with the newest key immediately after creation, as shown in [[12 - JWT Algorithms, Keys and JWKS]]; that is safe only because OIDC clients refetch the JWKS on an unknown `kid`. SAML SPs usually do not refetch, so the publish-then-activate order in this chapter is the one to follow for anything SAML.

> [!question] Verify against current documentation
> Whether a Polis connection can refresh customer metadata automatically from a URL, or only stores an uploaded copy, depends on the Polis version and connection settings. Check before relying on automatic rollover.

## In the homelab

The homelab has no SAML today. If the capstone federates a SAML IdP through Polis, store the IdP metadata URL (not just a pasted copy), add a calendar reminder for the IdP certificate's expiry, and test a rollover with the IdP's passive-key feature before the real one.

## Failure modes

| Symptom | Likely cause |
|---|---|
| All logins fail at once with "could not verify certificate" | IdP switched signing keys before SPs refreshed metadata |
| Logins fail on one date years after setup | Certificate expired and the SP enforces expiry |
| Some SPs fail after rotation, others not | Only SPs with automatic metadata refresh picked up the new key |
| SP cannot decrypt assertions after SP key change | IdP still encrypts to the old SP certificate; keep old decryption key until IdP updates |
| IdP rejects `AuthnRequest`s after SP key change | IdP has the old SP signing certificate |
| Federation metadata refresh fails | `validUntil` passed, aggregate signature cannot be verified with the pinned federation certificate |

## Debugging

- Compare fingerprints: the certificate in the failing response's `KeyInfo` against every certificate in the SP's copy of IdP metadata (`openssl x509 -noout -fingerprint -sha256`), as the demo's `md.py` does.
- Check which metadata copy the SP actually loaded and when.
- For encryption failures, check which SP certificate the `EncryptedKey` was made for, and which decryption keys the SP has.
- Keep the IdP's key list visible (Keycloak: realm keys, with active, passive and disabled status, as printed in the demo).

## When to use which trust setup

| Situation | Setup |
|---|---|
| Federation membership | Signed aggregate, pinned federation certificate, refresh within `validUntil` |
| One enterprise customer | Fetch IdP metadata over HTTPS from the customer's URL, review once, refresh on a schedule |
| Customer can only email a file | Import by hand, record certificate expiry, agree on a rollover procedure in writing |
| Sensitive attributes in assertions | Add an SP encryption key, AES-GCM |

## Key takeaways

- Metadata lists an entity's ID, endpoints, formats and keys; it is the root of all SAML trust.
- Keycloak's IdP metadata is unsigned with no expiry, so trust rests on how you obtain it; federations sign aggregates and set `validUntil`.
- Certificates in metadata are key containers; expiry enforcement is up to the SP.
- An SP encryption key in metadata makes Keycloak encrypt assertions (AES-256-GCM, key wrapped with RSA-OAEP); encryption is not a substitute for signatures.
- Switching an IdP signing key at once broke the SP; publishing the new key passive first, then activating, then retiring kept every login working.
- SPs should accept any listed signing key (errata E68), which is what makes overlap-based rollover possible.

## Common misconceptions

- **"The certificate in the response tells the SP which key to trust."** Only metadata does.
- **"SAML certificates must come from a public CA."** Self-signed is normal; the metadata channel provides trust.
- **"An expired IdP certificate means the signatures are invalid."** Only if the SP enforces expiry. Plan for both behaviours.
- **"Encrypting the assertion makes signing optional."** Anyone with the SP's public certificate can encrypt.

## Self-check questions

1. Which three sources of trust does the metadata spec list for a metadata document, and which one does it make mandatory?
2. What did Keycloak do differently when the SP's metadata contained a `use="encryption"` key?
3. In section 5 of the demo, why did the SP reject a correctly signed response?
4. Why did the login in section 7 succeed even though the SP was not restarted after the key was activated?
5. What does errata E69 say about certificate validity periods?
6. During an SP encryption key rollover, which party must keep the old key, and for how long?

> [!success]- Answers
> 1. A signed DNS zone, an XML signature on the document, and TLS authentication of the URL. Document-level signature processing is the MUST; the others are optional.
> 2. It set `saml.encrypt` to true on the imported client and sent an `EncryptedAssertion` (AES-256-GCM content key wrapped with RSA-OAEP to the SP's certificate).
> 3. It was signed with a key the SP had never seen: the SP's copy of the IdP metadata listed only the old certificate.
> 4. The SP had reloaded metadata in section 6, when the new key was already published as passive, so it already trusted both keys.
> 5. That including a certificate implies nothing: validity period, extensions and revocation "may or may not be enforced, at the discretion of the relying party".
> 6. The SP must keep the old decryption key until every IdP encrypting to it has picked up the new certificate.

## Exercises

1. Make the SP refresh IdP metadata every minute from Keycloak's descriptor URL instead of reading a file at start, then repeat section 5. How long is the outage now?
2. Sign the SP's metadata (`SignMetadata` in `crewjam/saml`) and inspect the signature. Which key signed it, and how would Keycloak know to trust it?
3. Rotate the SP's encryption key: publish two `use="encryption"` descriptors, give the SP both decryption keys, re-import into Keycloak, and confirm decryption works throughout.
4. Set Keycloak's AES-CBC option for this client (if available in your version) and enable `RequireSignedResponseForCBC` in the SP. Record which combinations succeed.

## What changed in your mental model?

Before: SAML trust is a certificate you paste into a form once. After: trust is a metadata document whose origin, signature and freshness all matter, and whose keys must be rotated with overlap because many SPs never refetch it. Certificates are just envelopes for keys, and encryption keys rotate in the opposite direction from signing keys.

## Can you explain this to a teammate?

Using sections 5 to 8 of the demo output, explain to a teammate in two minutes why the IdP team's "we rotated the key at midnight" took every SP down, and the three-step procedure that would have avoided it.

## Red-team this design

> A B2B SaaS lets each customer admin upload their IdP metadata in a self-service settings page. The SP accepts the file without a signature, stores it forever, and allows any customer to upload metadata whose `entityID` matches another customer's IdP "to support shared IdPs". When a signature fails, the support runbook says "ask the customer for the new certificate and paste it in".

What can go wrong?

> [!success]- Discussion
> - **Cross-tenant takeover:** a malicious customer admin uploads metadata claiming another customer's `entityID` with their own key, then signs assertions that log in as the victim tenant's users. Bind each connection to one tenant and never let entity IDs collide across tenants without verification.
> - **No refresh:** stored forever means every rotation is an outage and every expired certificate a ticket.
> - **Social engineering in the runbook:** "paste the new certificate" from an email or call lets Mallory, posing as the customer, install her key. Fetch from the customer's HTTPS metadata URL or verify out of band with a known contact.
> - **Fix:** per-tenant connections, metadata URL with scheduled refresh, change review for key changes, alerts on key changes, and Polis-style isolation of connections ([[01 - Ory Polis - Enterprise SSO as OAuth]]).

## Common interview and system-design question

*"How do you rotate a SAML IdP signing certificate used by hundreds of SPs without an outage?"* A strong answer explains that SPs trust keys from metadata, often cached indefinitely; proposes publishing the new key alongside the old one (passive), waiting for every SP to refresh (automatic metadata refresh where possible, tracked tickets where not), then signing with the new key, then removing the old one; mentions that relying parties should accept any listed key; distinguishes emergency rotation after compromise; and covers encryption key rotation in the other direction.

## What to build next

Read [[05 - Bindings - Redirect, POST and Artifact]] to see how the endpoints listed in metadata are used: the same message travels very differently depending on the binding.

**Next:** [[05 - Bindings - Redirect, POST and Artifact]]
