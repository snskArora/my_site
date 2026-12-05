#iam-ory #protocols

# mTLS and SPIFFE

> [!abstract] What you will learn
> - What mutual TLS (mTLS) adds to ordinary TLS, and why certificates make a good workload credential when they are short-lived and issued automatically.
> - The SPIFFE (Secure Production Identity Framework for Everyone) model: trust domains, SPIFFE IDs, SVIDs (SPIFFE Verifiable Identity Documents) in X.509 and JWT form, bundles, and the Workload API.
> - How SPIRE, the reference implementation, attests nodes and workloads and issues ten-minute certificates without the workload holding any secret, captured with SPIRE 1.16.0.
> - How to validate an X.509-SVID correctly: path validation to the trust bundle, leaf checks, exactly one URI SAN (Subject Alternative Name), then an authorization decision on the SPIFFE ID.
> - The two classic mistakes, shown live: a client that checks only the certificate chain and happily talks to an impostor, and a server that treats "authenticated" as "authorized".
> - Where Ory fits: no SPIFFE support and no mTLS client authentication in Hydra v26.2.0, so SPIFFE sits beside Ory, not inside it.

## The problem

[[02 - Kubernetes ServiceAccount Tokens]] and [[03 - CI and CD Workload Identity Federation]] gave workloads identities that are tied to one platform. Real systems span several: a Kubernetes cluster, a few virtual machines, a managed database, a job runner. Services need to authenticate each other in both directions, across all of them, without bearer tokens that can be replayed by whoever intercepts them, and without someone managing certificates by hand.

TLS already authenticates the server to the client. Mutual TLS also authenticates the client to the server, with a certificate and proof of its private key in the handshake. The private key never leaves the workload, so a captured connection cannot be replayed elsewhere. The hard part has always been operations: issuing a certificate per workload, rotating it often, distributing trust anchors, and deciding what name to put in it. SPIFFE standardises the names and the delivery; SPIRE implements them.

## The SPIFFE model

```mermaid
flowchart LR
    S["SPIRE server: certificate authority (CA) for trust domain example.com"] -->|"node attestation (join token, cloud identity, k8s projected token)"| A["SPIRE agent on each node"]
    A -->|"Workload API over a Unix socket"| W1["orders (uid 1000)"]
    A -->|"Workload API"| W2["reports-api (uid 1001)"]
    W1 -->|"mTLS with X.509-SVIDs"| W2
    A -.->|"workload attestation: asks the kernel who is calling"| W1
```

