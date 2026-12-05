#iam-ory #protocols

# XML and XML signatures for non-XML people

> [!abstract] What you will learn
> - The four XML ideas SAML depends on: elements, attributes, namespaces and IDs, explained for someone who only knows JSON.
> - Why a signature over XML needs canonicalization (C14N), and what Exclusive Canonicalization does differently, shown with three serializations that hash to the same digest.
> - How an enveloped XML signature is built: `SignedInfo`, `Reference`, transforms, digest, signature value, `KeyInfo`.
> - The SAML profile of XML Signature: one reference, by ID, to the root of the signed element, with only two allowed transforms.
> - XML signature wrapping (XSW): a valid signature on one element while the application reads another, demonstrated against a naive verifier, a careful verifier and `crewjam/saml`.
> - The verification rules that prevent it, and why "use the element the signature check returned" is the rule that matters most.

## The problem

In [[11 - JWT Anatomy]] a signed token was three base64url strings joined by dots. The signature covers exact bytes, and the verifier gets the claims only by decoding those bytes. You cannot change what the application reads without changing what was signed.

SAML signs XML, and XML is different. The same document can be written in many byte-for-byte different ways that every XML parser treats as identical. A signature therefore covers a *canonical* form of part of a document, chosen by a reference inside the signature. The verifier has to answer two separate questions: "is this signature valid?" and "is the element I am about to trust the one that was signed?" Libraries answered only the first for years, and attackers exploited the gap. This chapter teaches enough XML to read every SAML message in the sub-module, then shows that gap on the wire.

## XML in five minutes

A `Response` from the captured run in [[06 - SP-Initiated SSO Annotated]], cut down to a skeleton (values shortened, most children and attributes removed):

```xml
<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"
                xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"
                ID="ID_b156..." InResponseTo="id-8a72..." Version="2.0">
  <saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer>
  <saml:Assertion ID="ID_233b..." Version="2.0">
    <saml:Subject>
      <saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient">G-667d...</saml:NameID>
    </saml:Subject>
  </saml:Assertion>
</samlp:Response>
```

| XML idea | Plain meaning | In the example |
|---|---|---|
| Element | A named node with children, like a JSON object key with a value | `<saml:Subject>...</saml:Subject>` |
| Attribute | A name-value pair inside the start tag; unordered | `Format="..."`, `ID="..."` |
| Text content | The string between tags | `G-667d...` |
| Namespace | A URI that qualifies element names, so `Assertion` from SAML cannot clash with another vocabulary's `Assertion` | `urn:oasis:names:tc:SAML:2.0:assertion` |
| Prefix | A local nickname for a namespace, declared with `xmlns:prefix="URI"`. Only the URI matters; `saml:` and `foo:` mean the same if bound to the same URI | `saml:`, `samlp:` |
| ID attribute | An attribute typed as `xs:ID` that names one element so others can point at it | `ID="ID_233b..."` |

Three consequences for security:

1. **Prefixes are not names.** Code that matches on the string `saml:Assertion` instead of (namespace URI, local name) can be fooled by a different prefix, or miss a legitimate one.
2. **Elements can appear in unexpected places.** SAML's schema has extension points (`Extensions`, `Advice`, signature `Object`) that accept arbitrary XML, so a second `Assertion` can sit somewhere a careless XPath `//Assertion` will find it.
3. **Many serializations, one meaning.** Attribute order, quote style, `<a></a>` versus `<a/>`, namespace declarations placed higher or lower, and unused namespace declarations all change the bytes but not the meaning.

SAML requires ID values to be unique and unpredictable: "the probability of two randomly chosen identifiers being identical MUST be less than or equal to 2^-128" ([saml-core-2.0-os §1.3.4](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)). Signatures point at IDs, and SPs use them for replay detection.

> [!warning] Trap: XML parsers and entities
> XML parsers can expand entities (`<!DOCTYPE>` declarations), fetch external resources and blow up on nested entity definitions. SAML messages never need a DTD (document type definition, the `<!DOCTYPE>` part). An SP must parse untrusted SAML with DTDs and external entities disabled. Go's `encoding/xml` and the `etree` library used here do not fetch external entities; check your platform's parser defaults.

