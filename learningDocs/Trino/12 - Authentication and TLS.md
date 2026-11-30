#trino #security

# Authentication and TLS

> [!abstract] What you will learn
> - How TLS, client authentication, internal authentication and authorization differ, and why you need all four.
> - Where to end TLS on AWS, and which network rules make `http-server.process-forwarded=true` safe.
> - What `http-server.authentication.allow-insecure-over-http` allows, and why you should set it explicitly.
> - How OAuth 2.0, OIDC, JWT, LDAP, Kerberos and the other authentication types work, starting from zero.
> - How to combine types, in which order Trino tries them, and how it chooses the final username and groups.
> - What OAuth logins need with several coordinators, Trino Gateway, restarts and upgrades.
> - How authentication and HTTPS affect the chart's probes, metrics and graceful shutdown hook.

This file covers Trino 484 and the open-source Helm chart 1.45.0. It uses the terms from [[01 - How Trino Works]] and builds on the deployment in [[04 - Deploying Trino on EKS]]. What a user may do after logging in, secret storage and AWS permissions are in [[13 - Authorization, Secrets and AWS Permissions]]. **Where the Trino documentation and code disagree, the main text follows the documentation.** Every difference found is listed [near the end](#where-documentation-and-code-differ-in-484). Nothing here was rendered, deployed or run.

## Summary

- **TLS (Transport Layer Security) encrypts a connection.** HTTPS is HTTP, the web's request protocol, over TLS. TLS at a load balancer doesn't tell Trino who the user is.
- **Authentication proves who is calling. Authorization decides what they may do.** The default access control allows everything except impersonation (running as another user) and graceful shutdown.
- **All client authentication needs a secure connection and an internal shared secret.** The connection can use HTTPS on Trino, or a trusted proxy that ends TLS.
- **Trino documentation strongly prefers ending TLS at a load balancer.** On EKS (Amazon's managed Kubernetes), that means an ALB (Application Load Balancer), `http-server.process-forwarded=true`, and **no direct client path to port 8080**.
- **Set `http-server.authentication.allow-insecure-over-http=false` explicitly on the coordinator.** The documentation and code disagree about when this happens automatically.
- **Trino tries authentication types in the order you list them.** The first success wins and uses that type's user mapping.
- **The chart sets the authentication type and HTTPS only on the coordinator.** Workers still accept a username without a password over HTTP, so network rules must protect them.
- **An OAuth login must finish on the coordinator where it started.** With Trino Gateway and several backends, turn on `routing.oauth2RoutingEnabled`.
- **Test graceful shutdown after every security change.** The chart's hook ignores HTTP errors, so a rejected request looks like a slow shutdown.

## The four security layers

| Layer | Question it answers | Main setting | What it doesn't do |
|---|---|---|---|
| **TLS** | Can someone on the network read or change the traffic? | Load balancer certificate, or `http-server.https.*` | Identify the Trino user (unless client certificates are used for login) |
| **Client authentication** | Who is this client? | `http-server.authentication.type` | Decide which tables the user can read |
| **Internal authentication** | Is this request from a server in this cluster? | `internal-communication.shared-secret` | Encrypt the traffic |
| **Authorization** | What may this user do? | System access control | Prove who the user is |

```mermaid
flowchart LR
  user["Client"] -->|"HTTPS and login"| alb["ALB: ends TLS"]
  alb -->|"HTTP 8080 with X-Forwarded-Proto: https"| coord["Coordinator: checks the login"]
  coord <-->|"HTTP and internal token"| worker["Workers"]
  coord -->|"OIDC or LDAPS"| idp["Identity system"]
  prom["Prometheus"] -->|"HTTP /metrics"| coord
  prom -->|"HTTP /metrics"| worker
```

The client and ALB connection is encrypted. In this layout, **the ALB-to-coordinator and server-to-server connections aren't encrypted by Trino**. You can encrypt the first one as shown in [Example 2](#example-2-also-encrypt-the-connection-to-the-coordinator). [Internal HTTPS](#internal-https) covers the second.

**Documented order for a new cluster:** set up TLS, then the shared secret, then authentication, then authorization. Restart Trino and check each step before starting the next one.

## TLS and certificates

### A certificate in plain words

TLS uses a pair of keys. The **private key** stays secret. The **certificate** contains the matching **public key** and the names it's valid for. A **certificate authority** (CA) signs the certificate. Clients keep the CAs they trust in a **trust store**. A server keeps its certificate and private key in a **key store**.

The client checks that a trusted CA signed the certificate, that it hasn't expired, and that its **SAN** (Subject Alternative Name, the list of names it covers) includes the hostname. A hostname missing from the SAN is a common cause of TLS errors. **Documented:** use a globally trusted certificate if you can, and never use a self-signed certificate for a production Trino server. ACM (AWS Certificate Manager) can supply the certificate for the ALB.

### Where TLS ends

| Option | How it works | Good fit | Main limits |
|---|---|---|---|
| **ALB to HTTP** | The ALB ends TLS. It sends HTTP to Trino with `X-Forwarded-Proto: https`. | **Default choice.** Trino documentation strongly prefers a load balancer. | The last part isn't protected by TLS. Trino trusts forwarded headers. |
| **ALB to HTTPS** | The ALB ends the client's TLS connection and opens another to Trino. | TLS is required all the way to the coordinator. | AWS says the ALB **doesn't validate** the target's certificate. Trino still needs `process-forwarded=true`. |
| **NLB TCP listener** | An NLB (Network Load Balancer) passes encrypted traffic to Trino without decrypting it. Trino ends TLS. | Client certificate login, or a rule that only Trino may decrypt traffic. | You manage Trino's certificate. The coordinator does the TLS work. |
| **NLB TLS listener** | The NLB ends TLS. | Not recommended here. | Trino needs to be told that the original connection used HTTPS. The AWS pages checked don't say that an NLB adds that HTTP header. |
| **Trino Gateway** | Clients use the Gateway, which sends requests to a Trino cluster. | Several clusters. | Every proxy must pass correct forwarded headers. See [[07 - Workload Management and Multiple Clusters]]. |

AWS says that VPC (Virtual Private Cloud, your private AWS network) traffic between a load balancer and its targets is authenticated at the packet level. This protects it from spoofing and man-in-the-middle attacks, even when the target's certificate isn't valid. Treat this as a property of the AWS network. **It isn't end-to-end TLS certificate validation.**

> [!question] Verify against current documentation
> Don't put Trino authentication behind an **NLB TLS listener** until you've shown that Trino sees those requests as HTTPS. `process-forwarded=true` can't help if no trusted proxy supplies the right header. Use an ALB, or pass TCP through to Trino's HTTPS port.

### What `process-forwarded` changes

| | `false` (default) | `true` |
|---|---|---|
| Request with an `X-Forwarded-*` header | Rejected with HTTP 406 (source: Airlift 451, the server library Trino uses) | Accepted, and the header is used |
| HTTP request with `X-Forwarded-Proto: https` | Rejected with HTTP 406 | Treated as **secure**, so authentication types can run |
| Direct HTTP request without forwarded headers | Not secure | Still not secure |
| Links Trino creates, such as result pages and OAuth callbacks | Use the address Trino sees | Can use the forwarded scheme and host |

Trino doesn't check **who** added the headers. Anyone who can connect directly can add `X-Forwarded-Proto: https`. This **doesn't** prove their identity, so they still need valid credentials. However, Trino accepts passwords and tokens on that connection as if they were encrypted. Forged host headers can also produce wrong links.

> [!danger] `process-forwarded=true` is safe only if all of these are true
> - **Only trusted proxies can reach the coordinator's client port.** Security groups and an enforced NetworkPolicy block other clients. Other Trino servers and approved monitoring are the only exceptions.
> - **The proxy sets the protocol header to match the client's real connection.** A client can't pass its own value through.
> - **The public entry point uses HTTPS only.** If you need port 80, use it only to redirect to HTTPS. Never forward it to Trino.
> - **You trust the network between the proxy and Trino, or encrypt it.** Otherwise, passwords and tokens can be read there.
> - **Every proxy in the path follows these rules.** For example, both an ALB and a Trino Gateway.

By default, an ALB changes `X-Forwarded-For`, which contains the client's IP address. The `routing.http.xff_header_processing.mode` setting changes only that header. **Removing `X-Forwarded-For` doesn't fix the 406**, because the ALB still sends other forwarded headers. Don't use a forwarded IP address as a login.

### What `allow-insecure-over-http` changes

A request is **secure** if it reached Trino's HTTPS port. It's also secure if it reached the HTTP port with a forwarded HTTPS header that Trino accepts.

| Request | Value is `false` | Value is `true` |
|---|---|---|
| Secure | The configured authentication types | The configured authentication types. This setting has no effect. |
| Not secure, for an authenticated API | HTTP 403 with `Authentication over HTTP is not enabled` | **Only a username is needed.** A password is rejected, not checked. The configured types don't run. |
| Not secure, to a public endpoint such as `GET /v1/info` | Allowed | Allowed |
| A valid internal request | Uses the internal token, not a client login | The same |

The behaviour in this table comes from the source. The documentation says that the default is `true` but automatically becomes `false` when authentication is active. It also says that setting it back to `true` can help with testing but isn't secure.

> [!warning] Set this explicitly, because the code differs
> In the code, `false` becomes the default only if Trino's HTTPS is enabled **or** `process-forwarded=true`. Without either one, `http-server.authentication.type=PASSWORD` can leave username-only access open over HTTP. Set `http-server.authentication.allow-insecure-over-http=false` wherever you set an authentication type. See [the differences](#where-documentation-and-code-differ-in-484).

**Only use `true` in an isolated test cluster** with no sensitive data or external credentials, where only its testers can connect. **Never use it to fix a failed login, probe or metrics scrape.** A private subnet isn't enough protection on its own. Any other workload that can connect could claim any username.

### HTTPS on Trino

Trino supports TLS 1.2 and 1.3. It can read certificates and keys in these formats:

| Format | Contents and notes |
|---|---|
| **PEM** | A text format. Trino's key store needs the private key and certificate in **one** file. PKCS #1 and PKCS #8 keys are supported. **Documented:** password-protected PEM files aren't supported. |
| **PKCS #12** | A binary file that can hold keys and certificates. It often ends in `.p12`. |
| **JKS** | Java's older key store format. It always needs a password. |
| **DER** | A binary format for one key or certificate. Convert it first, because Trino can't read it directly. |

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `http-server.https.enabled` | `false` | Set it to `true` when Trino itself must handle TLS. | It doesn't close the HTTP port or encrypt internal traffic. |
| `http-server.https.port` | `8443` | Keep it unless another process in the pod uses that port. | The Service, network rules and probes must match. |
| `http-server.https.keystore.path` | Not set | Set it to the combined PEM, PKCS #12 or JKS file. | Anyone who can read it may be able to get the private key. |
| `http-server.https.keystore.key` | Not set | Use it for a JKS or PKCS #12 password, read from a Secret. | A wrong password stops Trino from loading the file. |
| `http-server.https.keymanager.password` | Not set | Use it when a key inside a Java key store has its own password. | Don't use it with PEM. Airlift rejects that combination. |
| `http-server.https.truststore.path` | Not set | Set it to the CAs you trust for **client certificate login**. | With certificate login, trusting an extra CA can let its certificates log in. |
| `http-server.https.ssl-context.refresh-time` | `1m` | **Rule of thumb:** keep it. Test any change during a certificate renewal. | A long value delays renewals. |
| `http-server.https.included-cipher` and `excluded-cipher` | Java's and Jetty's defaults (Jetty is the web server inside Airlift) | Change them only with your security team. | Weak ciphers reduce security. Very strict lists can block clients. |

The documentation lists the trust store path and password as boolean values that default to `false`. This file treats that as a mistake, because their descriptions and the code both need a path and a password. The [differences table](#where-documentation-and-code-differ-in-484) lists it.

#### Certificate renewal

Every minute by default, Airlift checks whether the key store or trust store file has changed. It loads new contents **without a restart**. If that fails, it logs `Unable to reload SslContext.` and keeps running, so **watch for that warning**. New connections use a renewed certificate. Existing connections don't change certificates part-way through.

On Kubernetes:

- **Mount the Secret as a directory.** Kubernetes eventually updates normal Secret mounts, but **not `subPath` mounts**. The update can take time to arrive, so renew well before the old certificate expires.
- **Don't put the private key in an environment variable or ConfigMap.**
- **Use one combined PEM file.** A standard Kubernetes TLS Secret keeps `tls.key` and `tls.crt` separate. cert-manager, a Kubernetes certificate tool, can also create `tls-combined.pem` with its `CombinedPEM` output format.
- **Reloading the file doesn't reload its password.** If you use an environment variable for the key store password, plan a restart to change it.
- **ACM certificates on an ALB are separate.** Renewing Trino's certificate doesn't affect them, and the reverse is also true.

## Internal communication

### The shared secret

Trino servers send each other a short-lived signed token. They sign it with a key made from `internal-communication.shared-secret`.

| Situation | Is a shared secret required? |
|---|---|
| Any client authentication is enabled | **Yes.** Use the same value on every server. |
| Internal HTTPS is enabled | **Yes.** Use the same value on every server. |
| Neither | The documentation doesn't require it. **Rule of thumb:** set one anyway, so that turning on authentication later doesn't change how servers identify themselves. Test it by checking that every worker joins the cluster. |

The documentation recommends a large random value and shows `openssl rand 512 | base64 -w 0`. Don't reuse it for OAuth cookies, refresh tokens or another cluster.

**Set it on the workers too, even if only the coordinator has an authentication type.** Trino checks these requirements separately on each server. A worker with no value or the wrong one can start and pass its readiness probe, but it can't join the cluster. Always compare ready pods with `system.runtime.nodes`.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `internal-communication.shared-secret` | Not set | Set it before you turn on authentication or internal HTTPS. | Different values split the cluster. Anyone who knows the value can pretend to be a cluster server. |
| `internal-communication.https.required` | `false` | Use `true` when your rules require TLS between servers **and** your deployment meets every documented requirement. | More CPU use. The wrong address or port can stop the cluster from forming. |
| `internal-communication.http2.enabled` | `true` | Turn it off only if you've confirmed an HTTP/2 problem. | Using HTTP/1.1 instead can scale less well. |

**Changing the secret needs an outage or a second cluster.** Trino accepts one value at a time, so servers with the old and new values can't work together. A rolling restart leaves both values in use. Use a planned full restart, or switch to another cluster as described in [[07 - Workload Management and Multiple Clusters]].

Internal tokens are valid for 6 minutes, but each is normally reused for only about 1 minute. The remaining 5 minutes allow for clock differences and Java pauses. **Keep every node's clock synchronized.** These times come from the source and can't be changed with a setting.

### Internal HTTPS

To turn it on, the documentation says to set the shared secret, `internal-communication.https.required=true` and an HTTPS port **on every server**. `discovery.uri` must use HTTPS and the coordinator's **IP address**. Hostnames, including Kubernetes Service names, aren't supported. Trino then creates and trusts its own certificates.

> [!warning] Chart 1.45.0 can't follow these steps with its normal values
> The worker template always sets `discovery.uri` to `http://<Service name>:<port>`. The coordinator uses `http://localhost:<port>`. `server.config.https` adds HTTPS **only to the coordinator**. A coordinator pod's IP address can also change when it's replaced. **Don't add a second `discovery.uri` or build this from a pod IP address.** You need a tested custom chart or deployment with a stable coordinator IP address. The code handles hostnames differently, but this file still follows the documentation. See [the differences](#where-documentation-and-code-differ-in-484).

The documentation says the effect ranges from negligible for queries that move little data to **10% to more than 100%** for CPU-heavy queries that move a lot of data. Test real joins and aggregations before choosing it. Include the extra CPU in [[03 - Hardware and Sizing on AWS]].

**EC2 encryption between instances** is another layer to consider. EC2 (Elastic Compute Cloud) is AWS's virtual server service. AWS automatically encrypts traffic between supported instance types and says it doesn't affect network performance. Both instances must be in the same Region, and in the same VPC or peered VPCs. Traffic can't go through a virtual network device or service, such as a load balancer or transit gateway. On 2026-12-01, AWS's list included R7gd, R8g and R8gd. This isn't Trino TLS, and Trino doesn't check it. **Check your exact instance types, pod network path and security rules** before counting on it.

## How authentication works

### What happens to a request

1. **Trino checks for an internal token first.** Internal requests don't use client login types.
2. **Trino checks whether the request is secure.** If it isn't, the HTTP rules above decide what happens.
3. **Trino tries the configured types in order.** Each one looks for the credentials it understands.
4. **The first success wins.** Its user mapping creates the authenticated Trino username.
5. **Trino checks for impersonation.** `X-Trino-User` can ask to use a different session user, but the authenticated user needs permission to impersonate them.
6. **Trino finds the session user's groups.** They come from a group provider.
7. **Access control decides what the user can do.** See [[13 - Authorization, Secrets and AWS Permissions]].

If every type rejects the login, Trino returns HTTP 401. The message combines the errors and the response tells clients which types they can try.

Some endpoints, such as `/v1/info`, are public. Follow-up requests for query results use hard-to-guess links that Trino creates after the first authenticated request. **Treat the full result links as sensitive**, and limit who can see HTTP request logs.

### Types at a glance

In short, OAuth 2.0 gives applications limited access through tokens, and OIDC (OpenID Connect) adds user identity. A JWT (JSON Web Token) is a signed token. LDAP (Lightweight Directory Access Protocol) is a way to check accounts in a directory, and LDAPS is LDAP over TLS. Kerberos uses tickets from a KDC (Key Distribution Center). [The next section](#authentication-types-in-detail) explains each one from zero.

| Type | What the client sends | Good fit | Main concern on EKS |
|---|---|---|---|
| `OAUTH2` | An access token, usually after a browser login | People using single sign-on, and automated clients using client credentials | The callback address, identity provider access and several coordinators |
| `JWT` | A token signed by a system you trust | A trusted portal, proxy or job system that already creates tokens | Issuer, audience, expiry and signing keys |
| `PASSWORD` with a file | Username and password | A small number of users, setup, or a controlled backup | Managing password hashes and removing users |
| `PASSWORD` with LDAP | Username and password | A company directory | LDAPS, directory availability and cached logins |
| `PASSWORD` with Salesforce | Salesforce username and password, sometimes with a security token added | A company that uses Salesforce for identity | Outgoing internet access and password handling |
| `KERBEROS` | A Kerberos ticket | Clients that already use a Kerberos realm | Exact DNS names, clocks, keytab storage and access to the KDC |
| `CERTIFICATE` | A client certificate, during the TLS handshake | An existing company certificate system (PKI) | An ALB can't pass the client's TLS handshake to Trino |
| `HEADER` | Headers that a custom plugin understands | A carefully designed trusted proxy | You must build and secure the plugin and the proxy path |

PKI (public key infrastructure) is the set of CAs and processes that issue and manage certificates. Multi-factor authentication needs more than one kind of proof, such as a password and a security key. **Rule of thumb:** for a new EKS deployment, use `OAUTH2` for people, so your identity provider can enforce multi-factor authentication and account removal. Choose one clear method for automated clients. Test logins, expired logins and account removal for each client type.

## Authentication types in detail

### OAuth 2.0 and OIDC

**OAuth 2.0** is a standard that lets an application get limited access after a separate authorization step. **OIDC** (OpenID Connect) adds a standard way to identify the person who logged in. An **identity provider** (IdP) is the system where people log in. The OAuth standard calls its token service an **authorization server**. An **access token** allows access until it expires. A **claim** is a piece of information about the user or token, such as `sub` (subject, the user's ID).

Trino supports two OAuth flows, or ways to get a token:

- **Authorization code flow:** a person logs in with a browser. The browser returns to Trino with a short-lived code, and Trino exchanges the code for a token.
- **Client credentials flow:** an automated client uses its own ID and secret. There's no browser. Trino sends the client the token endpoint, the IdP address that issues tokens. The client gets a token from there and sends it to Trino.

```mermaid
sequenceDiagram
  participant C as "CLI or JDBC driver"
  participant T as "Trino coordinator"
  participant B as "Browser"
  participant I as "Identity provider"
  C->>T: "Query without a token"
  T-->>C: "401 with login and token addresses"
  C->>B: "Opens or shows the login address"
  C->>T: "Keeps asking for the token"
  B->>T: "Starts the login"
  T-->>B: "Redirects to the identity provider"
  B->>I: "User logs in"
  I-->>B: "Returns a short-lived code"
  B->>T: "/oauth2/callback with the code"
  T->>I: "Exchanges the code for a token"
  T-->>C: "Returns the token"
  C->>T: "Query with the token"
```

Register these **exact** addresses with the identity provider, using the name clients use:

- Login callback: `https://trino.example.com/oauth2/callback`
- Web UI logout callback, if the Web UI is enabled: `https://trino.example.com/ui/logout/logout.html`

When the coordinator starts, it reads the IdP's **discovery document**, which lists the IdP's addresses. It must be able to connect to the discovery, token, signing key and userinfo addresses. Users' browsers need to reach the authorization address. Automated clients need to reach the token address.

| Property (starts with `http-server.authentication.oauth2.`) | Default | When to change it | Risk |
|---|---|---|---|
| `issuer`, `client-id` and `client-secret` | None, and all three are required | Use the values for one registered Trino client. Read the secret from a Secret. | Sharing a client between environments can let tokens meant for one be used in another. |
| `scopes` | `openid` | Add only what Trino needs. Some IdPs need an offline scope for refresh tokens. | More scopes can expose more user data. |
| `principal-field` | `sub` | Choose another claim only if it's **unique, stable and controlled by the IdP**. | If users can change or reuse the value, someone could get another user's identity. |
| `additional-audiences` | Empty | Add only the other audiences (`aud` values, meaning who the token is for) that you need. The client ID is always trusted. | Accepts tokens meant for other applications. |
| `oidc.discovery` | `true` | Use `false` only if the IdP doesn't support discovery, and enter the needed addresses yourself. | Addresses can become outdated. |
| `oidc.discovery.timeout` | `30s` | **Rule of thumb:** change it only if you've measured slow startup responses from the IdP. Test a cold start. | Longer waits delay failed starts. Make sure the startup probe allows enough time. |
| `oidc.use-userinfo-endpoint` | `true` | **Documented:** set it to `false` if the IdP issues JWTs and its userinfo endpoint doesn't work with them. Trino then checks tokens locally. Keep it enabled for opaque tokens, which Trino can't read itself. | When used, login checks depend on the IdP and the network. |
| `challenge-timeout` | `15m` | **Rule of thumb:** shorten it if logins are normally quick. Test multi-factor logins. | Too short stops slow logins. Too long keeps unfinished logins open. |
| `max-clock-skew` | `1m` (source) | **Rule of thumb:** fix the clocks first. Only then consider a small change, and test expired tokens. | Too high accepts expired tokens for longer. |
| `state-key` | Random at startup | Set it if a login may continue after a restart or on another coordinator. | It **doesn't** share a login that's in progress. |
| `refresh-tokens` | `false` | See [refresh tokens](#refresh-tokens). | Longer sessions need careful control. |

**Trino 484 doesn't read groups from an OAuth claim.** Trino 480 removed the old setting for that. Use a [group provider](#group-providers) instead. For the Web UI, also set `web-ui.authentication.type=oauth2`.

#### Automated clients

Trino 484 adds client credentials support to the CLI (command-line client) and JDBC driver (the standard database connection library for Java). To stop a client from sending its secret to an unexpected server, set the token endpoint yourself:

- **CLI:** `--oauth2-client-id`, `--oauth2-client-secret` and `--oauth2-token-endpoint`. The second option asks for the secret. The client can read it from `TRINO_OAUTH2_CLIENT_SECRET` instead.
- **JDBC:** `oauth2ClientId`, `oauth2ClientSecret` and `oauth2TokenEndpoint`.

With a fixed endpoint, the client sends the secret only there. It rejects a different endpoint from the server. Older clients may not support this. **Check the claim in `principal-field` as well**, because automated tokens may not have the same claims as user tokens.

#### Refresh tokens

A **refresh token** lets Trino ask for a new access token without another login. When refresh tokens are on, Trino puts the access and refresh tokens inside its own **encrypted token** and gives that to the client.

| Property (starts with `http-server.authentication.oauth2.`) | Default | When to change it | Risk |
|---|---|---|---|
| `refresh-tokens` | `false` | Turn it on if short access tokens make users log in too often. The IdP must issue refresh tokens. | Stolen Trino tokens can stay useful for longer. |
| `refresh-tokens.issued-token.timeout` | `1h` | Set the longest session you want. It must be **no longer than** the IdP's refresh token lifetime. **Documented:** slightly less is best. | Too long can end in a sudden login failure. Too short causes more logins. |
| `refresh-tokens.secret-key` | Random at startup | Set one fixed, Base64-encoded key (text that represents the key's bytes). The source accepts 16, 24 or 32 bytes before encoding. | Changing it makes existing tokens invalid. |
| `refresh-tokens.issued-token.issuer` | `Trino_coordinator` | Use the same value on coordinators that must accept each other's tokens. The Trino version is added to it. | See the warning below. |
| `refresh-tokens.issued-token.audience` | `Trino_coordinator` | Use the same value on coordinators that must accept each other's tokens. | Different values can stop coordinators from accepting each other's tokens. |

The documentation says the issuer value is mainly for debugging. It also says that Trino adds its version to the value. Without a fixed `secret-key`, a coordinator restart makes existing tokens invalid.

> [!warning] Expect users to log in again after an upgrade
> The code **requires** the issuer, including the Trino version, to match. Even with the same key, Trino 484 doesn't accept a refresh-enabled token made by another version. Plan for new logins during upgrades and blue-green switches, especially for long-running tools. See [the differences](#where-documentation-and-code-differ-in-484).

Add `refresh-tokens.*` settings only when `refresh-tokens=true`. Otherwise, nothing uses them, and Trino's unused-property check stops the coordinator from starting.

#### Several coordinators and Trino Gateway

A normal Trino cluster has one active coordinator. "Several coordinators" here means separate clusters behind one address, usually with Trino Gateway. **The coordinator that starts a CLI or JDBC login keeps its progress in memory.** The token polling, browser redirect and callback must all reach that coordinator.

| Setup | What works |
|---|---|
| One coordinator | The whole login reaches it. A restart during a login makes the user start again. |
| A standard load balancer with several coordinators | **Don't rely on cookies.** The CLI or JDBC driver and the browser are separate clients, so browser cookies can't send token polling to the same coordinator. |
| Gateway 22 with cookie routing | It can keep the **browser's** `/oauth2` requests on one cluster. The documentation says this **isn't enough** for CLI and JDBC logins. |
| Gateway 22 with `routing.oauth2RoutingEnabled: true` | **Documented solution.** It's off by default. It keeps polling, redirects and the callback on the coordinator that started the login. All Gateway copies share this information through the Gateway database. |
| The same `state-key`, with no routing to the original coordinator | Not enough. It can check the login state but doesn't share the login's progress. |
| The same refresh settings and Trino version | A finished refresh-enabled login can work on another coordinator if the key, issuer and audience also match. This doesn't help a login in progress. |

With Gateway 22, the routing information is kept for `20m` by default. If the Gateway's database migrations are off and its routing table is missing, it silently uses normal routing. If the original coordinator is down, the login fails. If it was removed or deactivated, the client must log in again. Use the same Gateway cookie signing secret on every Gateway copy if cookie routing is also on.

> [!warning] Protect the Gateway's request logs
> The Gateway documentation says its HTTP request logs can contain login IDs, which Trino Gateway can't hide. Read its installation page before turning this feature on. Turn those logs off, or strictly limit who can read them. See [[07 - Workload Management and Multiple Clusters]].

### JWT

A **JWT** (JSON Web Token) is a signed set of claims. JSON (JavaScript Object Notation) is a text data format. The signature shows that the token came from someone with the signing key and wasn't changed. **It doesn't hide the claims**, and anyone who steals a valid token can use it until it expires. **JWKS** (JSON Web Key Set) is a list of public keys that Trino can use to check signatures.

Use `JWT` when another trusted system already issues tokens. **Documented:** for a normal OAuth or OIDC login, use `OAUTH2`, which handles JWTs itself. You don't need to add `JWT`.

| Property (starts with `http-server.authentication.jwt.`) | Default | When to change it | Risk |
|---|---|---|---|
| `key-file` | None, and it's required | Use an HTTPS JWKS address for key rotation, or a local PEM or HMAC file. HMAC (hash-based message authentication code) signs and checks with the same secret. | **Never use an HTTP JWKS address outside a short test.** Anyone with an HMAC key can create tokens. |
| `required-issuer` | Not set | **Rule of thumb:** always set it to your issuer. Test a token from another issuer and make sure it fails. | Without it, Trino doesn't check the issuer. |
| `required-audience` | Not set | **Rule of thumb:** always set a value used only for this Trino service. Test a token meant for another service and make sure it fails. | Without it, a correctly signed token for another service may work here. |
| `principal-field` | `sub` | Choose another claim only if it's unique and stable. | Claims that can be reused or changed aren't safe usernames. |

For JWKS, the source loads keys at startup and then every 15 minutes. Publish a new public key **before** signing with it, then allow at least one refresh plus extra time. Keep the old key until its tokens expire. A failed startup request stops the coordinator from starting. If a later refresh fails, Trino logs `Error fetching JWK keys` and keeps the previous keys.

Local key files don't change automatically. A single file is loaded at startup. A path with `${KID}` (the key ID from the token) loads each key when it's first needed and then keeps it in memory. To replace a key with the same ID, restart Trino. To avoid that, add the new key under a new ID.

### Password authentication

`PASSWORD` uses HTTP Basic authentication. The username and password are **encoded, not encrypted**, so TLS is essential. `password-authenticator.config-files` lists the password configuration files to try in order. The default is `etc/password-authenticator.properties`.

#### Password file

Trino checks passwords against hashes in a file. A **hash** is a one-way value made from a password. Passwords must use bcrypt with a cost of at least 8, or PBKDF2. The source requires at least 1,000 PBKDF2 iterations. That's only the minimum Trino accepts, so use your security team's current rule.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `file.password-file` | None, and it's required | The chart points it to a Secret. | A missing or unreadable file breaks logins. |
| `file.refresh-period` | `5s` | **Rule of thumb:** keep it. Test any change by adding and removing a user. | A longer wait leaves removed users active for longer. |
| `file.auth-token-cache.max-size` | `1000` | Increase it only if many active users cause repeated password checks and high CPU. Compare login time and memory. | It uses more memory. |

The file can reload without restarting Trino. Kubernetes must first update its Secret volume, so a change can take longer than 5 seconds.

#### LDAP

**LDAP** (Lightweight Directory Access Protocol) is a way to look up and check accounts in a company directory, such as Active Directory. **LDAPS** is LDAP over TLS. A **distinguished name** (DN) is the full path to an entry. A **bind** is an LDAP login.

| Method | How it works | Main settings |
|---|---|---|
| **Direct user bind** | Trino puts the username into a pattern and logs in to LDAP with it and the password. It can also check group membership. | `ldap.user-bind-pattern`. For a group check, also set `ldap.group-auth-pattern` and `ldap.user-base-dn`. |
| **Service account search** | Trino uses a service account to find exactly one matching user, then checks that user's password. | `ldap.bind-dn`, `ldap.bind-password` and `ldap.group-auth-pattern` |

> [!warning] Set the base DN for service account searches too
> The service account section of the documentation doesn't include `ldap.user-base-dn` in its list of required settings. The code needs it whenever a group pattern is set, and **Trino won't start without it**. Example 4 includes it, which works with both. See [the differences](#where-documentation-and-code-differ-in-484).

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `ldap.url` | None, and it's required | Use `ldaps://` and a hostname in the server's certificate. | Plain `ldap://` can expose passwords. |
| `ldap.allow-insecure` | `false` | Use `true` only in an isolated test. | It allows LDAP without TLS. |
| `ldap.ssl.truststore.path` | Not set | Use it if Java doesn't already trust your directory's CA. | Trusting too many CAs makes it easier to fake the directory. |
| `ldap.cache-ttl` | `1h` | **Rule of thumb:** shorten it if account removal must take effect sooner. Test removal and directory load. | A longer time delays account and group changes. A shorter time sends more requests to the directory. |
| `ldap.timeout.connect` and `ldap.timeout.read` | `1m` each | **Rule of thumb:** shorten them only after measuring normal and failover response times. | Too long makes users wait in an outage. Too short causes false failures. |
| `ldap.ignore-referrals` | `false` | Use `true` if the search mustn't follow links to other directory servers. | Users stored there may not be found. |

An LDAP group check only decides **who can log in**. It doesn't give the user Trino groups. Use a [group provider](#group-providers) for those.

#### Salesforce

Trino sends the username and password to Salesforce to check them. If Salesforce doesn't trust Trino's public IP address, users may need to add their Salesforce security token to the password. This is **only a login method**. It doesn't let users query Salesforce data.

Set `salesforce.allowed-organizations` to the exact 18-character organization IDs you allow. **Don't use `all`, because it skips this check.** The cache holds 4096 users for `2m` by default (`salesforce.cache-size` and `salesforce.cache-expire-duration`). Increase either one only after measuring Salesforce load. Longer caching delays account changes.

### Kerberos

**Kerberos** is a login system that uses tickets. A **KDC** (Key Distribution Center) checks a user and issues a limited-time ticket. The client sends the ticket to Trino, so Trino never receives the password. A **principal** is a Kerberos identity, such as `ana@EXAMPLE.COM`. A **realm** is an area managed by one Kerberos system, usually written in capitals. A **keytab** is a file that contains a service's secret keys.

The Trino service name and hostname must match its Kerberos principal **exactly**. For a load balancer address of `trino.example.com`, the Trino principal is usually `trino/trino.example.com@EXAMPLE.COM`. Because the pod has a different hostname, set:

```properties
http-server.authentication.type=KERBEROS
http-server.authentication.krb5.service-name=trino
http-server.authentication.krb5.principal-hostname=trino.example.com
http-server.authentication.krb5.keytab=/etc/trino-krb/trino.keytab
http.authentication.krb5.config=/etc/trino-krb/krb5.conf
```

The Kerberos configuration property really does begin with `http.`. The official example also sets `node.internal-address-source=FQDN`, which tells Trino to use full DNS names internally. **Don't simply copy that into the chart.** First check that pod names resolve in both directions and that it fits your internal communication. Keep the keytab in a Secret volume. Allow access to the KDC and synchronize clocks. **Documented:** avoid Kerberos for client logins if you can, because it's complex. Catalogs can have separate Kerberos settings.

### Client certificates

With **mutual TLS** (mTLS), both the server and client use certificates. Trino asks for a client certificate but **doesn't require one at the TLS layer**. Without one, a client can still use another configured type. With `CERTIFICATE` alone, the request isn't authenticated.

By default, Trino uses the certificate's full subject as the principal. This could be `CN=ana,OU=Data,O=Example,C=US`, so you normally need strict user mapping. **Documented:** use this type only if every client already has a certificate.

> [!danger] An ALB doesn't pass the client's certificate login to Trino
> An ALB ends the client's TLS connection. Its mTLS modes put certificate details in `X-Amzn-Mtls-*` HTTP headers. Trino's certificate type reads the certificate from **its own TLS connection**, not those headers. Don't simply trust the headers as a login. Either use an NLB **TCP** listener to pass TLS to Trino, or use Trino Gateway 22's client certificate feature.

The Gateway feature changes a client certificate identity into a short-lived signed JWT. TLS must end at the Gateway. Its documentation says you must configure the Gateway's TLS to require and validate client certificates. It also says the HTTPS listener asks for one but never requires it. Set `clientCertificateRequired: true` to require a certificate for proxied query traffic. `/ui`, `/oauth2`, `/v1/info` and `/v1/node` are exempt. **Keep JWT authentication on in Trino and block access that bypasses the Gateway.** For `X-Trino-User`, read the Gateway security documentation and control impersonation in [[13 - Authorization, Secrets and AWS Permissions]].

### Custom headers

`HEADER` needs a **custom Trino plugin** to check the headers. Trino has no built-in plugin that trusts `X-Forwarded-User` or ALB headers. The chart needs `headerAuthenticator.properties` when you use it. The plugin must verify a signature, and only the proxy should be able to reach Trino.

ALB's own OIDC login **isn't a replacement for Trino's `OAUTH2` type**. It sends `x-amzn-oidc-*` headers that the built-in types don't use as a login. AWS says it signs only `x-amzn-oidc-data`. You must check that signature and make sure its `signer` value is your ALB's ARN (Amazon Resource Name, AWS's unique ID for a resource). AWS doesn't sign `x-amzn-oidc-identity` or the access token header. ALB logins also rely on browser redirects and session cookies, so test any command-line or JDBC clients separately.

### The `insecure` type

Without authentication settings, Trino uses `insecure`. It accepts the username a client claims. HTTPS encrypts this, but **it still doesn't prove who the user is**. Use it only for isolated tests or workers protected by strict network rules.

## Combining types

You can list any of these types together, separated by commas:

```properties
http-server.authentication.type=OAUTH2,PASSWORD
```

- **The order matters only if more than one type understands the credentials.** A password doesn't work as an OAuth token.
- **`OAUTH2` and `JWT` both use a `Bearer` token.** Test tokens for each type, especially if their usernames are mapped differently. Put the stricter type first only after checking that the second type can't accept what the first rejects.
- **The least secure accepted type sets your security level.** If you need multi-factor authentication, adding `PASSWORD` gives people a way around it. Limit that password list to known automated users.
- **Never combine `insecure` with another type.** If it accepts a username, the client doesn't need a password. Putting it last doesn't make it safe.
- **Each type has its own user mapping.** Make sure two different people can't get the same Trino username.
- **You can also list several password checks.** For example, `password-authenticator.config-files` can list an LDAP file and then a password file. Each file sets `password-authenticator.name`.

> [!warning] Don't count on the next type if an earlier one has an outage
> The documentation says that Trino tries types and password checks in order until one succeeds. In the code, it moves on after a **normal login rejection**. An unexpected error, such as an unavailable LDAP server, can stop the request before the next one is tried. The Web UI's password form behaves differently and can continue. Test emergency access during an outage, and keep a separate, controlled recovery plan. See [the differences](#where-documentation-and-code-differ-in-484).

## Users and groups

### User mapping

User mapping changes the name from the login system into a Trino username. Each type has its own `http-server.authentication.<type>.user-mapping.pattern` and `.file` settings. Kerberos uses `krb5` in the property name. File, LDAP and Salesforce logins share the `password` mapping.

- **With a pattern**, the first capture group becomes the username. If the pattern doesn't match, the login is denied.
- **With a JSON file**, the first matching rule wins. A rule can change the name (`user`), allow or deny it (`allow`), or change its letter case (`case`). If no rule matches, the login is denied.
- **Don't set both for one type.** The source rejects that, so Trino won't start.
- **The default `(.*)` accepts every name unchanged.**

> [!warning] The documentation repeats the wrong property for header mapping files
> For header authentication, the mapping file table lists the **pattern** property again. Putting a file path in that property would treat the path as a pattern, and could stop people from logging in. The code uses `http-server.authentication.header.user-mapping.file`, which follows the same naming as the other types. See [Where documentation and code differ](#where-documentation-and-code-differ-in-484).

> [!danger] Don't remove a domain without checking it
> The documentation uses `(.*)(@.*)` for an organization where every username has the same domain. If several domains can log in, it changes both `ana@example.com` and `ana@partner.example.com` to `ana`. **They become the same Trino user.** Use a strict pattern such as `([a-z0-9._-]+)@example[.]com`. The `[.]` also avoids the special meaning of `\` in properties files.

Test names in upper and lower case, with a similar domain, and with extra text at the beginning or end. Mapping changes the username, but **it doesn't grant permission**. Set rules for the mapped name in [[13 - Authorization, Secrets and AWS Permissions]].

### Session user and impersonation

The **authenticated user** is who logged in. The **session user** is who the query runs as. They're normally the same. A client can ask for a different session user with `X-Trino-User`, for example when a business intelligence (BI) tool queries for its users. Trino then checks for permission to **impersonate** that user. The default access control says no. Don't work around this by making every login map to one name, because you'd lose the users' separate identities.

### Group providers

A **group provider** finds a session user's groups. Access control and resource groups can use them. It doesn't log anyone in. Set it up in `etc/group-provider.properties` on the coordinator.

| Provider | Where groups come from | Main settings |
|---|---|---|
| `file` | Lines such as `analysts:ana,bob` | `file.group-file`, and `file.refresh-period` (default `5s`) |
| `ldap`, search method (default) | LDAP group entries that list the user | The common LDAP settings, plus `ldap.group-base-dn`, `ldap.group-search-filter` and `ldap.group-search-member-attribute` |
| `ldap`, user attribute method | An attribute on the user's LDAP entry | The common LDAP settings, `ldap.use-group-filter=false` and `ldap.user-member-of-attribute` |

`group-provider.group-case` can be `keep` (default), `upper` or `lower`. **Use the final mapped username when you set up groups.** If login changes `ana@example.com` to `ana`, the group provider looks for `ana`. Use LDAPS here too. The LDAP login settings and LDAP group provider settings are in separate files, and some have different names. For example, login uses `ldap.bind-dn`, while the group provider uses `ldap.admin-user`.

## Web UI authentication

The Web UI has its own authentication setting. The documentation gives its default as `FORM`. A password login also makes it use `FORM` automatically. **Set `web-ui.authentication.type` yourself, especially when you combine types.**

| Web UI type | How it works |
|---|---|
| `FORM` | Shows a login form. With `PASSWORD`, it checks the configured password systems over a secure connection. Without authentication, it accepts any username and no password. |
| `OAUTH2` | Uses a browser login and a secure cookie. It needs HTTPS or a correctly forwarded HTTPS connection. |
| `CERTIFICATE`, `KERBEROS` and `JWT` | Use that method's login and user mapping. Browsers need to support it. |
| `FIXED` | **Anyone who can open the Web UI gets in as `web-ui.user`, without logging in.** Don't use it for normal users. |

The documented Web UI types don't include `HEADER`. If you use header authentication, choose another supported Web UI type that you've secured, or turn the Web UI off with `web-ui.enabled=false`.

| Property | Default | When to change it | Risk |
|---|---|---|---|
| `web-ui.authentication.type` | `FORM` | Always choose one explicitly. Use `OAUTH2` for single sign-on. | A mixed setup could show the wrong type of login. |
| `web-ui.shared-secret` | Random at startup | Set it if `FORM` sessions must continue after a restart. Give it its own secret. | Anyone who gets it can create Web UI session cookies. Changing it logs users out. |
| `web-ui.session-timeout` | `1d` | **Rule of thumb:** use your normal session limit. Test that an idle session expires. | Longer sessions give stolen cookies more time. |
| `web-ui.user` | None | Use only with `FIXED` in an isolated test. | Anyone who can connect uses that identity. |

The last three settings belong to specific types. In the source, `web-ui.shared-secret` and `web-ui.session-timeout` aren't loaded for `OAUTH2` or `FIXED`. `web-ui.user` is used only with `FIXED`. If you add an unused one, Trino can **stop at startup with an unused-property error**. Keep all `web-ui.*` settings on the coordinator.

## Authentication on EKS with the chart

### Where each setting goes

| Setting | Helm value | Why |
|---|---|---|
| Shared secret | A Secret, `env` and `additionalConfigProperties` | **Every server** needs the same value. |
| Authentication types | `server.config.authenticationType` | The chart adds it **only to the coordinator**. |
| OAuth, JWT, Kerberos, user mapping and Web UI | `server.coordinatorExtraConfig` | Only the coordinator uses them. Unused properties can stop workers from starting. |
| `process-forwarded` and `allow-insecure-over-http` | `server.coordinatorExtraConfig` | Only the coordinator receives client traffic through the ALB. Workers don't need to trust forwarded headers. |
| HTTPS on the coordinator | `server.config.https` | The chart doesn't add it to workers. |
| Key store password | `server.coordinatorExtraConfig`, using `${ENV:NAME}` | The chart has a value for the path, but not for the password. |
| Certificate or keytab Secret | `coordinator.secretMounts` | Mounts it only on the coordinator. Leave out `subPath` so the file can update. |
| Password file | `auth.passwordAuthSecret` | The Secret needs a `password.db` key. |
| LDAP login configuration | `coordinator.additionalConfigFiles`, as `password-authenticator.properties` | It replaces the chart's password file configuration. Read its password from an environment variable. |
| File groups | `auth.groupsAuthSecret` | The Secret needs a `group.db` key. |
| LDAP groups | `coordinator.additionalConfigFiles`, as `group-provider.properties` | The chart's own group settings use only files. |

File 04 puts `http-server.process-forwarded=true` in `additionalConfigProperties`, so it reaches both roles. The examples here replace that line and put it **only on the coordinator**. Don't use both.

Other chart details:

- **Use capital letters in `authenticationType`.** The chart looks for the exact text `PASSWORD` or `HEADER` when it creates the matching configuration file. Trino accepts lowercase, but the chart won't create the file.
- **The `env` values go to both roles.** The examples use them because the chart has no coordinator-only equivalent. Workers will therefore also receive the OAuth client secret. If your rules don't allow that, use a coordinator-only secret mount with a supported secrets method, or a tested chart change. See [[13 - Authorization, Secrets and AWS Permissions]].
- **Changing a Secret doesn't restart pods.** Files can reload, but environment variables can't. [[04 - Deploying Trino on EKS]] lists what causes a restart.
- **Don't put real passwords in `auth.passwordAuth` or `serviceMonitor.openMetrics.password`.** Use existing Secrets. Helm also keeps its values in its release record.

### Workers have different authentication

By default, the chart doesn't set an authentication type on workers. **They accept a claimed username over HTTP for protected management endpoints**, such as metrics and shutdown. Access control then decides what that username can do, but **nothing proves that the username is real**. Internal task endpoints still need a valid internal token.

This is why the chart's shutdown hook doesn't need a password. It also means that any workload that can reach a worker can use the shutdown username. **Only let trusted monitoring and Trino servers connect to workers.** A Service isn't a firewall. If you use the chart's NetworkPolicy, its extra client rules also allow those sources to reach workers on that port. Use separate policies if you need tighter worker rules, as described in [[04 - Deploying Trino on EKS]].

### Probes

`GET /v1/info` is documented as public, so authentication doesn't stop the probes. Changes to HTTP can:

| Change | Startup and readiness probes | Liveness probe | ALB health check |
|---|---|---|---|
| Authentication only | Work | Works | Works at `/v1/info` |
| HTTPS added and HTTP kept on | Use HTTP | Uses HTTP | Match its protocol to the target port |
| `http-server.http.enabled=false` | Switch to HTTPS if the property is in `config.properties` and HTTPS is on. They ignore certificate errors. | **Fails**, because it always uses the HTTP port | Must use HTTPS |
| HTTP port changed with `service.port` | Use the new port | Uses the new port | Follows the Service port if you use the chart's Ingress |

**Keep HTTP on with chart 1.45.0.** The liveness probe, shutdown hook and server-to-server traffic use it. Control who can reach the port instead of turning it off. The probes don't log in or check the certificate, so also test a real login and query.

### Metrics

`/metrics` needs authentication and `read` permission for system information. The default access control allows that read. If you use file rules without a matching `system_information` rule, Trino denies it. The documentation says metrics are on the coordinator, and then that each node provides its own. **Scrape every server.** This is in the [differences table](#where-documentation-and-code-differ-in-484).

| Server setup | What the scrape needs |
|---|---|
| Worker with chart defaults | HTTP, a username and **no password**. Trino rejects a password there, so the chart refuses a shared `serviceMonitor.openMetrics.password` unless the worker has its own `password` value. |
| Coordinator with HTTPS and `PASSWORD` | HTTPS and valid Basic authentication. Prometheus must trust the certificate. |
| Coordinator with `PASSWORD` behind an ALB, with `process-forwarded=true` and no HTTPS of its own | **A normal HTTP scrape gets a 403, even with the correct password**, when insecure HTTP is off. Use one of the choices below. |
| Coordinator with `OAUTH2` only | Prometheus can't use the chart's Basic authentication settings to log in. Use one of the choices below. |

You have two main choices for an HTTP-only coordinator behind an ALB:

1. **Add HTTPS to the coordinator** and create a separate password login for Prometheus. This checks a login, but adds another type and certificate. Put the login in an existing Secret. Set `serviceMonitor.coordinator.openMetrics.authSecret` to its name.
2. **Set `management.user` on the coordinator.** Trino uses this name for management requests **without checking a login**. By default, this works only for requests Trino sees as plain HTTP. Requests that the ALB correctly marks as HTTPS still use normal authentication.

> [!danger] `management.user` turns off login checks for management endpoints
> Use it only if the NetworkPolicy limits port 8080 to the ALB, Trino servers and Prometheus. Give the user only `read` access in the coordinator's access control. **Never** let the ALB forward HTTP requests to Trino. Trino wouldn't see those requests as secure, so they'd get the same access. Keep `management.user.https-enabled=false`. If it's `true`, anyone who can reach HTTPS management endpoints gets this access too, including through the ALB. **This applies to all management endpoints, not only `/metrics`.**

The chart's comments suggest adding `management.user` and `management.user.https-enabled=true` to `additionalConfigProperties`. That changes workers too, and the next section explains how it can break shutdown. Don't send fake forwarded headers from Prometheus to get around a 403.

If graceful shutdown is on and you haven't set worker access control, the chart creates rules that let **only the shutdown user** read system information. A different metrics user therefore gets a 403. Add a read rule for it, as Example 1 does.

### Graceful shutdown

Trino's documentation shows two ways to send a shutdown request: a username over HTTP when authentication isn't used, or Basic authentication over HTTPS. If workers use client authentication, the request must meet those requirements. Workers also need access control that lets its user **write system information**. The built-in `default` access control denies this.

The chart's hook always does the following:

1. It sends `PUT` to `http://localhost:<service.port>/v1/info/state`, so **each worker calls itself**. The request doesn't go through the ALB or coordinator.
2. It sends `X-Trino-User: <worker.gracefulShutdown.user>` without a password.
3. It runs `curl` **without** `--fail`, so `curl` treats responses such as 401, 403 and 500 as successful. The script also ignores connection errors.
4. In every case, it then waits for process 1 (Trino) to exit.

> [!danger] A rejected request doesn't start a graceful shutdown
> The worker stays `ACTIVE` and can keep getting tasks until Kubernetes kills it at the end of the pod's termination time. Queries with tasks on it can then fail. **Make sure the worker logs `Shutdown requested` after every security change.** Seeing the hook start isn't enough.

| Configuration | Result | What to do |
|---|---|---|
| The chart adds authentication only to the coordinator. Workers use HTTP. | **Works** with the chart's shutdown user and rules. | Keep workers on a protected network, and test it. |
| HTTPS is added only to the coordinator | Worker shutdown doesn't change. | No hook change is needed. |
| Authentication is also set on the workers, and insecure HTTP is off | **403.** The hook uses HTTP and has no password. | Remove the worker authentication setting, or use your own HTTPS hook with a supported login. |
| Workers have HTTPS but keep HTTP and the chart's authentication setup | The HTTP hook still works. | Test it, because other HTTPS changes may have been made too. |
| `http-server.http.enabled=false` on the workers | **The connection fails, and the hook ignores the error.** The liveness probe also fails. | Keep HTTP on. Without it, you need custom probes and a custom hook. |
| `management.user=metrics` on the workers, with the hook using another user | **403 by default.** Trino treats the HTTP request as the `metrics` user trying to impersonate the shutdown user. | Set `management.user` **only on the coordinator**. |
| Custom worker access control | If it's the chart's `configmap` type, the chart adds the rule. With `properties`, rendering fails. | Use `configmap` rules, or build your own hook and access control. |
| Workers use OPA (Open Policy Agent, a policy service) or Apache Ranger (a permissions manager) | The chart can't add its shutdown rule. Its OPA option configures only the coordinator. | Trino documentation says Ranger can allow the write. Don't assume an OPA policy will work. Test it, or use file rules on the workers. |

Here's why the `management.user` case fails. Trino first sets the authenticated user to `management.user`, then reads the hook's `X-Trino-User`. If the names differ, it checks impersonation **before** the shutdown permission. The chart's generated rules don't allow impersonation. Using the same name in both places avoids that error, but **it gives every HTTP management request the shutdown user's permissions**. Don't do that.

Use a name such as `trino-shutdown`, not the chart's default `admin`. Don't use it for people or metrics. Its name **isn't a secret**. The network rules and narrow permissions are what protect it.

#### If you need your own hook

If you use `worker.lifecycle`, turn off `worker.gracefulShutdown`. You then have to set `shutdown.grace-period`, the pod's termination time and the worker's access control yourself. Use `curl --fail` and make errors visible. **Don't let the hook end immediately after one failure.** Kubernetes would then send the normal stop signal, and Trino would stop without its graceful steps. [Example 3](#example-3-a-shutdown-hook-that-shows-failures) keeps trying until the pod's termination time ends.

If workers need HTTPS authentication, use a separate low-permission login that works without a browser. Read its password from a protected file, not a command-line option, because process lists can show command lines. The worker's certificate must be trusted and include the address the hook uses. **Documented:** avoid `--insecure`. Passing a password to a worker that doesn't support it also fails, so configure the server and hook together.

## Worked examples

### Example 1: OAuth 2.0 behind an ALB

> [!info] Illustrative Helm values
> This was built from chart 1.45.0 templates, the Trino 484 security documentation and source, and AWS Load Balancer Controller documentation. It changes the security settings in Example 3 of [[04 - Deploying Trino on EKS]]. It was **not rendered or deployed**. All names, network ranges and IDs are placeholders. First, create a Secret called `trino-auth` with the keys `shared-secret`, `oauth-client-secret` and `oauth-state-key`.

Replace the matching lists in file 04's example. Don't copy a second version of a list or property. Keep its cache manager setting. **This example sets up authentication, not data permissions.** Add those from [[13 - Authorization, Secrets and AWS Permissions]] before users connect.

```yaml
# helm-values
env:
  - name: TRINO_SHARED_SECRET
    valueFrom:
      secretKeyRef:
        name: trino-auth
        key: shared-secret
  - name: TRINO_OAUTH_CLIENT_SECRET
    valueFrom:
      secretKeyRef:
        name: trino-auth
        key: oauth-client-secret
  - name: TRINO_OAUTH_STATE_KEY
    valueFrom:
      secretKeyRef:
        name: trino-auth
        key: oauth-state-key

additionalConfigProperties:
  - internal-communication.shared-secret=${ENV:TRINO_SHARED_SECRET}
  - cache-manager.config-files=/etc/trino/cache-manager-alluxio.properties

server:
  config:
    authenticationType: OAUTH2
  coordinatorExtraConfig: |
    http-server.process-forwarded=true
    http-server.authentication.allow-insecure-over-http=false
    http-server.authentication.oauth2.issuer=https://login.example.com
    http-server.authentication.oauth2.client-id=trino-example
    http-server.authentication.oauth2.client-secret=${ENV:TRINO_OAUTH_CLIENT_SECRET}
    http-server.authentication.oauth2.state-key=${ENV:TRINO_OAUTH_STATE_KEY}
    http-server.authentication.oauth2.principal-field=email
    http-server.authentication.oauth2.user-mapping.pattern=([a-z0-9._-]+)@example[.]com
    web-ui.authentication.type=oauth2
    management.user=trino-metrics

accessControl:
  coordinator:
    type: configmap
    rules:
      rules.json: |-
        {
          "system_information": [
            {"user": "trino-metrics", "allow": ["read"]}
          ]
        }
  worker:
    type: configmap
    rules:
      rules.json: |-
        {
          "system_information": [
            {"user": "trino-metrics", "allow": ["read"]}
          ]
        }

worker:
  gracefulShutdown:
    enabled: true
    gracePeriodSeconds: 120
    user: trino-shutdown
  terminationGracePeriodSeconds: 2400

serviceMonitor:
  enabled: true
  openMetrics:
    username: trino-metrics

ingress:
  enabled: true
  className: alb
  annotations:
    alb.ingress.kubernetes.io/scheme: internal
    alb.ingress.kubernetes.io/target-type: ip
    alb.ingress.kubernetes.io/listen-ports: '[{"HTTPS":443}]'
    alb.ingress.kubernetes.io/certificate-arn: arn:aws:acm:us-east-1:111122223333:certificate/00000000-0000-0000-0000-000000000000
    alb.ingress.kubernetes.io/healthcheck-path: /v1/info
    alb.ingress.kubernetes.io/inbound-cidrs: 10.20.0.0/16
  hosts:
    - host: trino.example.com
      paths:
        - path: /
          pathType: Prefix

networkPolicy:
  enabled: true
  ingress:
    - from:
        - ipBlock:
            cidr: 10.20.0.0/24
        - ipBlock:
            cidr: 10.20.1.0/24
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
          podSelector:
            matchLabels:
              app.kubernetes.io/name: prometheus
      ports:
        - protocol: TCP
          port: 8080
```

| Part | What it does | Check before using it |
|---|---|---|
| ALB | Accepts only HTTPS. The two `/24` ranges are its subnets. | Other workloads in those subnets can also pass this rule. Use dedicated ALB subnets and security groups to block them. |
| `process-forwarded` | Lets Trino treat the ALB's HTTPS requests as secure | Make sure that clients can't connect directly to port 8080. |
| User mapping | Changes `ana@example.com` to `ana` and rejects other domains | Use `email` only if your IdP guarantees that it's verified and belongs to one person. Otherwise, choose another claim and change the mapping. |
| `management.user` | Lets Prometheus scrape the coordinator over HTTP. Those requests always use `trino-metrics`. | Check that the NetworkPolicy works, and that the ALB has no port 80 forwarding. |
| Worker metrics | Use the claimed username `trino-metrics` and no password | The worker rule lets that user read system information. |
| Shutdown | The chart adds read and write access for `trino-shutdown` to the worker rules | Look for `Shutdown requested`. The 2,400 seconds come from [[05 - Scaling, Upgrades and Fault Tolerance]], so recalculate them for your workload. |
| Access rules | Set only the system information permissions needed here | They **aren't complete data rules**. Combine them with those from file 13. |

Here's how three requests would work:

1. **Ana's query through the ALB:** HTTPS arrives at the ALB, which forwards HTTP with `X-Forwarded-Proto: https`. Trino sees a secure request and checks the OAuth token. The mapped user is `ana`.
2. **A direct HTTP query from the Prometheus pod:** the NetworkPolicy allows the connection. Queries aren't a management endpoint, so Trino returns 403.
3. **A direct HTTP metrics request from Prometheus:** Trino uses `trino-metrics`, whatever login the request sends. The read rule allows it.

### Example 2: also encrypt the connection to the coordinator

> [!info] Illustrative Helm values
> This was built from the chart's HTTPS, Secret mount, Ingress and NetworkPolicy templates, plus the AWS Load Balancer Controller and cert-manager documentation. It shows only changes to Example 1. It was **not rendered or deployed**. The Secret `trino-tls` must contain `tls-combined.pem`, with the private key and certificate chain.

```yaml
# helm-values
server:
  config:
    https:
      enabled: true
      port: 8443
      keystore:
        path: /etc/trino-tls/tls-combined.pem

coordinator:
  secretMounts:
    - name: trino-tls
      secretName: trino-tls
      path: /etc/trino-tls

ingress:
  annotations:
    alb.ingress.kubernetes.io/backend-protocol: HTTPS
    alb.ingress.kubernetes.io/healthcheck-protocol: HTTPS
```

Helm merges the `https` and `annotations` maps with the values in Example 1. Because Helm **replaces** lists, also add any other `coordinator.secretMounts` you use. Add TCP 8443 to the **complete** `networkPolicy.ingress` list for the ALB subnets. Also update the security group rules:

| Source | Destination | Port | Why |
|---|---|---:|---|
| ALB | Coordinator | 8443 | Client requests and health checks |
| Prometheus | Coordinator | 8443 | Coordinator metrics, because the chart switches its ServiceMonitor to HTTPS |
| Prometheus | Workers | 8080 | Worker metrics |
| Trino servers | Trino servers | 8080 | Server-to-server traffic, which is still HTTP |

With this change:

- **Keep `process-forwarded=true`.** The ALB still adds `X-Forwarded-*` headers, even when it uses HTTPS to the target. Removing it brings back the 406 error.
- **Remove ALB and Prometheus access to the coordinator's port 8080** after you've tested the new path. Trino servers and the kubelet (the Kubernetes agent on each node) still need it. The chart's policy covers both roles, so you need separate role-specific policies if Prometheus must keep using 8080 on the workers. Adding a second policy doesn't cancel the chart policy's access.
- **The coordinator metrics setup must change.** `management.user` still works only for HTTP, but the ServiceMonitor now uses HTTPS. `OAUTH2` can't use its Basic login. You could add a limited `PASSWORD` login and a Prometheus CA. Alternatively, use `serviceMonitor.coordinator.endpoints` for an explicitly secured HTTP scrape, and keep the coordinator's port 8080 open to Prometheus. **Don't turn on `management.user.https-enabled`**, because users could reach those endpoints through the ALB.
- **This isn't internal HTTPS.** Traffic between Trino servers still uses HTTP, and the worker's shutdown hook doesn't change.
- **The ALB doesn't check Trino's certificate.** Use a trusted, valid certificate anyway if Prometheus or other clients connect directly.

### Example 3: a shutdown hook that shows failures

> [!info] Illustrative Helm values
> This was built from chart 1.45.0's lifecycle and worker access control templates, plus Trino's graceful shutdown documentation. It was **not rendered or deployed**. It assumes HTTP port 8080, the chart's default worker authentication and worker network protection. Combine these rules with any other worker rules.

```yaml
# helm-values
server:
  workerExtraConfig: |
    shutdown.grace-period=120s

accessControl:
  worker:
    type: configmap
    rules:
      rules.json: |-
        {
          "system_information": [
            {"user": "trino-metrics", "allow": ["read"]},
            {"user": "trino-shutdown", "allow": ["write"]}
          ]
        }

worker:
  gracefulShutdown:
    enabled: false
  terminationGracePeriodSeconds: 2400
  lifecycle:
    preStop:
      exec:
        command:
          - /bin/sh
          - -c
          - |-
            until curl --fail --silent --show-error --max-time 10 -X PUT \
              -d '"SHUTTING_DOWN"' \
              -H 'Content-type: application/json' \
              -H 'X-Trino-User: trino-shutdown' \
              http://localhost:8080/v1/info/state
            do
              echo "Trino shutdown request failed; retrying" > /proc/1/fd/2
              sleep 5
            done
            tail --pid=1 -f /dev/null
```

Keep any other `server.workerExtraConfig` settings in the same value, but don't define `shutdown.grace-period` twice. The hook tries again after temporary errors. A permanent 403 still runs until Kubernetes kills the pod, **but the failure isn't hidden**. The message is meant to go to process 1's error output. **Test in your image that it can write there and that the message appears in the container logs.** If `curl` times out after Trino has accepted the request, the hook sends it again. In the source, a repeat request doesn't restart the shutdown, because the worker is already in that state. Alert on failed requests and killed workers.

This example still follows file 05's timing calculation: `10 + (2 × 120) + 1,800 + 30 + 60 = 2,140 s`, rounded up to `2,400 s`. **A failed request uses up part of that time**, so there might not be enough left when a later attempt works.

### Example 4: LDAP login and groups

> [!info] Illustrative configuration files
> These were built from Trino 484's LDAP, group mapping and user mapping documentation. They use an Active Directory layout, and all names and DNs are placeholders. They were not tested against a directory.

On the coordinator, use these settings instead of Example 1's OAuth settings. Set the chart's `authenticationType` to `PASSWORD`, so don't add `http-server.authentication.type` again here:

```properties
http-server.process-forwarded=true
http-server.authentication.allow-insecure-over-http=false
http-server.authentication.password.user-mapping.pattern=([a-z0-9._-]+)
web-ui.authentication.type=FORM
```

Use this as `password-authenticator.properties`:

```properties
password-authenticator.name=ldap
ldap.url=ldaps://ldap.example.com:636
ldap.ssl.truststore.path=/etc/trino-ldap/ca.pem
ldap.bind-dn=CN=trino-login,OU=Services,DC=example,DC=com
ldap.bind-password=${ENV:TRINO_LDAP_LOGIN_PASSWORD}
ldap.user-base-dn=OU=Users,DC=example,DC=com
ldap.group-auth-pattern=(&(objectClass=person)(sAMAccountName=${USER})(memberOf=CN=Trino Users,OU=Groups,DC=example,DC=com))
```

Use this as `group-provider.properties`:

```properties
group-provider.name=ldap
group-provider.group-case=lower
ldap.url=ldaps://ldap.example.com:636
ldap.ssl.truststore.path=/etc/trino-ldap/ca.pem
ldap.admin-user=CN=trino-groups,OU=Services,DC=example,DC=com
ldap.admin-password=${ENV:TRINO_LDAP_GROUP_PASSWORD}
ldap.user-base-dn=OU=Users,DC=example,DC=com
ldap.user-search-filter=(sAMAccountName={0})
ldap.group-name-attribute=cn
ldap.use-group-filter=false
ldap.user-member-of-attribute=memberOf
```

Supply both files through `coordinator.additionalConfigFiles`. Put the CA in a coordinator Secret mount and the passwords in existing Secrets. Give each service account only the directory searches it needs.

If `ana` logs in and belongs to `Trino Users`:

1. Trino uses the login service account to find exactly one entry with `sAMAccountName=ana`. The search also requires membership of `Trino Users`.
2. Trino checks Ana's password by logging in to LDAP with her DN.
3. The strict mapping accepts `ana` unchanged. Trino then looks up her groups as `ana` and changes their names to lowercase.
4. Trino can reuse a successful login for up to `1h`. If Ana's account is removed, her password login may keep working for that long. Her Web UI session lasts up to `1d` by default. Shorten both if needed, and plan separately for running queries.

### Example 5: how combined types handle a request

> [!info] Illustrative walkthrough
> This was built from Trino 484's authentication type documentation and `AuthenticationFilter.java`. All accounts are examples.

The configuration is `http-server.authentication.type=OAUTH2,PASSWORD`. `OAUTH2` maps `ana@example.com` to `ana`. `PASSWORD` allows only `svc-report`. Insecure HTTP is off.

| Request | `OAUTH2` | `PASSWORD` | Result |
|---|---|---|---|
| HTTPS with Ana's valid token | Success | Not tried | User `ana` |
| HTTPS with the correct `svc-report` password | Rejects it, because it isn't a token | Success | User `svc-report` |
| HTTPS with an expired OAuth token | Rejects it | Rejects it, because it isn't a username and password | 401 with both types' login information |
| HTTPS as `svc-report`, with `X-Trino-User: ana` | Rejects the password | Success | Denied, unless `svc-report` is allowed to impersonate `ana` |
| Direct HTTP with the correct password | Not tried | Not tried | 403 |

`PASSWORD` gives anyone in its user list a way around the IdP's multi-factor login. Here, that list has only one service account.

## Recommended starting points

| Area | Starting point | Basis and how to test it |
|---|---|---|
| **Order of work** | TLS, shared secret, authentication, then authorization. Check each step. | **Documented.** Record the test result before starting the next step. |
| **TLS** | An internal ALB that accepts only HTTPS | **Documented:** a load balancer is strongly preferred. Keeping it internal and HTTPS-only is a **Rule of thumb** that limits exposure. Make sure port 80 and direct access fail. |
| **Forwarded headers** | `process-forwarded=true` only on coordinators behind a trusted proxy | **Documented** for a load balancer that ends TLS. Limiting it to coordinators is a **Rule of thumb** that reduces where headers are trusted. From a blocked pod, test requests with and without fake headers. |
| **HTTP logins** | Set `allow-insecure-over-http=false` explicitly with authentication | **Documented:** `true` isn't secure. Setting `false` yourself is a **Rule of thumb** because the code differs. A direct HTTP query should get a 403. |
| **Shared secret** | A separate random value for each cluster, set on every server | **Documented** as required with authentication. Using a different value for each cluster is a **Rule of thumb** that limits damage if one leaks. Compare all workers with `system.runtime.nodes`. |
| **People** | `OAUTH2` with multi-factor authentication and an explicit `OAUTH2` Web UI | **Rule of thumb:** keeps passwords out of Trino and lets the IdP manage accounts. Test every client and an account removal. |
| **Automated clients** | Client credentials with a fixed token endpoint, if the client supports them | **Rule of thumb:** avoids sharing people's passwords or browser tokens. Check the claims, mapping and new secrets. |
| **JWT** | Set the issuer and audience, and use HTTPS JWKS | **Rule of thumb:** limits the tokens accepted. HTTP JWKS is documented as a severe risk. Test tokens with the wrong issuer, audience and expiry. |
| **Password file** | Use it for setup or a short list of automated users | **Documented:** use it to get started. Keeping the list short is a **Rule of thumb** that makes users easier to manage. Test a removed user. |
| **User mapping** | Use a strict rule for allowed domains and names | **Rule of thumb:** stops two people from becoming the same user. Test unexpected domains, names and letter case. |
| **Certificates** | Mount a directory from a Secret, and alert before certificates expire | **Rule of thumb:** allows automatic updates. Do a test renewal, then check the certificate served and the logs. |
| **Internal encryption** | List your requirements first. Compare a supported internal HTTPS setup with EC2 encryption. | **Rule of thumb:** their protection and limits differ. Measure join-heavy queries and confirm each network path. |
| **Coordinator metrics** | Use a scrape login over HTTPS, or the protected HTTP `management.user` setup | **Rule of thumb:** keeps OAuth on without letting ALB users skip login. Test from Prometheus, the ALB and a blocked pod. |
| **Shutdown** | Use a separate user, file rules and protected workers | File rules are one **documented** choice. A separate user and protected workers are **Rules of thumb** that limit access. Test idle and busy workers after each change. |
| **Gateway OAuth** | Turn on `routing.oauth2RoutingEnabled` for several backends | **Documented** in Gateway 22. Test concurrent CLI and JDBC logins, then a stopped backend. Check access to logs. |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| HTTP `406` through the ALB | Trino isn't set to accept `X-Forwarded-*` headers. | Set `process-forwarded=true` on the coordinator and block direct access. Keep it when the ALB uses HTTPS to Trino. |
| HTTP `403` with `Authentication over HTTP is not enabled` | Trino sees the request as HTTP, and insecure HTTP is off. | Check the forwarded protocol and the client path. **Don't turn on insecure HTTP.** |
| HTTP `403` for a management endpoint | The user doesn't have the needed `system_information` permission, or impersonation was denied. | Check the authenticated user, `X-Trino-User`, `management.user` and access rules. |
| HTTP `401` after a valid login | Every type rejected it. The issuer, audience, claim, expiry, clock or mapping could be wrong. | Read the combined error and Trino's logs. Compare the claims without sharing the token. |
| Anyone can query over HTTP with only a username | `insecure` is in use, or insecure HTTP is on | Restrict network access, then fix the types and set `allow-insecure-over-http=false`. Check audit records. |
| A worker is ready but isn't in the cluster after you add authentication | Its shared secret is missing or different. | Use the same secret on every server. A value changed only in a Kubernetes Secret doesn't update running environment variables. |
| A coordinator or worker exits with an unused-property error | A coordinator-only setting reached the workers, or an option doesn't apply to the chosen type. | Find the property in the log. Move it, or turn on the feature it belongs to. |
| An LDAP service account is configured, but Trino won't start | `ldap.user-base-dn` is missing. | Add it. See [the differences](#where-documentation-and-code-differ-in-484). |
| Users return to HTTP or an internal address after logging in | Trino is using the wrong forwarded protocol or host. | Check the headers at each proxy and the exact registered callback address. |
| A browser login works, but the CLI or JDBC login never finishes | The login requests reached different coordinators. | Turn on OAuth routing in Gateway 22. Cookies alone don't fix this. |
| Everyone must log in again after a restart | A key for login state, refresh tokens or Web UI sessions was random. | Give each feature you use its own fixed secret. This doesn't recover a login already in progress. |
| Everyone with a refresh-enabled login must log in again after an upgrade | Their Trino tokens came from another version. | Plan for new logins, even with a fixed key. See [the differences](#where-documentation-and-code-differ-in-484). |
| OAuth with JWT access tokens fails at the userinfo endpoint | The IdP's userinfo endpoint doesn't accept those tokens. | **Documented:** set `oidc.use-userinfo-endpoint=false` so Trino checks the JWT locally. |
| The Web UI shows a password form instead of single sign-on | `PASSWORD` is also configured, and you didn't choose a Web UI type. | Set `web-ui.authentication.type=oauth2`. |
| A client certificate works directly but not through the ALB | The ALB ended the client's TLS connection. | Use an NLB TCP listener, or the Gateway's client certificate feature. |
| Kerberos works with the pod name but not the public name | The service principal doesn't match the public name. | Use a principal for the public name, set `principal-hostname`, and check DNS and clocks. |
| Trino still uses the old certificate after renewal | The Secret uses `subPath`, the update hasn't arrived, or the file failed to load. | Check the mounted file's expiry and the `Unable to reload SslContext.` warning. Mount the whole directory. |
| A removed LDAP user can still log in | The login is still in Trino's cache. | Shorten `ldap.cache-ttl` if needed. Account for Web UI sessions and running queries separately. |
| Two people appear as the same Trino user | User mapping is too broad. | Block the affected names, make the mapping strict, and review past activity. |
| The coordinator stops appearing in metrics after you add login | Prometheus uses HTTP, or it can't use the configured login type. | Use HTTPS with a supported login, or the protected `management.user` setup. |
| Worker metrics return 403 after you turn on graceful shutdown | The chart's generated rules allow only the shutdown user. | Add a worker `read` rule for the metrics user. |
| Worker metrics return 401 because a password was sent | The worker uses `insecure`, which rejects passwords. | Send only the username, or fully configure worker authentication. Recheck the hook if you do that. |
| A worker uses all its termination time without `Shutdown requested` | The hook got a 401 or 403, or couldn't connect. The chart's hook hides this. | Check worker authentication, `management.user`, access rules and HTTP. |
| The container restarts after HTTP is turned off | The chart's liveness probe still uses HTTP. | Keep HTTP on and protect it, or change the chart. |
| An expected backup login isn't tried during an LDAP outage | The LDAP error stopped the login request. | Fix LDAP and use your tested recovery plan. See [the differences](#where-documentation-and-code-differ-in-484). |

## Debugging

**Don't copy passwords, tokens, cookies, private keys, full request headers or complete result links into tickets, chats or websites.** An online JWT decoder is also an outside website, so don't paste real tokens into one.

1. **Find where the request fails.** It could be DNS, TLS, the ALB, Trino authentication, user mapping, impersonation or access control.
2. **Check how Trino received it.** Was it direct HTTP, direct HTTPS or forwarded HTTPS? Check the ALB listener, target protocol and `X-Forwarded-Proto`.
3. **Use the status code as a clue, then check the message and logs:**

| Status | First thing to check |
|---|---|
| `401` | Login type, credentials, token checks and user mapping |
| `403` | Secure connection rules, impersonation or permissions |
| `406` | Forwarded headers |
| `503` | Whether Trino is still starting, or the load balancer has a healthy target |

4. **Check the certificate at each TLS connection.** Check its names, expiry, CA chain and key format. The ALB and Trino can have different certificates.
5. **Compare names.** Compare the login name, mapped name, `X-Trino-User` and group provider lookup name.
6. **Test each login type separately outside production.** Then combine them, and test success, failure and an outage for each type.
7. **Check internal membership separately.** A working client login doesn't prove that workers have joined.
8. **Test shutdown from a pod deletion.** Check the worker's log, state and final exit. Don't test this first on a production worker.

This query shows the user whose permissions the session uses:

```sql
SELECT current_user;
```

These example commands only read information and haven't been run:

```bash
curl --verbose https://trino.example.com/v1/info
openssl s_client -connect trino.example.com:443 -servername trino.example.com </dev/null
kubectl -n data logs <worker-pod-name>
```

`/v1/info` is public, so the first command checks the connection, **not a login**. Don't use `curl --insecure` to say that a certificate works.

For a short test, you can use these log levels:

```properties
# not-validated: Java logger names, not Trino properties
io.trino.server.security.oauth2=DEBUG
io.trino.server.ui.OAuth2WebUiAuthenticationFilter=DEBUG
io.trino.plugin.password=DEBUG
```

In the chart, add them to `additionalLogProperties`. This changes both roles, so **they may restart**. Treat debug logs as sensitive, then turn the extra logging off. For Kerberos, test the keytab and KDC separately first. The documentation's Java Kerberos debug setting can also reveal sensitive details.

### Where documentation and code differ in 484

**The main text follows the documentation in each case.** If two documentation pages disagree, it follows the more specific reference page. "Code" means Trino 484 or Airlift 451, the library version it uses. Documentation paths are under `docs/src/main/sphinx/`, and core paths are under `core/trino-main/src/main/java/io/trino/server/`.

| Topic | What the documentation says | What the code does | What it means for you |
|---|---|---|---|
| **When insecure HTTP turns off** | `admin/properties-http-server.md`: it automatically becomes `false` when authentication is active. `security/tls.md` says this happens with an authenticator **and** HTTPS. | `security/ServerSecurityModule.java`: the default changes only if HTTPS or `process-forwarded` is on, and the type isn't just `insecure`. | **Security risk:** authentication alone may leave username-only HTTP access open. Set `allow-insecure-over-http=false` explicitly. |
| **Default Web UI login** | `admin/properties-web-interface.md`: the default is `FORM`. | `ui/WebUiLegacyAuthenticationModule.java`: the default is form login if `PASSWORD` is configured. Otherwise, it uses the first authentication type. | Always set `web-ui.authentication.type`. |
| **Trying the next login type** | `security/authentication-types.md`: types and password checks run in order until one succeeds. | `security/AuthenticationFilter.java` and `PasswordAuthenticator.java` (same folder): a normal rejection moves on, but an unexpected error can stop the request. `ui/PasswordManagerFormAuthenticator.java` can continue after one. | **Queries may fail:** a backup login may not work during an outage. Test each client and have a recovery plan. |
| **LDAP service account settings** | `security/ldap.md` requires `ldap.bind-dn`, `ldap.bind-password` and `ldap.group-auth-pattern`. | `plugin/trino-password-authenticators/src/main/java/io/trino/plugin/password/ldap/LdapAuthenticator.java` also requires `ldap.user-base-dn`. | **Trino won't start without it.** Set it as well. |
| **Refresh token issuer** | `security/oauth2.md`: the issuer is mainly for debugging, and Trino adds its version. | `security/oauth2/JweTokenSerializerModule.java` adds the version, and `JweTokenSerializer.java` requires an exact match. | **Queries may fail after an upgrade** until users log in again. A shared key doesn't prevent this. |
| **Hostnames with internal HTTPS** | `security/internal-communication.md`: hostnames in `discovery.uri` aren't supported. Use the coordinator's IP address. | `core/trino-main/src/main/java/io/trino/node/InternalCommunicationForDiscoveryModule.java` looks up the hostname and uses its IP address for the connection. | Don't rely on this unsupported behaviour. A Service IP address also isn't the coordinator pod's address. Follow the documentation. |
| **Password-protected PEM files** | `security/tls.md` and `security/inspect-pem.md`: they aren't supported. `admin/properties-http-server.md` says `http-server.https.keystore.key` is the PEM or Java key store password. | Airlift 451's `ReloadableSslContextFactoryProvider.java` passes this password to its PEM loader, and `PemReader.java` can read encrypted PEM keys. | The TLS pages give the specific rule for PEM files. Use an unencrypted PEM key in a protected Secret, or a documented password-protected key store. |
| **HTTPS trust store path and password** | `admin/properties-http-server.md` lists both as boolean values that default to `false`, but describes them as a file location and password. | Airlift 451's `HttpsConfig.java` takes text values, with no default path or password. | `true` and `false` aren't useful file paths. This file follows the descriptions. Set the path and password only if you need them. |
| **Header mapping file** | The table in `security/user-mapping.md` repeats the `.pattern` property for the mapping file. | `security/HeaderAuthenticatorConfig.java` uses `http-server.authentication.header.user-mapping.file`. | The page describes file mapping for each type, so the repeated property looks like a mistake. Putting a file path in `.pattern` would make it a pattern and **could stop logins**. Use `.file`. |
| **What the default access control allows** | `security/overview.md`: all operations are allowed. `security/built-in-system-access-control.md`: impersonation and graceful shutdown aren't. | `lib/trino-plugin-toolkit/src/main/java/io/trino/plugin/base/security/DefaultSystemAccessControl.java` matches the second page. | **A shutdown request can be denied**, so active queries may fail when the worker is killed. This file follows the more specific page. |
| **Where metrics are available** | `admin/openmetrics.md` first says they're on the coordinator. It later says each node has its own metrics. | `security/ServerSecurityModule.java` protects the metrics endpoint on both roles. | Scrape the coordinator and every worker. |

Where a documentation page disagrees with itself, such as the trust store descriptions or metrics locations, this file uses the explanation that makes sense with the rest of the page. The table shows both versions.

## Checklist

- [ ] TLS, client authentication, internal authentication and authorization are all set up and tested separately.
- [ ] The ALB accepts HTTPS only, and port 80 never forwards to Trino.
- [ ] Clients can't reach the coordinator or workers directly.
- [ ] Network rules are enforced, not just created.
- [ ] `process-forwarded=true` is set only where a trusted proxy sends client requests.
- [ ] `allow-insecure-over-http=false` is set explicitly on the coordinator, and a direct HTTP query gets a 403.
- [ ] Every server in a cluster has the same shared secret, and each cluster has a different one.
- [ ] All expected workers appear in `system.runtime.nodes` after secret or TLS changes.
- [ ] If I use internal HTTPS, I follow the IP address, HTTPS and shared secret requirements. If I use EC2 encryption, I've checked my instance types and network paths.
- [ ] Certificates have the right names, and renewals are tested and monitored.
- [ ] Secret file mounts don't use `subPath` when files must reload.
- [ ] The OAuth callback and logout addresses exactly match the public name.
- [ ] The OAuth claim used for usernames is unique and stable, and users can't change it.
- [ ] JWT issuer and audience checks are on, and JWKS uses HTTPS.
- [ ] LDAP uses LDAPS. If it uses a service account or group pattern, `ldap.user-base-dn` is set.
- [ ] Every combined login type meets the same security requirements, or is limited to specific accounts.
- [ ] `insecure` isn't combined with another authentication type.
- [ ] User mapping can't give two people the same username.
- [ ] Group lookups use the final mapped username.
- [ ] The Web UI type is set explicitly and doesn't use `FIXED` for normal users.
- [ ] Session, login cache and token times match the account removal policy.
- [ ] Gateway OAuth routing works with the CLI and JDBC, and only approved people can read request logs.
- [ ] I've tested refresh tokens and planned new logins for upgrades.
- [ ] I can scrape every server, and any `management.user` is coordinator-only, HTTP-only and read-only.
- [ ] I've tested probes and worker shutdown with the final authentication, TLS and network settings.
- [ ] A test worker logs `Shutdown requested` before it exits.
- [ ] Access control rules from [[13 - Authorization, Secrets and AWS Permissions]] are in place before users connect.

## Sources

Repository files were read at the stated versions on 2026-12-01, as were the web pages. Nothing was run. The online AWS, Kubernetes and cert-manager pages can change.

### Trino 484 documentation

Under `docs/src/main/sphinx/`:

- `security/`: `overview.md`, `tls.md`, `inspect-pem.md`, `internal-communication.md`, `authentication-types.md`, `password-file.md`, `ldap.md`, `salesforce.md`, `oauth2.md`, `kerberos.md`, `certificate.md`, `jwt.md`, `user-mapping.md`, `group-mapping.md`, `built-in-system-access-control.md`, `secrets.md`, and the impersonation and system information rules in `file-system-access-control.md`.
- `admin/`: `properties-http-server.md`, `properties-web-interface.md`, `web-interface.md`, `openmetrics.md` and `graceful-shutdown.md`.
- `develop/header-authenticator.md`, the authentication sections and options in `client/cli.md` and `client/jdbc.md`, and the authentication entries in `release/release-480.md` and `release/release-484.md`.

### Trino 484 and Airlift 451 source

- Under `core/trino-main/src/main/java/io/trino/server/`: `security/` (the filter, resource security, types, their configuration and user mapping), including its `jwt/` and `oauth2/` folders. Also the Web UI authentication files in `ui/`, `InternalAuthenticationManager.java`, the `InternalCommunication*.java` files, `HttpRequestSessionContextFactory.java`, `ServletSecurityUtils.java`, `ServerInfoResource.java` and `NodeStateManager.java`. Some of these were read only in part.
- `core/trino-main/src/main/java/io/trino/node/InternalCommunicationForDiscoveryModule.java`, `core/docker/bin/health-check`, and `FileBasedSystemAccessControl.java` and `DefaultSystemAccessControl.java` in `lib/trino-plugin-toolkit`.
- Password, LDAP, Salesforce and file group configuration in `plugin/trino-password-authenticators`, including `LdapAuthenticator.java` and `EncryptionUtil.java`. Also LDAP group configuration in `plugin/trino-ldap-group-provider`.
- Airlift 451: [HttpServerConfig](https://raw.githubusercontent.com/airlift/airlift/451/http-server/src/main/java/io/airlift/http/server/HttpServerConfig.java), [HttpServer](https://raw.githubusercontent.com/airlift/airlift/451/http-server/src/main/java/io/airlift/http/server/HttpServer.java), [HttpsConfig](https://raw.githubusercontent.com/airlift/airlift/451/http-server/src/main/java/io/airlift/http/server/HttpsConfig.java), [RejectForwardedRequestCustomizer](https://raw.githubusercontent.com/airlift/airlift/451/http-server/src/main/java/io/airlift/http/server/RejectForwardedRequestCustomizer.java), [ReloadableSslContextFactoryProvider](https://raw.githubusercontent.com/airlift/airlift/451/http-server/src/main/java/io/airlift/http/server/ReloadableSslContextFactoryProvider.java), [PemReader](https://raw.githubusercontent.com/airlift/airlift/451/security/src/main/java/io/airlift/security/pem/PemReader.java) and [ConfigurationLoader](https://raw.githubusercontent.com/airlift/airlift/451/configuration/src/main/java/io/airlift/configuration/ConfigurationLoader.java).

### Helm chart 1.45.0 and Trino Gateway 22

- Chart, under `charts/trino/`: `values.yaml`, and `_helpers.tpl`, `configmap-coordinator.yaml`, `configmap-worker.yaml`, `configmap-access-control-worker.yaml`, `deployment-coordinator.yaml`, `deployment-worker.yaml`, `secret.yaml`, `secret-servicemonitor.yaml`, `ingress.yaml` and `httproute.yaml` in `templates/`. Other parts of the deployment rely on [[04 - Deploying Trino on EKS]].
- Gateway documentation, under `docs/`: the OAuth sections of `routing-logic.md` and `installation.md`, and the client certificate section of `security.md`.

### AWS, Kubernetes, cert-manager and OpenID

- ALB: [forwarded headers](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/x-forwarded-headers.html), [target groups and target certificates](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-target-groups.html), [mutual TLS](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/mutual-authentication.html) and [user authentication](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html).
- NLB: [overview](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/introduction.html) and [TCP and TLS listeners](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/load-balancer-listeners.html).
- [EC2 data protection](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/data-protection.html), for encryption between instances, and [AWS Load Balancer Controller annotations](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/ingress/annotations/).
- [Kubernetes Secrets](https://raw.githubusercontent.com/kubernetes/website/main/content/en/docs/concepts/configuration/secret.md), [cert-manager Certificate output formats](https://cert-manager.io/docs/usage/certificate/) and [OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html).

## Self-check questions

1. You set `process-forwarded=true`, and all ALB requests work. Why must you still block direct access to port 8080?
2. What does the documentation say about insecure HTTP after you turn on `PASSWORD`? What should you still set, and why?
3. Workers don't have an authentication type. Why do they still need the same shared secret as the coordinator?
4. A browser login works through Trino Gateway with two backends, but CLI logins never finish. Why doesn't cookie routing fix this, and what does?
5. Does giving both coordinators the same refresh token key let users stay logged in during a Trino version upgrade?
6. You add `PASSWORD` after `OAUTH2` as a backup. What happens to the multi-factor requirement and the default Web UI login? Can you count on the backup in every outage?
7. You add `management.user=metrics` to both roles, but the shutdown hook uses `trino-shutdown`. Why can shutdown fail without an obvious error?
8. Why can't you use Trino's `CERTIFICATE` type by turning on mutual TLS at an ALB?

> [!success]- Answers
> 1. Trino trusts forwarded headers but can't tell whether the ALB added them. A direct client could falsely claim that its connection uses HTTPS. It would still need valid credentials, but Trino would accept them over unencrypted HTTP. Forged host headers could also affect Trino's links.
> 2. The documentation says it automatically becomes `false` when authentication is active. Set `http-server.authentication.allow-insecure-over-http=false` yourself. The code changes the default only if HTTPS or `process-forwarded` is on, so authentication alone could leave username-only access open.
> 3. The documentation requires the same secret on every server when client authentication is on. Servers use it to prove that they belong to the cluster. A worker with the wrong one can still look ready in Kubernetes, but it can't join the cluster.
> 4. The CLI and browser are separate clients, so the CLI's polling requests don't send the browser's cookie. Only the coordinator that started the login knows its progress. Set `routing.oauth2RoutingEnabled: true` so every part of the login reaches it, and protect the request logs.
> 5. Don't rely on it. The documentation says that Trino adds its version to the issuer and that the issuer is mainly for debugging. In the code, the issuer must match exactly, so plan for users to log in again after an upgrade.
> 6. `PASSWORD` gives its users a way around the IdP's multi-factor login. The Web UI changes to `FORM` unless you choose another type. The documentation says types are tried in order until one succeeds, but in the code, an unexpected error in an earlier one can stop the request. Test a separate recovery plan.
> 7. On the workers, an HTTP management request gets the identity `metrics` and then asks to use `trino-shutdown`. The chart's generated rules don't allow that impersonation, so Trino returns a 403. The chart's `curl` command doesn't use `--fail`, so the hook keeps waiting while the worker stays `ACTIVE`. Set `management.user` only on the coordinator.
> 8. The ALB ends the client's TLS connection and puts certificate details in HTTP headers. Trino's `CERTIFICATE` type needs the certificate from its own TLS connection. Use an NLB TCP listener or Trino Gateway's client certificate feature.

**Next:** [[13 - Authorization, Secrets and AWS Permissions]]