| Term | Meaning |
|---|---|
| Trust domain | The root of trust, written like a DNS name (`example.com`); one CA hierarchy |
| SPIFFE ID | A URI naming a workload: `spiffe://example.com/ns/prod/sa/orders` ([SPIFFE-ID](https://github.com/spiffe/spiffe/blob/main/standards/SPIFFE-ID.md)) |
| SVID | A document carrying a SPIFFE ID, "the functional equivalent of a passport". The SPIFFE overview lists X.509 certificates, JWTs and the newer WIT (Workload Identity Token) as document types ([SPIFFE §3](https://github.com/spiffe/spiffe/blob/main/standards/SPIFFE.md)) |
| Bundle | The trust domain's CA certificates (and JWT signing keys) used to validate SVIDs |
| Workload API | A local API, usually a Unix socket, through which workloads get their SVIDs and bundles; it "explicitly does not include an authentication handshake or authenticating token from the workload" ([SPIFFE §4](https://github.com/spiffe/spiffe/blob/main/standards/SPIFFE.md)) |
| Attestation | How SPIRE decides who is asking: node attestation (agent to server) and workload attestation (process to agent, from facts the kernel or orchestrator reports) |

### X.509-SVID rules

From [The X.509 SPIFFE Verifiable Identity Document](https://github.com/spiffe/spiffe/blob/main/standards/X509-SVID.md):

- "An X.509 SVID MUST contain exactly one URI SAN, and by extension, exactly one SPIFFE ID" (§2). DNS SANs are allowed but not required.
- Leaf SVIDs "MUST set `digitalSignature`" and "MUST NOT set `keyCertSign` or `cRLSign`" (§4.3).
- Validation is "standard X.509 path validation", plus leaf checks: the validator "MUST ensure that the `cA` field in the basic constraints extension is set to `false`", that the scheme is `spiffe`, that the ID "has a non-root path component", and "SVIDs containing more than one URI SAN MUST be rejected" (§5).

What SPIFFE deliberately does *not* do is authorization. Validation tells you the peer is `spiffe://example.com/ns/prod/sa/billing`; whether billing may call you is your decision.

### JWT-SVIDs

When a TLS connection cannot be end-to-end (a load balancer terminates it, or the call crosses an HTTP proxy), a workload can fetch a JWT-SVID instead: `sub` is the SPIFFE ID, and "The `aud` claim MUST be present", with validators required to reject tokens without their own audience ([JWT-SVID §3.2](https://github.com/spiffe/spiffe/blob/main/standards/JWT-SVID.md)). It is a bearer token again: "JWT-SVIDs are susceptible to replay attacks", and "Single audience JWT-SVID tokens are strongly recommended to limit the scope of replayability" (§7).

## Seeing it: SPIRE issues identities, Go services use them

The demo runs a SPIRE server and agent (`ghcr.io/spiffe/spire-server:1.16.0` and `spire-agent:1.16.0`) in containers on the host network, with the server bound to 127.0.0.1:20890.

`spire/server.conf` (excerpt: `data_dir` and `log_level` omitted, plugin blocks compacted onto one line each):

```hcl
server {
  bind_address = "127.0.0.1"
  bind_port = "20890"
  trust_domain = "example.com"
  ca_ttl = "24h"
  default_x509_svid_ttl = "10m"
  default_jwt_svid_ttl = "5m"
}
plugins {
  DataStore "sql" { plugin_data { database_type = "sqlite3" connection_string = "/tmp/spire-server/datastore.sqlite3" } }
  KeyManager "memory" { plugin_data {} }
  NodeAttestor "join_token" { plugin_data {} }
}
```

The agent uses the `join_token` node attestor and the `unix` workload attestor, which identifies callers of the Workload API socket by their Unix user ID. Three workloads are simulated as three UIDs inside the agent container: orders (1000), reports-api (1001) and billing (1002). UID 1003 has no registration.

`run.sh`:

1. Starts the server, generates a one-time join token, and starts the agent with it.
2. Creates one registration entry per workload with `-selector unix:uid:<uid>`.
3. Asks the Workload API for an X.509-SVID as each UID (`spire-agent api fetch x509`, run with `--user <uid>`) and copies the certificates out with `docker cp`.
4. Shows the orders SVID with `openssl`, and fetches a JWT-SVID.
5. Creates Mallory's own CA and a certificate claiming orders' SPIFFE ID.
6. Runs the Go program.

`main.go` (Go 1.27, standard library) runs reports-api on 127.0.0.1:20891 and an impostor on 127.0.0.1:20892 that presents billing's genuine SVID, then makes calls as different clients. The validation code follows the X.509-SVID rules (condensed: the `//` comment lines summarise the server and client TLS setup):

```go
func spiffeID(leaf *x509.Certificate) (*url.URL, error) {
	if leaf.IsCA {
		return nil, errors.New("leaf is a CA certificate")
	}
	if len(leaf.URIs) != 1 {
		return nil, fmt.Errorf("want exactly 1 URI SAN, got %d", len(leaf.URIs))
	}
	u := leaf.URIs[0]
	if u.Scheme != "spiffe" || u.Host != trustDomain {
		return nil, fmt.Errorf("%s is not in trust domain %s", u, trustDomain)
	}
	return u, nil
}

// server: ClientAuth RequireAnyClientCert, then VerifyPeerCertificate does path validation to the
// SPIRE bundle (no hostname check) and spiffeID(); the handler authorizes:
if !allowed[id.String()] { // authenticated is not authorized
	http.Error(w, "403 "+id.String()+" may not call "+name, http.StatusForbidden)
	return
}

// client: InsecureSkipVerify disables Go's hostname check, and VerifyPeerCertificate
// replaces it with path validation plus "the server's SPIFFE ID must equal expectServer".
```

> [!warning] Toy code
> The Go program reads SVIDs from files once. Real workloads use a SPIFFE library (go-spiffe and equivalents) that streams SVID and bundle updates from the Workload API and rotates certificates without restarts. Do not copy the `InsecureSkipVerify` pattern without the replacement verification; the library does this correctly for you.

`run.sh` uses the `docker` CLI (rootless Podman users set `DOCKER_HOST` to the Podman socket), builds the Go program into a temporary directory, and removes the containers and all keys and certificates on exit.

Output (SPIRE 1.16.0, OpenSSL 3, Go 1.27.4, rootless Podman 5.4.2, captured 2026-11-29; a second run differed only in the agent's join-token ID, CA serial numbers, validity timestamps and the JWT key ID):

```text
== 1. SPIRE server for trust domain example.com, agent attested with a one-time join token
  SPIFFE ID         : spiffe://example.com/spire/agent/join_token/5697a99c-6ae9-4e05-a56e-19915688ea3f
  Attestation type  : join_token

== 2. Registration entries: which process gets which SPIFFE ID
  SPIFFE ID : spiffe://example.com/ns/prod/sa/orders Selector : unix:uid:1000
  SPIFFE ID : spiffe://example.com/ns/prod/sa/reports-api Selector : unix:uid:1001
  SPIFFE ID : spiffe://example.com/ns/prod/sa/billing Selector : unix:uid:1002

== 3. Workloads ask the Workload API for an X.509-SVID (no credentials of their own)
  uid 1000 (orders):
    SPIFFE ID:		spiffe://example.com/ns/prod/sa/orders
    SVID Valid Until:	2026-11-29 14:51:53 +0000 UTC
    CA #1 Valid Until:	2026-11-30 14:41:48 +0000 UTC
  uid 1001 (reports-api):
    SPIFFE ID:		spiffe://example.com/ns/prod/sa/reports-api
    SVID Valid Until:	2026-11-29 14:51:53 +0000 UTC
    CA #1 Valid Until:	2026-11-30 14:41:48 +0000 UTC
  uid 1002 (billing):
    SPIFFE ID:		spiffe://example.com/ns/prod/sa/billing
    SVID Valid Until:	2026-11-29 14:51:53 +0000 UTC
    CA #1 Valid Until:	2026-11-30 14:41:48 +0000 UTC
  uid 1003 (unknown):
    rpc error: code = PermissionDenied desc = no identity issued

== 4. The orders X.509-SVID as openssl sees it
  subject=C=US, O=SPIRE
  issuer=C=US, O=SPIFFE, serialNumber=4646360766521749146855636521893258581
  notBefore=Nov 29 14:41:43 2026 GMT
  notAfter=Nov 29 14:51:53 2026 GMT
  X509v3 Key Usage: critical
      Digital Signature, Key Encipherment, Key Agreement
  X509v3 Extended Key Usage: 
      TLS Web Server Authentication, TLS Web Client Authentication
  X509v3 Basic Constraints: critical
      CA:FALSE
  X509v3 Subject Alternative Name: 
      URI:spiffe://example.com/ns/prod/sa/orders

== 5. A JWT-SVID for orders, audience https://api.example.com
  header: {"alg": "ES256", "kid": "UmuCTfZkdc1I7cCapwrh2ediRMHYxbhU", "typ": "JWT"}
  claims: {"aud": ["https://api.example.com"], "exp": 1795963615, "iat": 1795963315, "sub": "spiffe://example.com/ns/prod/sa/orders"}

== 6. Mallory makes her own CA and a certificate that claims to be orders
  URI:spiffe://example.com/ns/prod/sa/orders

== 7. mTLS by SPIFFE ID
  orders       SVID: spiffe://example.com/ns/prod/sa/orders  issuer="SERIALNUMBER=4646360766521749146855636521893258581,O=SPIFFE,C=US"  valid 14:41:43 .. 14:51:53 (10m10s)  key=*ecdsa.PublicKey  err=<nil>
  reports-api  SVID: spiffe://example.com/ns/prod/sa/reports-api  issuer="SERIALNUMBER=4646360766521749146855636521893258581,O=SPIFFE,C=US"  valid 14:41:43 .. 14:51:53 (10m10s)  key=*ecdsa.PublicKey  err=<nil>

== Calls to reports-api (127.0.0.1:20891)
  orders, expecting reports-api                        200 hello spiffe://example.com/ns/prod/sa/orders, this is reports-api
  billing, expecting reports-api                       403 spiffe://example.com/ns/prod/sa/billing may not call reports-api
  no client certificate                                TLS handshake failed: tls: certificate required
  mallory: own CA, claims spiffe://example.com/.../orders TLS handshake failed: tls: bad certificate
  orders, but its SVID is used by a plain TLS client   TLS handshake failed: tls: failed to verify certificate: x509: cannot validate certificate for 127.0.0.1 because it doesn't contain any IP SANs

== orders is sent to an impostor (127.0.0.1:20892, presenting billing's valid SVID)
  client that checks the server's SPIFFE ID            Get "https://127.0.0.1:20892/": server is spiffe://example.com/ns/prod/sa/billing, expected spiffe://example.com/ns/prod/sa/reports-api
  client that only checks the chain                    200 hello spiffe://example.com/ns/prod/sa/orders, this is billing
```

### Reading the output

**Attestation, twice.** The agent proved itself to the server with a one-time join token and got its own SPIFFE ID under `spire/agent/join_token/`. Workloads proved nothing themselves: the agent asked the kernel for the UID of the process on the socket and matched it against registration entries. UID 1003 had no entry and got `PermissionDenied`, so an unregistered process gets no identity at all. Join tokens are the simplest node attestor; production uses platform attestors (cloud instance identity documents, Kubernetes projected tokens), which removes the last manually handled secret.

**The certificate.** The subject is just `O=SPIRE`; the identity is the single URI SAN. `CA:FALSE`, digital signature, both client and server extended key usage, an elliptic-curve (EC) key, and a validity of ten minutes and ten seconds (SPIRE backdates `notBefore` slightly for clock skew). There are no DNS or IP SANs.

**The JWT-SVID.** ES256, one audience, `sub` set to the SPIFFE ID, five-minute lifetime from `default_jwt_svid_ttl`.

**Authentication, then authorization.** orders was accepted (200). billing was authenticated just as well, and refused by the allow-list (403), which is the step SPIFFE leaves to you. No certificate failed the handshake. Mallory's certificate carried the right SPIFFE ID, but its chain did not lead to the SPIRE bundle (`bad certificate`), so the ID inside was never trusted.

**Why SPIFFE clients do not use hostname checks.** A standard TLS client verifying orders' SVID failed because there was no IP or DNS SAN to match. SVIDs name workloads, not hosts, so SPIFFE-aware code replaces hostname verification with an expected-SPIFFE-ID check.

**The impostor.** At 127.0.0.1:20892, a server presented billing's genuine SVID. The client that checked the server's SPIFFE ID refused it. The client that only checked the chain sent orders' request to billing and got a 200: every SVID in the trust domain chains to the same bundle, so "valid certificate" means only "some workload in example.com". Server identity must be checked by SPIFFE ID, just as client identity must be authorized by it.

> [!danger] Production-critical: chain validation alone accepts every workload in the trust domain
> Skipping hostname checks without adding an expected-SPIFFE-ID check (client side) or an allow-list (server side) means any compromised workload can impersonate any other. Always pin the peer's SPIFFE ID or authorize it explicitly.

## How it looks in Ory

| Question | Ory v26.2.0 |
|---|---|
| Can Hydra authenticate OAuth clients with mTLS (RFC 8705)? | No. Hydra's discovery advertises `client_secret_post`, `client_secret_basic`, `private_key_jwt` and `none` (`TokenEndpointAuthMethodsSupported` in `oauth2/handler.go`), and the string `tls_client_auth` appears nowhere in the v26.2.0 source; there is no `tls_client_auth` or `self_signed_tls_client_auth`, and no certificate-bound access tokens ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]) |
| Can Hydra accept JWT-SVIDs? | Indirectly, through the jwt-bearer grant with a static JWK per trust record, as in [[02 - Kubernetes ServiceAccount Tokens]]. SPIRE rotates its JWT signing keys, so the trust records must be kept in step |
| Does any Ory component issue workload certificates? | No; use SPIRE, cert-manager or a service mesh |
| Can Ory services themselves sit behind mTLS? | Yes, as ordinary HTTP services behind a proxy or mesh that terminates mTLS; the admin APIs in particular benefit from an mTLS-only network path ([[10 - Admin APIs and Identity Management]]) |

> [!info] Standard versus implementation
> RFC 8705 defines both mTLS client authentication at the token endpoint and certificate-bound access tokens. Hydra v26.2.0 implements neither, so a SPIFFE-authenticated service cannot use its SVID to get a sender-constrained Hydra token. Use `private_key_jwt` for the client authentication ([[05 - Service-to-Service Authentication Patterns]]) and mTLS on the network path.

## In the homelab

The homelab runs Envoy Gateway and cert-manager, which already handle TLS at the edge. In-cluster service-to-service mTLS (with SPIRE or a mesh) is not in place and is probably more than a homelab needs; a smaller first step is mTLS or network policy around the Ory admin APIs once they are deployed. Whether to do either is your decision in the capstone ([[13 - Operating Identity in the Homelab]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Any workload can call any other | Server authenticates but does not authorize SPIFFE IDs |
| A client talks to an impostor | Client checks only the chain, not the server's SPIFFE ID |
| Hostname verification failures with SVIDs | Standard TLS client used; SVIDs have no DNS or IP SANs |
| Outage roughly ten minutes after a deploy | Application loaded the SVID once and never rotated it |
| Workload gets "no identity issued" | No registration entry matches its selectors, or the agent has not synced yet |
| Every process on a node gets the same identity | Selectors too broad (for example only a node selector) |
| JWT-SVIDs replayed between services | Multiple audiences, or validators not checking `aud` |

## Debugging

- **Fetch the SVID as the workload** (`spire-agent api fetch x509` as the same user, pod or container) to see exactly what identity it receives.
- **Inspect the certificate** with `openssl x509 -noout -text`: one URI SAN, `CA:FALSE`, validity.
- **List entries and selectors** with `spire-server entry show` to see why a workload matches or does not.
- **Read handshake errors carefully**: `certificate required` (no client cert), `bad certificate` (chain), a SPIFFE ID mismatch (authorization or server pinning).

## When to use what

| Situation | Use |
|---|---|
| Service-to-service inside one cluster with a mesh already deployed | The mesh's mTLS (often SPIFFE IDs under the hood) plus authorization policy |
| Workloads across clusters, VMs and clouds | SPIRE with platform node attestors and federation between trust domains |
| A connection crosses a TLS-terminating proxy | JWT-SVID with a single audience, short lifetime |
| An OAuth-protected API requiring Hydra tokens | Hydra `client_credentials` with `private_key_jwt` ([[05 - Service-to-Service Authentication Patterns]]), with mTLS on the path |
| A handful of services, no platform team | Platform tokens or OAuth client credentials before running a CA |

## Key takeaways

- mTLS authenticates both sides with keys that never leave the workloads; SPIFFE makes it operable with standard names and automatic delivery.
- A SPIFFE ID names a workload; an X.509-SVID carries exactly one, as a URI SAN, in a short-lived leaf certificate.
- SPIRE attests nodes and workloads, so workloads hold no secret to get their identity.
- Validate SVIDs by path validation to the bundle plus leaf checks, then authorize the SPIFFE ID; on the client, pin the expected server ID.
- Chain-only validation accepts every workload in the trust domain, as the impostor test showed.
- Hydra v26.2.0 has no mTLS client authentication or certificate-bound tokens; SPIFFE runs beside Ory.

## Common misconceptions

- **"mTLS means authorized."** It means authenticated; billing was authenticated and still had to be refused.
- **"A valid certificate from our CA is enough."** Every workload has one; pin the SPIFFE ID.
- **"SVIDs need DNS names."** They identify workloads, not hosts; DNS SANs are optional.
- **"Ten-minute certificates are an operational burden."** Only if delivered by hand; the Workload API streams renewals.
- **"JWT-SVIDs are as strong as X.509-SVIDs."** They are bearer tokens and can be replayed within their audience and lifetime.

## Self-check questions

1. What does the Workload API use instead of a credential to decide which SVID to return?
2. Why did UID 1003 get no identity?
3. Why did Mallory's certificate fail even though it carried orders' SPIFFE ID?
4. Why did the plain TLS client fail, and what replaces its check in SPIFFE-aware code?
5. Explain the impostor result for both clients.
6. What would you use instead of RFC 8705 mTLS client authentication when a SPIFFE-identified service needs a Hydra token?

> [!success]- Answers
> 1. Workload attestation: the agent observes facts about the calling process (here its Unix UID, from the kernel) and matches them to registration entries.
> 2. No registration entry had the selector `unix:uid:1003`, so the agent had no identity to issue.
> 3. It was signed by Mallory's own CA, which is not in the SPIRE trust bundle, so path validation failed before the SPIFFE ID was considered.
> 4. It tried to match the connection's host (127.0.0.1) against DNS or IP SANs, and SVIDs have only a URI SAN. SPIFFE-aware code checks the peer's SPIFFE ID against the expected one instead.
> 5. The impostor presented billing's genuine SVID. The pinning client saw `.../billing` instead of `.../reports-api` and refused. The chain-only client accepted it because billing's certificate chains to the same bundle, and sent the request to the wrong service.
> 6. Hydra `client_credentials` with `private_key_jwt` client authentication (a key pair per service), keeping mTLS on the network path; or a JWT-SVID through the jwt-bearer grant if the trust records can be kept in step with SPIRE's keys.

## Exercises

1. Lower `default_x509_svid_ttl` to 1 minute, keep the Go server running for three minutes, and observe what happens to new connections when the file-loaded certificate expires. Then sketch how go-spiffe's `X509Source` avoids it.
2. Add a `docker` workload attestor (or a second selector such as `unix:gid`) and register two workloads that share a UID but differ in the second selector.
3. Change the server to authorize by a path prefix (`spiffe://example.com/ns/prod/`) and explain what that allows.
4. Verify the JWT-SVID offline with the bundle's JWT keys (`spire-server bundle show -format spiffe`) and reject it for a wrong audience.

## What changed in your mental model?

Before: mTLS is a certificate-management headache, and a valid client certificate means a trusted client. After: SPIFFE turns mTLS into automatic, attested, ten-minute workload identity, and the security comes from what you check after the handshake: the peer's SPIFFE ID, on both sides. Ory does not take part in this layer; it sits on top of it.

## Can you explain this to a teammate?

A teammate turned on mTLS between services and set `InsecureSkipVerify` "because the certificates have no hostnames". Using the impostor section of the output, explain in two minutes what they have lost and the two checks to add.

## Red-team this design

> All services get SVIDs from SPIRE. Servers require a client certificate that chains to the bundle and log the SPIFFE ID, but accept any. Clients use `InsecureSkipVerify` with no replacement check. Registration entries use only the node selector, so every process on a node gets the node's workload ID. JWT-SVIDs are minted with five audiences to save round trips.

What can go wrong?

> [!success]- Discussion
> - **No authorization**: any workload in the trust domain can call any service, including admin endpoints.
> - **No server verification**: a compromised workload can listen on another service's address (or win a DNS or routing race) and receive its traffic and credentials.
> - **Node-wide identities**: a compromised sidecar or debugging container on the node gets the same identity as the payment service.
> - **Five-audience JWT-SVIDs**: any of the five recipients can replay the token to the other four, as the JWT-SVID security considerations warn.
> - **Fix**: per-workload selectors, an allow-list of SPIFFE IDs per server endpoint, clients pinning the expected server ID (via a SPIFFE library), single-audience JWT-SVIDs with short lifetimes.

## Common interview and system-design question

*"How would you implement zero-trust service-to-service authentication across Kubernetes and VMs?"* A strong answer uses a workload identity system (SPIFFE/SPIRE or a mesh) with platform attestation, short-lived X.509-SVIDs streamed through the Workload API, mTLS everywhere with explicit SPIFFE-ID authorization on servers and expected-ID pinning on clients, JWT-SVIDs only where TLS cannot be end to end, and federation between trust domains. Strong candidates separate authentication from authorization, explain why hostname verification does not apply, and plan for rotation and bundle distribution.

## What to build next

Continue with [[05 - Service-to-Service Authentication Patterns]], which compares mTLS, OAuth client credentials with Hydra, token exchange and gateway patterns side by side. [[Lab 18 - Workload Identity]] builds on this SPIRE setup.

**Next:** [[05 - Service-to-Service Authentication Patterns]]