## Canonicalization: one meaning, one byte string

A hash function sees bytes. To sign "the meaning" of an element, signer and verifier first turn it into one agreed byte string. That is canonicalization (C14N). Canonical XML 1.0 normalizes attribute order, quotes, empty-element syntax, line endings and namespace declarations. It also pulls in the namespace declarations inherited from ancestors, which causes a problem for SAML: an `Assertion` signed on its own, then embedded in a `Response` (or a SOAP envelope, the XML wrapper used by SAML's server-to-server messages), sees different ancestors.

Exclusive XML Canonicalization (W3C Recommendation, 18 July 2002) fixes that. Its abstract: some applications need "a digital signature over an XML payload (subdocument) in an XML message that will not break when that subdocument is removed from its original message and/or inserted into a different context. This requirement is satisfied by Exclusive XML Canonicalization" ([xml-exc-c14n](https://www.w3.org/TR/xml-exc-c14n/)). It includes only namespace declarations that are visibly used by the element or its descendants. SAML says implementations "SHOULD use Exclusive Canonicalization" for exactly this reason: "signatures created over SAML messages embedded in an XML context can be verified independent of that context" ([saml-core §5.4.3](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)).

## Anatomy of an enveloped signature

This is the `Signature` Keycloak put inside the assertion in the captured run of the demo from [[06 - SP-Initiated SSO Annotated]] (`demos/03-protocols/05-06-sp-initiated/output.txt`; values shortened by the demo script, other children elided with `...`; IDs, digests and signature values change on every run):

```xml
<saml:Assertion ID="ID_233b6048-f49d-401d-a336-7f619f90d53b" IssueInstant="2026-11-29T03:52:03.093Z" Version="2.0">
  <saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer>
  <dsig:Signature xmlns:dsig="http://www.w3.org/2000/09/xmldsig#">
    <dsig:SignedInfo>
      <dsig:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
      <dsig:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>
      <dsig:Reference URI="#ID_233b6048-f49d-401d-a336-7f619f90d53b">
        <dsig:Transforms>
          <dsig:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
          <dsig:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
        </dsig:Transforms>
        <dsig:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
        <dsig:DigestValue>wG2ASBbgm7Jsz4FFfq3bPG08LhvTwWW9IqUddEy+SSI=</dsig:DigestValue>
      </dsig:Reference>
    </dsig:SignedInfo>
    <dsig:SignatureValue>IFotTDF7h+p4LVmMTAIRozq6...</dsig:SignatureValue>
    <dsig:KeyInfo>
      <dsig:KeyName>p4q_Q3-OWJpUN7EPZZD-0d78OAgjhhHYGEsdc1A7ofA</dsig:KeyName>
      <dsig:X509Data>
        <dsig:X509Certificate>MIICnTCCAYUCBgGiJW5icTAN...</dsig:X509Certificate>
      </dsig:X509Data>
    </dsig:KeyInfo>
  </dsig:Signature>
  <saml:Subject>...</saml:Subject>
  ...
</saml:Assertion>
```

Verification is two steps, defined in XML Signature 1.1 ([xmldsig-core1 §3.2](https://www.w3.org/TR/xmldsig-core1/)):

1. **Reference validation.** Find the element whose ID is `ID_233b...`. Apply the transforms: the *enveloped-signature* transform "removes the whole Signature element containing T from the digest calculation" ([§6.6.4](https://www.w3.org/TR/xmldsig-core1/)), because a signature cannot contain its own hash; then exclusive C14N. Hash the result with SHA-256 and compare with `DigestValue`.
2. **Signature validation.** Canonicalize `SignedInfo` itself and verify `SignatureValue` over it with the IdP's public key.

```mermaid
flowchart LR
    A["Element with ID=ID_233b"] -->|"remove Signature, exc-c14n"| B["Canonical bytes"]
    B -->|"SHA-256"| C["DigestValue in Reference"]
    C --> D["SignedInfo"]
    D -->|"exc-c14n, RSA-SHA256 verify with IdP key from metadata"| E["SignatureValue"]
```

> [!danger] Production-critical: never trust `KeyInfo` by itself
> `KeyInfo` is a hint. Anyone can sign with their own key and put their own certificate there. The SP must verify with a key it obtained from the IdP's metadata, and treat an embedded certificate only as a way to pick among those trusted keys. SAML does not even require `KeyInfo` to be present ([saml-core §5.4.5](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)).

### SAML's profile of XML Signature

XML Signature allows many shapes. SAML narrows them ([saml-core §5.4](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)):

| Rule | Text |
|---|---|
| Enveloped only | "SAML assertions and protocols MUST use enveloped signatures" (§5.4.1) |
| One reference, to the root, by ID | "Signatures MUST contain a single `<ds:Reference>` containing a same-document reference to the ID attribute value of the root element of the assertion or protocol message being signed" (§5.4.2) |
| Exclusive C14N | SHOULD (§5.4.3) |
| Two transforms only | "SHOULD NOT contain transforms other than the enveloped signature transform ... or the exclusive canonicalization transforms"; verifiers "MAY reject" others (§5.4.4) |
| Position | The schema places `ds:Signature` right after `Issuer` in an `Assertion` (§2.3.3) or a protocol message (§3.2.1, §3.2.2) |
| Inheritance | An unsigned assertion inside a signed response can "inherit the signature from the enclosing element" (§5.3) |

Algorithms: the 2005 text says SAML processors "SHOULD support" RSA-SHA1 (§5.4.1). Modern deployments use RSA-SHA256, as Keycloak does above; reject SHA-1 where you can (`crewjam/saml` has `RejectSHA1Signatures`).

## Signature wrapping

XML Signature's own security considerations warn: "only what is signed is secure", and applications "should operate over the data that was transformed (including canonicalization) and signed, not the original pre-transformed data" ([xmldsig-core1 §8.1.1 and §8.1.3](https://www.w3.org/TR/xmldsig-core1/)). The W3C best-practices note describes a wrapping attack where the reference points at a copy "squirreled away in an Object element" and adds: "Best Practice 14: Applications: When checking a reference URI, don't just check the name of the element ... verifiers should check both the name and position of an element as part of signature verification" ([XML Signature Best Practices §3.1.5, W3C Working Group Note 11 April 2013](https://www.w3.org/TR/xmldsig-bestpractices/)).

In SAML terms: Mallory has one genuine, signed assertion, for her own account. She cannot forge a signature. But if the SP verifies "some signature in the document" and then reads "the first `Assertion`", she can add a forged unsigned assertion for Ravi where the SP reads, and move the genuine one somewhere the signature check still finds it.

```mermaid
flowchart TB
    subgraph W1["XSW variant 1"]
        R1["Response"] --> F1["Assertion ID=assertion-ravi, unsigned, NameID ravi"]
        R1 --> G1["Assertion ID=assertion-mallory, signed, NameID mallory"]
    end
    subgraph W2["XSW variant 2"]
        R2["Response"] --> E2["Extensions"] --> G2["Assertion ID=assertion-mallory, signed"]
        R2 --> F2["Assertion ID=assertion-ravi, unsigned"]
    end
```

## Seeing it: canonicalization and wrapping, offline

The program below (Go 1.27.4, `github.com/russellhaering/goxmldsig` v1.6.1, `github.com/beevik/etree` v1.8.1, `github.com/crewjam/saml` v0.6.3) does three things:

1. Canonicalizes the same assertion written three ways, with exclusive C14N.
2. Acts as an IdP with a throwaway RSA key and signs Mallory's assertion exactly as SAML prescribes.
3. Builds four responses (genuine, two wrapping variants, one tampered) and runs each through three verifiers:
   - **naive**: finds the first `Reference`, validates the element it points to, then reads `//Assertion/Subject/NameID` from the document;
   - **careful**: requires exactly one `Assertion` child of `Response`, validates it, and reads the NameID only from the element the validation returned;
   - **crewjam/saml**: the library's real `ParseXMLResponse`, with the IdP certificate as its trusted metadata.

The two verifier functions are the point of the demo (full program: `demos/03-protocols/05-02-xml-signatures/main.go`):

```go
// naive: "is there a valid signature somewhere?" then read the first Assertion.
func naive(k idpKeys, doc *etree.Element) string {
	ref := doc.FindElement("//Reference")
	id := strings.TrimPrefix(ref.SelectAttrValue("URI", ""), "#")
	signedEl := doc.FindElement("//*[@ID='" + id + "']")
	v := dsig.NewDefaultValidationContext(&dsig.MemoryX509CertificateStore{Roots: []*x509.Certificate{k.cert}})
	if _, err := v.Validate(signedEl); err != nil {
		return "REJECT: " + err.Error()
	}
	return "ACCEPT as " + doc.FindElement("//Assertion/Subject/NameID").Text()
}

// careful: use only the element the signature check returned.
func careful(k idpKeys, doc *etree.Element) string {
	assertions := doc.SelectElements("Assertion")
	if len(assertions) != 1 {
		return fmt.Sprintf("REJECT: expected exactly one Assertion child of Response, found %d", len(assertions))
	}
	v := dsig.NewDefaultValidationContext(&dsig.MemoryX509CertificateStore{Roots: []*x509.Certificate{k.cert}})
	verified, err := v.Validate(assertions[0])
	if err != nil {
		return "REJECT: " + err.Error()
	}
	return "ACCEPT as " + verified.FindElement("./Subject/NameID").Text()
}
```

The forged responses are built by string surgery: variant 1 puts an unsigned `assertion-ravi` before the signed `assertion-mallory`; variant 2 moves the signed assertion into `samlp:Extensions` and puts `assertion-ravi` where the assertion belongs; the tampered case edits the NameID inside the signed assertion.

> [!warning] Toy code
> The naive verifier is deliberately wrong. It exists to show the bug class. Never write your own SAML verification; use a maintained library and keep it updated.

`run.sh` is `go run .`. Output (Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output, because the digests in part 1 do not depend on the random key, and parts 2 and 3 print no key material):

```text
== 1. Same assertion, three serializations, one canonical form
A as sent:   <saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="a1" Version="2.0"><saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer><saml:Subject></saml:Subject></saml:Assertion>
B as sent:   <saml:Assertion Version='2.0'   ID='a1' xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:unused="urn:example:unused"><saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer><saml:Subject/></saml:Assertion>
C as sent:   <samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"><saml:Assertion ID="a1" Version="2.0"><saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer><saml:Subject/></saml:Assertion></samlp:Response> (the Assertion inside it)
exc-c14n(A): <saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="a1" Version="2.0"><saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer><saml:Subject></saml:Subject></saml:Assertion>
SHA-256 digests: A SV7wu9yAJwlgDRpF1gVRpMQgvZKne2FxHXwj3ZP6vYQ= B SV7wu9yAJwlgDRpF1gVRpMQgvZKne2FxHXwj3ZP6vYQ= C SV7wu9yAJwlgDRpF1gVRpMQgvZKne2FxHXwj3ZP6vYQ=
inclusive c14n(B) keeps the unused namespace: true
one extra space inside Issuer -> digest OlbhiQ8plZlx9+AiolhrNoPwrXO1bARTgVpVGt3nr9o=

== 2. The IdP signs Mallory's assertion (enveloped signature, exc-c14n, RSA-SHA256)
children of the signed Assertion: Issuer, Signature, Subject, Conditions, AuthnStatement
Reference URI: #assertion-mallory
Transform: http://www.w3.org/2000/09/xmldsig#enveloped-signature
Transform: http://www.w3.org/2001/10/xml-exc-c14n#

== 3. Three verifiers, four responses
-- genuine response (Mallory's own login)
   naive verifier:   ACCEPT as mallory
   careful verifier: ACCEPT as mallory
   crewjam/saml:     ACCEPT as mallory
-- XSW: forged Ravi assertion first, genuine signed one after it
   naive verifier:   ACCEPT as ravi
   careful verifier: REJECT: expected exactly one Assertion child of Response, found 2
   crewjam/saml:     REJECT: an unsigned Response must contain exactly one Assertion or EncryptedAssertion, not 2
-- XSW: genuine assertion hidden in Extensions, forged one in its place
   naive verifier:   ACCEPT as ravi
   careful verifier: REJECT: Missing signature referencing the top-level element
   crewjam/saml:     REJECT: signature element not present
-- tampered: NameID inside the signed assertion changed to ravi
   naive verifier:   REJECT: Signature could not be verified
   careful verifier: REJECT: Signature could not be verified
   crewjam/saml:     REJECT: cannot validate signature on Assertion: Signature could not be verified
```

### Reading the output

**Part 1: canonicalization.** A, B and C are different byte strings: B reorders attributes, uses single quotes and extra spaces, writes `<saml:Subject/>`, and declares an unused namespace; C declares `saml` on the parent `Response` instead of on the `Assertion`. All three canonicalize to the same bytes and the same SHA-256 digest `SV7wu9...`. Exclusive C14N dropped the unused `xmlns:unused` and copied the `saml` declaration down from the parent in C. Inclusive C14N keeps the unused namespace, which is why an assertion signed with it can break when moved into another context. One extra space inside text content changes the digest: canonicalization normalizes syntax, not data.

**Part 2: the signature's shape.** The `Signature` sits inside the assertion it signs, after `Issuer`, with a single reference `#assertion-mallory` and exactly the two transforms SAML allows.

**Part 3: wrapping.**
- The genuine response is accepted by all three, as Mallory. This is the one signed artifact she has.
- In both wrapping variants the naive verifier says `ACCEPT as ravi`. The signature it checked was genuinely valid: it covers `assertion-mallory`. The name it returned came from a different, unsigned element. That is the whole attack: verification and use looked at different elements.
- The careful verifier rejects both, for structural reasons: two `Assertion` children in variant 1, and in variant 2 the assertion in the expected position has no signature of its own.
- `crewjam/saml` rejects both: an unsigned `Response` may carry only one assertion, and the assertion it reads has no signature.
- Tampering inside the signed element is caught by all three. Wrapping attacks never touch signed bytes; they add unsigned ones.

## Rules that prevent wrapping

1. **Read only what was verified.** Take the subject, conditions and attributes from the element the verification step returned (goxmldsig's `Validate` returns it; `crewjam/saml` reads from it), never by searching the original document again.
2. **Check position, not just ID.** The signed element must be the `Response` root, or an `Assertion` that is a direct child of the `Response` being processed.
3. **Exactly one assertion** unless you have a very good reason. Unsigned responses with several assertions are a red flag.
4. **Enforce SAML's signature profile.** One `Reference`, `URI` equal to `#` + the signed element's `ID`, only enveloped and exclusive C14N transforms, `Signature` in the schema position.
5. **Trusted keys only from metadata.** Never from `KeyInfo` alone.
6. **Schema-validate or strictly parse** before signature checks, with DTDs disabled, and reject duplicate `ID` attributes.
7. **Use a maintained library** and keep it patched. XSW-style and canonicalization bugs have been found repeatedly in SAML libraries across languages.

## How it looks in Ory

No Ory v26.2.0 open-source component verifies XML signatures: Kratos has no SAML strategy and Hydra signs JWTs, not XML ([[12 - JWT Algorithms, Keys and JWKS]]). In the open-source stack, XML signature verification happens in Ory Polis, which receives the customer's SAML response and turns it into OAuth/OIDC for Kratos ([[01 - Ory Polis - Enterprise SSO as OAuth]]). That makes Polis's version, and the SAML library inside it, part of your attack surface: track its releases the way you would track an OpenSSL update.

> [!question] Verify against current documentation
> Which XML signature library a given Polis release uses, and how it handles wrapping, is release-specific. Check the Polis release notes and security advisories for the version you deploy.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Valid responses rejected with "signature could not be verified" after a proxy or log pipeline touched them | Something re-serialized or pretty-printed the XML text content, or changed encoding; verify the original bytes |
| Responses from one IdP fail after it embedded the assertion differently | Inclusive C14N used instead of exclusive, so namespace context changed |
| A user logs in as someone else | Verification and use looked at different elements (wrapping), or the key came from `KeyInfo` |
| Responses with SHA-1 signatures accepted | No algorithm policy; enable SHA-1 rejection |
| Parser hangs or makes outbound requests on a crafted message | DTD or external entity processing enabled |

## Debugging

- Decode the message and find every `Signature` and every `ID`. Draw the tree: which element does each `Reference URI` point to, and is that the element the application read? ([[04 - Reading SAML Messages]])
- When a signature fails, check whether you are verifying the bytes as received. Pretty-printing for display is fine; verifying a pretty-printed copy is not.
- Compare the certificate in `KeyInfo` with the ones in the IdP metadata by SHA-256 fingerprint ([[04 - Metadata and Certificates]]).
- Log the library's private error (in `crewjam/saml`, `InvalidResponseError.PrivateErr`), not just "invalid SAML response".

## When to trust which signature

| What is signed | Accept? |
|---|---|
| The `Response` (covers everything inside it) | Yes, if it is the root you are processing and the key is from metadata |
| The `Assertion` only, which is the direct child of the `Response` you read from | Yes; the response envelope is then unauthenticated, so still check `Destination` and `InResponseTo` against the assertion's own data |
| Both | Yes; Keycloak signed both in the demo because the SP's metadata asked for signed assertions (`WantAssertionsSigned="true"`) on top of the signed response |
| Some element elsewhere (`Extensions`, `Advice`, signature `Object`) | No: that is the wrapping position |
| Signed with a certificate only found in `KeyInfo` | No |

## Key takeaways

- XML has many serializations for one meaning; signatures cover a canonical form of one element, selected by an ID reference.
- Exclusive C14N makes an assertion's signature survive being embedded in a response or a SOAP envelope; SAML recommends it.
- An enveloped signature contains `SignedInfo` (C14N method, algorithm, one `Reference` with transforms and digest), `SignatureValue` and an optional `KeyInfo` hint.
- SAML narrows XML Signature: enveloped, one reference to the root by ID, only two transforms.
- Signature wrapping keeps a genuine signature valid while the application reads a forged, unsigned element; the demo's naive verifier logged Mallory in as Ravi with it.
- The defence is structural: read only what was verified, check position, one assertion, trusted keys from metadata, and a maintained library.

## Common misconceptions

- **"If the signature verifies, the document is authentic."** Only the referenced element is authentic. The rest of the document can be anything.
- **"The certificate is in the message, so we can verify without metadata."** That proves only that the sender has a key.
- **"Canonicalization ignores whitespace."** It normalizes markup syntax; text content, including spaces, is signed as is.
- **"XSW is an old bug, fixed long ago."** The bug class keeps returning in new libraries and new code paths because it lives in the gap between verification and use.

## Self-check questions

1. Why can't a SAML SP simply hash the bytes it received, the way a JWT verifier does?
2. What does exclusive C14N do with a namespace declared on a parent element, and with one declared but never used?
3. Name the two transforms SAML allows and what each does.
4. In the demo, the naive verifier accepted variant 1 "as ravi". Which element's signature did it verify, and which element did it read?
5. Why did the careful verifier reject variant 2 even though a valid signature existed in the document?
6. Why must the verification key not come from `KeyInfo`?

> [!success]- Answers
> 1. The same element has many valid serializations, and the signature covers one element inside a larger document. The verifier must locate the referenced element, transform and canonicalize it, and compare digests.
> 2. A used namespace from a parent is copied onto the element in the canonical output; an unused declaration is dropped. Inclusive C14N would keep it.
> 3. The enveloped-signature transform removes the `Signature` element itself from the digest input; exclusive canonicalization produces the canonical bytes independent of ancestor context.
> 4. It verified `assertion-mallory` (referenced by the only `Reference`), then read the NameID of the first `Assertion` in the document, `assertion-ravi`, which was unsigned.
> 5. The assertion in the position it trusts (the direct child of `Response`) was the forged one, with no signature of its own. The valid signature was on a different element in `Extensions`.
> 6. Anyone can sign with their own key and embed their own certificate. Only keys obtained out of band from the IdP's metadata prove the IdP signed.

## Exercises

1. Add a third wrapping variant: put the genuine assertion inside the forged assertion's `Advice` element. Predict each verifier's result, then run it.
2. Change the careful verifier to search `//Assertion` instead of direct children only, and find the variant that breaks it.
3. Sign the assertion with inclusive C14N (`dsig.MakeC14N10RecCanonicalizer()`) while it carries an extra namespace declaration, embed it in a `Response` that declares that namespace differently, and observe verification.
4. Enable `RejectSHA1Signatures` in a `crewjam/saml` SP and sign a test assertion with RSA-SHA1. Record the error.

## What changed in your mental model?

Before: a signed SAML response is like a signed JWT, so if the library says "valid", the data is authentic. After: an XML signature authenticates one element, chosen by an ID, after transforms. Whether the application then reads that same element is a separate question, and signature wrapping lives exactly in that gap. Verification must return the verified element, and the application must use nothing else.

## Can you explain this to a teammate?

Using part 3 of the demo output, explain to a teammate in two minutes how the naive verifier accepted a forged login with a genuinely valid signature, and which single rule would have stopped it.

## Red-team this design

> An internal SP parses the `SAMLResponse` with the platform's default XML parser (DTDs enabled). It calls `verify(doc)` from a small XML signature library, which returns `true` if any `Signature` in the document verifies against any certificate in a trust store that also contains the company's public TLS certificates. It then runs XPath `//saml:Attribute[@Name='role']/saml:AttributeValue` to decide whether the user is an admin. SHA-1 signatures are allowed "for compatibility".

What can go wrong?

> [!success]- Discussion
> - **Wrapping:** "any signature verifies" plus a document-wide XPath lets Mallory add an unsigned `role=admin` attribute anywhere while a genuine signature covers something else.
> - **Prefix-based XPath:** `saml:` bound in the XPath context may not match a message that uses another prefix, or may match an attacker-declared one; match on namespace URI.
> - **Overbroad trust store:** any key whose certificate is in the store can sign assertions, including keys of unrelated services. Trust only the IdP's metadata keys for this SP.
> - **DTDs enabled:** entity expansion and external entity attacks against the parser before the signature is even checked.
> - **SHA-1 allowed:** weakens the digest and signature algorithms for no benefit when the IdP supports SHA-256.
> - **Fix:** a maintained SAML library, metadata-pinned keys, read attributes only from the verified assertion, DTDs off, SHA-256 or better.

## Common interview and system-design question

*"What is an XML signature wrapping attack, and how do you prevent it in a SAML service provider?"* A strong answer explains canonicalization and ID-based references, shows that the signature can be valid on one element while the application consumes another, gives a concrete layout (forged assertion first, genuine one moved to `Extensions` or a signature `Object`), and lists defences: read only from the element returned by verification, enforce position and a single assertion, enforce SAML's one-reference profile, take keys only from metadata, parse strictly without DTDs, and rely on a maintained library with regression tests for XSW variants.

## What to build next

Read [[03 - Assertions, Subjects, NameID and Conditions]], which walks through every element inside a real Keycloak assertion. Keep `demos/03-protocols/05-02-xml-signatures/` around: you will reuse its verifier pattern when checking validation rules in [[08 - SAML Validation Rules]].

**Next:** [[03 - Assertions, Subjects, NameID and Conditions]]
