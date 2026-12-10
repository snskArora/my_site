#kafka #security #operations

# Security, Monitoring and the Wider Family

> [!abstract] What you will learn
> - How Kafka secures a connection in four steps: encryption with TLS, authentication, authorization with ACLs, and quotas.
> - Which SASL mechanisms Kafka 4.3.2 supports (SCRAM, OAUTHBEARER and others), how Strimzi 1.3.1 exposes them, and how IAM authentication on Amazon MSK differs.
> - How to design ACLs for producers, consumers and tools, how the principal name is formed, and how to read an authorizer "Denied" log line.
> - How Strimzi exposes broker, controller, Connect and lag metrics to Prometheus, and which metric names actually produce data.
> - A small, verified set of alerts written in PromQL, and why some metrics in the Kafka docs give no data on 4.3.2.
> - What REST Proxy and the Strimzi HTTP Bridge are for, and what they do to your security model.
> - How Amazon MSK and MSK Connect, Confluent Platform, Confluent Cloud and Redpanda describe themselves on their own pages, and how to tell which distribution and version you run.

## Summary

Kafka security is a chain of four links, applied to every connection on every listener. First, TLS (Transport Layer Security) encrypts the bytes on the wire. Second, authentication proves who the client is, either with a TLS client certificate or with SASL (Simple Authentication and Security Layer, a framework that lets Kafka plug in mechanisms such as SCRAM passwords or OAuth tokens). The result is a principal, a name such as `User:orders-writer`. Third, the authorizer checks each request against ACLs (access control lists): rules that say which principal may perform which operation on which resource. Fourth, quotas cap how much of a broker one principal or client may use. Kafka ships all four, but none is on by default: a plain broker accepts anyone on a `PLAINTEXT` listener.

On Strimzi you switch the links on in two resources. The `Kafka` resource sets `tls` and `authentication` per listener and `authorization` for the cluster ([[06 - Kafka on Kubernetes with Strimzi]]). Each `KafkaUser` creates one principal with its credentials, ACLs and quotas. Strimzi 1.3.1 offers `tls` (mutual TLS) and `scram-sha-512` directly; OAuth and anything else go through `type: custom`. Strimzi also secures its own internal traffic with mutual TLS and adds its internal components as super users.

Monitoring rests on three sources. Brokers and controllers publish JMX (Java Management Extensions) metrics, the Java standard for exposing numbers from a running program. Strimzi turns them into Prometheus metrics with either the Prometheus JMX Exporter or the Strimzi Metrics Reporter, on port 9404. Kafka Exporter adds consumer lag. A handful of metrics catch most broker incidents: under-replicated and under-min-ISR partitions, offline partitions, the active controller count, fenced brokers, offline log directories and thread idle ratios. Be careful with the Kafka docs' general metrics table: several controller metrics listed there are not registered by 4.3.2 at all, and alerts built on them stay silent.

The wider family is a set of products that speak the Kafka protocol. Amazon MSK runs Apache Kafka for you, with its own IAM (Identity and Access Management) authentication. MSK Connect runs Kafka Connect for you. Confluent Platform is Confluent's distribution with commercial features; Confluent Cloud is Confluent's hosted service. Redpanda is a separate implementation of the Kafka protocol. This file reports what each says about itself on its own pages, dated, without ranking them.

## Vocabulary added in this file

These terms add to the glossary in [[01 - How Kafka Works]] and [[06 - Kafka on Kubernetes with Strimzi]].

| Term | Meaning in this series |
|---|---|
| Security protocol | One of `PLAINTEXT`, `SSL`, `SASL_PLAINTEXT`, `SASL_SSL`, set per listener in `listener.security.protocol.map` and on clients in `security.protocol`. "SSL" in Kafka names means TLS. |
| mTLS | Mutual TLS: the client also presents a certificate, which authenticates it. |
| SASL mechanism | The method used inside SASL: `GSSAPI` (Kerberos), `PLAIN`, `SCRAM-SHA-256`, `SCRAM-SHA-512` or `OAUTHBEARER`. |
| SCRAM | Salted Challenge Response Authentication Mechanism: username and password, where the broker stores only salted hashes and the password never crosses the wire. |
| OAUTHBEARER | The SASL mechanism that carries an OAuth 2.0 access token, usually a JWT (JSON Web Token), issued by an identity provider. |
| Principal | The authenticated identity of a connection, written `User:<name>`. ACLs and quotas refer to it. |
| Authorizer | The broker and controller plugin that allows or denies each request. In KRaft the built-in one is `StandardAuthorizer`. |
| ACL | One rule: principal P is allowed or denied operation O from host H on resources matching pattern R. |
| Super user | A principal listed in `super.users`; the authorizer allows it everything without checking ACLs. |
| Quota | A per-broker limit on bytes per second, request-handler time or partition mutations for a user, a client ID or both. |
| JMX / MBean | Java Management Extensions, and one named object in it (for example `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions`). |
| Exporter | A program that turns metrics into the Prometheus text format on an HTTP endpoint. |
| Kafka Exporter | A separate open-source exporter that Strimzi can deploy to publish consumer group lag and topic offsets. |
| Distribution | A packaged product that runs Kafka or the Kafka protocol: Apache Kafka on Strimzi, Amazon MSK, Confluent Platform, Confluent Cloud, Redpanda. |

## The security chain in one picture

```mermaid
flowchart LR
  C["Client (producer, consumer, Connect worker, tool)"]
  subgraph B["Broker listener"]
    T["1. TLS handshake (encryption, optional client certificate)"]
    A["2. Authentication (mTLS or SASL mechanism)"]
    P["Principal, for example User:orders-writer"]
    Z["3. Authorizer: ACLs, super users"]
    Q["4. Quotas: bytes/s, request time, mutations"]
    R["Request handled"]
  end
  C --> T --> A --> P --> Z --> Q --> R
  Z -- "denied" --> E["Error such as TOPIC_AUTHORIZATION_FAILED"]
```

The order matters for debugging. A TLS problem fails before authentication, so the client never gets a principal. An authentication problem closes the connection. An authorization problem is a normal response with an error code, so the connection stays up and only that request fails. Quotas never reject: they delay responses ([[07 - Operations and Upgrades]]).

## Listeners and security protocols

Every listener has a name and a security protocol. The Kafka docs: "The security protocol of each listener is defined in a separate configuration: `listener.security.protocol.map`", and the possible protocols are `PLAINTEXT`, `SSL`, `SASL_PLAINTEXT` and `SASL_SSL`. "The plaintext protocol provides no security" (`docs/security/listener-configuration.md`).

| Protocol | Encryption | Authentication |
|---|---|---|
| `PLAINTEXT` | none | none (principal `User:ANONYMOUS`) |
| `SSL` | TLS | none, or the client certificate if the broker sets `ssl.client.auth=required` |
| `SASL_PLAINTEXT` | none | a SASL mechanism |
| `SASL_SSL` | TLS | a SASL mechanism |

In KRaft, controllers use their own listener, named in `controller.listener.names`, which "cannot be set to the same value as the inter-broker listener", and "the listener should be isolated since clients do not work with it anyway" (same page). Admin requests that change metadata go to a broker listener and are forwarded to the controller inside an `Envelope` request; "Authorization of these requests is done on the controller node", against the original client principal (`docs/security/authorization-and-acls.md`, "KRaft Principal Forwarding"). That is why ACLs and the authorizer must be configured on controllers too.

On Strimzi you never write these properties. Each entry in `spec.kafka.listeners` becomes one listener, `tls: true` makes it `SSL` or `SASL_SSL`, and `authentication.type` picks the mechanism ([[06 - Kafka on Kubernetes with Strimzi]]). Strimzi also creates its own internal control-plane and replication listeners, secured by default with "`tls` encryption with `mtls` authentication" (`documentation/modules/security/con-internal-cluster-security.adoc`). Strimzi 1.3.1 adds an Early Access annotation, `strimzi.io/internal-cluster-security`, to change that; the docs warn that with authentication `none` "all internal connections between the Kafka cluster components are unauthenticated and use the `ANONYMOUS` principal". **Rule of thumb:** leave the annotation off in production until the feature leaves Early Access.

## Encryption with TLS

### What TLS costs

The Kafka docs note "a performance degradation when SSL is enabled, the magnitude of which depends on the CPU type and the JVM implementation" (`docs/security/security-overview.md`). [[01 - How Kafka Works]] explains the main reason: with TLS the broker cannot use zero copy (`sendfile`), so consumer and follower traffic passes through the JVM to be encrypted. **Rule of thumb:** budget extra broker CPU when you turn TLS on, and measure it by comparing `NetworkProcessorAvgIdlePercent` and pod CPU before and after on a staging cluster with production-like traffic.

### Settings that matter

| Setting | Default | When to change | Risk |
|---|---|---|---|
| `ssl.enabled.protocols` | `TLSv1.2,TLSv1.3` (`SslConfigs.java`; generated configuration reference) | Rarely. Only to drop TLSv1.2 when every client supports TLSv1.3. | Adding older protocols weakens security; see the warning below. |
| `ssl.endpoint.identification.algorithm` | `https` (clients and brokers) | Never in production. The docs show it "may be disabled by setting ... to an empty string" (`encryption-and-authentication-using-ssl.md`, "Host Name Verification"). | An empty value turns off host name checks, which allows man-in-the-middle attacks. |
| `ssl.client.auth` (broker) | `none` | Set `required` for mTLS listeners. The docs: "The usage of "requested" is discouraged as it provides a false sense of security and misconfigured clients will still connect successfully." | `requested` lets clients without certificates in. |
| `ssl.keystore.type`, `ssl.truststore.type` | `JKS` | `PKCS12` or `PEM`. PEM keys and certificates can be given inline since 2.7 (`ssl.keystore.key`, `ssl.keystore.certificate.chain`, `ssl.truststore.certificates`). | Inline PEM private keys sit in configuration; the docs say they "should be encrypted or externalized". |

> [!warning] The TLS overview page lists old protocols as an example
> The broker and client examples in `encryption-and-authentication-using-ssl.md` show `ssl.enabled.protocols=TLSv1.2,TLSv1.1,TLSv1`. The configuration reference for `ssl.enabled.protocols` gives the default `TLSv1.2,TLSv1.3` and says it "should be fine for most use cases". Do not copy the example; it would enable protocols that are no longer considered safe. See [Where documentation and code differ](#where-documentation-and-code-differ).

The docs' "Common Pitfalls in Production" are worth knowing before you ask a corporate CA (certificate authority) for broker certificates: brokers need both the server and the client authentication "Extended Key Usage", because "every broker will behave as both the client and the server towards other brokers"; certificates signed by an intermediate CA need the whole chain; and CAs sometimes drop the requested SAN (subject alternative name) fields, which breaks host name verification.

### TLS on Strimzi

Strimzi creates two CAs per cluster ([[06 - Kafka on Kubernetes with Strimzi]]). The cluster CA signs broker certificates; clients trust it through the Secret `<cluster>-cluster-ca-cert`. The clients CA signs `KafkaUser` certificates. Both are valid 365 days by default and renewed 30 days before expiry (`spec.clusterCa.validityDays`, `renewalDays`; `con-certificate-renewal.adoc`). Renewal is the operational risk: "When a CA certificate expires, components and clients that still trust the old certificate do not accept connections from peers whose certificates were signed by the CA private key. The components and clients must trust the _new_ CA certificate instead." Clients outside Kubernetes that copied `ca.crt` once will break at the next CA renewal unless something updates their trust store. `maintenanceTimeWindows` limit when automatic renewal restarts happen, but "They do *not* apply to custom or externally managed certificates".

Strimzi publishes certificate expiry as an operator metric, `strimzi_certificate_expiration_timestamp_ms`, used by its example alert (`packaging/examples/metrics/prometheus-install/prometheus-rules/prometheus-kafka-certificate-rules.yaml`). Worked example 4 turns it into a useful alert.

The 1.3.0 CHANGELOG deprecates PKCS12 files in CA and user Secrets: "Once removed, the CA certificate Secrets and User Secrets will only contain certificates in the PEM format." **Rule of thumb:** configure new clients from the PEM keys (`ca.crt`, `user.crt`, `user.key`) now, so that the change does not break them later.

## Authentication

### The mechanisms Kafka 4.3.2 supports

The docs list SSL client certificates and five SASL mechanisms (`docs/security/security-overview.md`, `authentication-using-sasl.md`):

| Mechanism | How the client proves itself | Where credentials live | Notes from the docs |
|---|---|---|---|
| mTLS (`SSL` with `ssl.client.auth=required`) | Client certificate | The client's keystore; the broker trusts the CA | Principal defaults to the full distinguished name, for example `CN=writeuser,OU=Unknown,...`; `ssl.principal.mapping.rules` shortens it. |
| `GSSAPI` | Kerberos ticket | Kerberos KDC (key distribution center) | Needs a Kerberos infrastructure. Rare on EKS. |
| `PLAIN` | Username and password sent as is | By default the broker's JAAS file | "SASL/PLAIN should be used only with SSL as transport layer". The default stores clear passwords on disk unless you plug in callback handlers. |
| `SCRAM-SHA-256` / `SCRAM-SHA-512` | Salted challenge and response | The KRaft metadata log | Iterations default 4096, the minimum. "SCRAM should be used only with TLS-encryption". |
| `OAUTHBEARER` | OAuth 2.0 access token | The identity provider | The default implementation uses unsecured JWTs and "is only suitable for use in non-production Kafka installations". Production uses the built-in JWT retrievers and validator or custom callback handlers. |
| Delegation tokens | A shared secret obtained after a first authentication | The metadata log | "a lightweight authentication mechanism to complement existing SASL/SSL methods". |

JAAS (Java Authentication and Authorization Service) is the Java login framework; clients pass its configuration in `sasl.jaas.config`.

A SCRAM client looks like this (from the docs; the password is a placeholder):

```properties
security.protocol=SASL_SSL
sasl.mechanism=SCRAM-SHA-512
sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required username="orders-writer" password="<placeholder-password>";
ssl.truststore.type=PEM
ssl.truststore.location=/etc/kafka/certs/ca.crt
```

### SCRAM: what the docs say about storing credentials

"The default SCRAM implementation in Kafka stores SCRAM credentials in the metadata log." The docs call this "suitable for production use in installations where KRaft controllers are secure and on a private network" and recommend strong passwords and high iteration counts "to protect against brute force attacks if KRaft controllers security is compromised" (`authentication-using-sasl.md`, "Security Considerations for SASL/SCRAM"). Together with the note in [[01 - How Kafka Works]] that the metadata log stores sensitive data unencrypted, this gives a **Rule of thumb**: encrypt controller and broker volumes (on EKS, an encrypted EBS StorageClass as in [[06 - Kafka on Kubernetes with Strimzi]]) and treat access to controller pods and volumes like access to a password store.

### OAUTHBEARER in production

The 4.3.2 docs describe a production setup built into Kafka: brokers validate tokens against the identity provider's JWKS (JSON Web Key Set) endpoint with `OAuthBearerValidatorCallbackHandler`, and clients fetch tokens with the `client_credentials` grant, using either a client secret or a signed JWT assertion. The client example from the docs, with placeholders:

```properties
security.protocol=SASL_SSL
sasl.mechanism=OAUTHBEARER
sasl.jaas.config=org.apache.kafka.common.security.oauthbearer.OAuthBearerLoginModule required ;
sasl.oauthbearer.client.credentials.client.id=orders-writer
sasl.oauthbearer.client.credentials.client.secret=<placeholder-secret>
sasl.oauthbearer.scope=kafka
sasl.oauthbearer.token.endpoint.url=https://idp.example.com/oauth2/v1/token
```

Tokens expire. Kafka refreshes them in the background (`sasl.login.refresh.window.factor` and related settings; "The default values are usually reasonable"). Brokers only force a client to re-authenticate on an open connection if `connections.max.reauth.ms` is set; its default is `0`, which means never (`BrokerSecurityConfigs.java`). **Rule of thumb:** with OAuth, set `connections.max.reauth.ms` on the listener to no more than the token lifetime, so that a revoked identity loses its open connections. Strimzi's OAuth listener example sets it, to `3600` (`con-oauth-server-config.adoc`). The property is in milliseconds, so that value means 3.6 seconds; write the lifetime you intend in milliseconds, for example 3600000 for one hour.

> [!warning] Built-in OAuth needs a JVM system property that the SASL page does not mention
> Since 4.0, Kafka's built-in OAuth classes refuse any token or JWKS URL that is not listed in the JVM system property `org.apache.kafka.sasl.oauthbearer.allowed.urls`, whose default is empty (`docs/configuration/system-properties.md`; `docs/getting-started/upgrade.md`, 4.0 notes). Files read by the assertion options need `org.apache.kafka.sasl.oauthbearer.allowed.files`. The examples in `authentication-using-sasl.md` do not show these properties, so a client or broker configured from them alone fails with a `ConfigException` ("The URL cannot be accessed due to restrictions"). See [Where documentation and code differ](#where-documentation-and-code-differ).

### Authentication on Strimzi 1.3.1

| Listener `authentication.type` | Kafka mechanism | Credentials from | `KafkaUser.spec.authentication.type` |
|---|---|---|---|
| `tls` | mTLS (`tls: true` required) | Clients CA, or your own | `tls` (Strimzi issues a certificate) or `tls-external` (you issue it) |
| `scram-sha-512` | `SCRAM-SHA-512` | Password generated by the User Operator, or supplied | `scram-sha-512` |
| `custom` | Anything you configure in `listenerConfig`, with `sasl: true` for SASL mechanisms | Your own setup | none: no `KafkaUser` credentials are created |

Sources: `040-Crd-kafka.yaml` and `044-Crd-kafkauser.yaml` (enums), `con-securing-client-authentication.adoc`. The `KafkaUser` Secret for SCRAM holds `password` and a ready `sasl.jaas.config` ([[06 - Kafka on Kubernetes with Strimzi]]).

OAuth on Strimzi: the old `type: oauth` listener authentication was deprecated in 0.49 and the 1.3.1 `v1` CRD no longer accepts it; "Kafka listeners and Kafka clients must now configure OAuth 2.0 using the `custom` authentication type" (`con-oauth-migration.adoc`). Strimzi's own examples use the Strimzi OAuth library (`io.strimzi.kafka.oauth.server.JaasServerOauthValidatorCallbackHandler` and `OAuthKafkaPrincipalBuilder`), which "continues to be packaged with the Strimzi container images" (CHANGELOG 0.49.0). The docs warn: "Do not use sensitive values directly in the `config` section of `custom` authentication. Use Kafka configuration providers to load sensitive values at runtime instead."

### IAM authentication on Amazon MSK

IAM access control is an MSK feature, not part of Apache Kafka. From the AWS pages, read 2026-12-10:

- "IAM access control for Amazon MSK enables you to handle both authentication and authorization for your MSK cluster." "To make IAM access control possible, Amazon MSK makes minor modifications to Apache Kafka source code." ([IAM access control](https://docs.aws.amazon.com/msk/latest/developerguide/iam-access-control.html))
- "You can invoke Apache Kafka ACL APIs for an MSK cluster that uses IAM access control. However, Apache Kafka ACLs have no effect on authorization for IAM identities. You must use IAM policies to control access for IAM identities." (same page)
- Java clients use either `sasl.mechanism=AWS_MSK_IAM` with `software.amazon.msk.auth.iam.IAMLoginModule` and `IAMClientCallbackHandler` from the `aws-msk-iam-auth` library, or `SASL_OAUTHBEARER`; non-Java clients use the `aws-msk-iam-sasl-signer` libraries. "The Amazon MSK client plugin is open-sourced under the Apache 2.0 license." ([Configure clients for IAM access control](https://docs.aws.amazon.com/msk/latest/developerguide/configure-clients-for-iam-access-control.html))
- IAM uses port 9098 inside AWS and 9198 for public access; TLS uses 9094, SCRAM 9096, plaintext 9092 ([Port information](https://docs.aws.amazon.com/msk/latest/developerguide/port-info.html)).
- "MSK Serverless requires IAM access control for all clusters. Apache Kafka access control lists (ACLs) are not supported." ([What is MSK Serverless?](https://docs.aws.amazon.com/msk/latest/developerguide/serverless.html))

The IAM client configuration from that page:

```properties
security.protocol=SASL_SSL
sasl.mechanism=AWS_MSK_IAM
sasl.jaas.config=software.amazon.msk.auth.iam.IAMLoginModule required;
sasl.client.callback.handler.class=software.amazon.msk.auth.iam.IAMClientCallbackHandler
```

`AWS_MSK_IAM` and the `software.amazon.msk.auth.iam` classes come from the AWS library, not from Apache Kafka; AWS documents them for MSK clusters that use IAM access control.

## Principals: what name do ACLs use?

An ACL names a principal, so you must know exactly what name the broker builds. Getting it wrong is the most common reason a correct-looking ACL does nothing.

| How the client authenticated | Principal by default | Source |
|---|---|---|
| `PLAINTEXT` or `SSL` without a client certificate | `User:ANONYMOUS` | `KafkaPrincipal.ANONYMOUS` |
| mTLS, plain Kafka | `User:` plus the full X.500 distinguished name, for example `User:CN=writeuser,OU=Unknown,O=Unknown,L=Unknown,ST=Unknown,C=Unknown`, unless `ssl.principal.mapping.rules` maps it | `authorization-and-acls.md`, "Customizing SSL User Name" |
| mTLS with a Strimzi `KafkaUser` of type `tls` | `User:CN=<KafkaUser name>` | `con-securing-kafka-authorization.adoc` ("the username is the common name from the TLS certificate subject prefixed with `CN=`") |
| SCRAM or PLAIN | `User:<username>` | `authentication-using-sasl.md` |
| OAUTHBEARER (built-in) | `User:` plus the token's principal name (the `sub` claim unless `sasl.oauthbearer.sub.claim.name` says otherwise) | `authentication-using-sasl.md` |
| IAM on MSK | IAM identities are authorized by IAM policies, not ACLs | AWS page above |

Strimzi's User Operator writes ACLs for the right principal automatically. You only need these rules when you add `superUsers`, write ACLs by hand, or read authorizer logs.

## Authorization: the authorizer and ACLs

### How the built-in authorizer decides

For KRaft clusters the docs say to set `authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer` "on all nodes (brokers, controllers, or combined broker/controller nodes)". The ACLs themselves are stored in the metadata log (`authorization-and-acls.md`). Strimzi's `authorization.type: simple` writes exactly that line (`KafkaBrokerConfigurationBuilder.java` lines 618-630).

The decision, from the docs and the code (`metadata/src/main/java/org/apache/kafka/metadata/authorizer/StandardAuthorizerData.java`, `authorize` and `MatchingRuleBuilder`):

```mermaid
flowchart TD
  S["Request: principal, host, operation, resource"] --> SU{"Principal in super.users?"}
  SU -- yes --> AL["Allow"]
  SU -- no --> D{"Any matching DENY ACL?"}
  D -- yes --> DN["Deny"]
  D -- no --> A{"Any matching ALLOW ACL?"}
  A -- yes --> AL
  A -- no --> R{"Does the resource have any ACL at all?"}
  R -- yes --> DN
  R -- no --> E{"allow.everyone.if.no.acl.found=true?"}
  E -- yes --> AL
  E -- no --> DN
```

- **Deny wins.** "If any DENY ACLs match, the operation is denied, no matter how many ALLOW ACLs match" (code comment, `StandardAuthorizerData.java` line 221).
- **No ACL means no access.** "If a resource (R) does not have any ACLs defined ... Kafka will restrict access to that resource. In this situation, only super users are allowed to access it" (docs, "Behavior Without ACLs"). `allow.everyone.if.no.acl.found=true` opens such resources to everyone; it is off by default.
- **Some operations imply Describe.** An ALLOW for `Read`, `Write`, `Delete` or `Alter` also allows `Describe`, and `AlterConfigs` allows `DescribeConfigs`. The docs page does not say this; the code does (`StandardAuthorizerData.java` lines 433-443, 495-505) and the `AclOperation` javadoc lists the same rules. A DENY for `Read` does not deny `Describe`.
- **Patterns.** A resource pattern is `literal` (exact name, or `*` for every name) or `prefixed` (all names starting with the string). Strimzi calls the second `prefix`. To see every ACL that affects a topic, the docs suggest `kafka-acls.sh --list --topic <name> --resource-pattern-type match`.
- **Hosts.** `--allow-host` and `--deny-host` "only support IP addresses (hostnames are not supported)". In Kubernetes, pod IPs change, so host-based ACLs are of little use. **Rule of thumb:** leave `host` at its default `*` and use `NetworkPolicy` for network restrictions.

What happens when authorization is off: Strimzi's docs say "If the `authorization` property is missing, no authorization is enabled and clients have no restrictions" (`con-securing-kafka-authorization.adoc`). An authenticated listener without an authorizer still lets every authenticated user do everything, including deleting topics and changing ACLs.

### Super users on Strimzi

With `authorization` set, Strimzi always adds its internal components as super users. With the default mTLS internal security these are `User:CN=<cluster>-kafka,O=io.strimzi`, the Topic and User Operators, Kafka Exporter, Cruise Control and the Cluster Operator (`KafkaBrokerConfigurationBuilder.java` lines 575-583). Entries you add in `spec.kafka.authorization.superUsers` are prefixed with `User:` for you; for mTLS users write `CN=<name>`, for SCRAM users the plain name (`con-securing-kafka-authorization.adoc`). **Rule of thumb:** keep your own super users to one break-glass identity, and give operators and tools ordinary ACLs instead. Test it by listing what each tool actually does (`kafka-acls.sh --list --principal User:<name>`) and running the tool against a staging cluster.

### Which operations each client needs

The docs' "Operations and Resources on Protocols" table lists, for every request type, the operation and resource checked (`authorization-and-acls.md`). The common client roles reduce to this:

| Client role | Resource and operations | Why (requests from the docs table) |
|---|---|---|
| Producer | Topic: `Write` (`Describe` is implied) | PRODUCE needs `Write` on the topic; METADATA needs `Describe`. |
| Idempotent producer (the default) | Same as producer | On 4.3.2 topic `Write` is enough; `IdempotentWrite` on the cluster is not needed. [[02 - Producers]] logs this docs-versus-code difference. |
| Transactional producer | Topic `Write`; TransactionalId `Write` (`Describe` implied); Group `Read` if it commits consumer offsets in the transaction | INIT_PRODUCER_ID, ADD_PARTITIONS_TO_TXN, END_TXN, TXN_OFFSET_COMMIT. Worked example in [[02 - Producers]]. |
| Consumer in a group | Topic `Read` (`Describe` implied); Group `Read` | FETCH needs `Read` on the topic; JOIN_GROUP, SYNC_GROUP, HEARTBEAT, CONSUMER_GROUP_HEARTBEAT, OFFSET_COMMIT need `Read` on the group; OFFSET_FETCH needs `Describe` on the group. |
| Share group consumer | Topic `Read`; Group `Read` | SHARE_GROUP_HEARTBEAT, SHARE_FETCH, SHARE_ACKNOWLEDGE. |
| Kafka Streams app | Consumer and producer rights, plus topic `Create` for internal topics if they do not exist | STREAMS_GROUP_HEARTBEAT rows; [[18 - Stream Processing]]. |
| Lag or admin tool that lists groups | Cluster `Describe`, or `Describe` on each group | LIST_GROUPS: without cluster `Describe` it "proceeds to check the groups individually". |
| Topic creator | Cluster `Create`, or topic `Create` | CREATE_TOPICS. |
| Kafka Connect workers | See [[11 - Running Connect]] | Connect needs rights on its internal topics, its group and the connectors' topics. |

The `kafka-acls.sh` shortcuts match this: `--producer` grants topic `Write`, `Describe`, `Create` (and `IdempotentWrite` on the cluster only with `--idempotent`); `--consumer` grants topic `Read`, `Describe` and group `Read` (`tools/src/main/java/org/apache/kafka/tools/AclCommand.java` lines 248-290). Note that `--producer` includes topic `Create`, which a producer that never auto-creates topics does not need.

Errors map to resources: "TOPIC_AUTHORIZATION_FAILED (error code: 29)", "GROUP_AUTHORIZATION_FAILED (error code: 30)", "CLUSTER_AUTHORIZATION_FAILED (error code: 31)", "TRANSACTIONAL_ID_AUTHORIZATION_FAILED (error code: 53)" (docs, "Resources in Kafka"). The error tells you which resource type is missing a rule.

### Reading the authorizer log

The broker logs every denied request that the client asked for explicitly at INFO level, on the logger `kafka.authorizer.logger` (`StandardAuthorizerData.java`, `logAuditMessage`, around line 284). Allowed requests are logged only at DEBUG. Kafka's `config/log4j2.yaml` and Strimzi's default broker logging both set this logger to INFO (`cluster-operator/src/main/resources/default-logging/KafkaCluster.properties` line 55), so denials appear in the broker pod log. Worked example 3 reads one line.

## Quotas as a security control

Quotas protect a cluster from a misbehaving or hostile client that has valid credentials. [[07 - Operations and Upgrades]] covers the mechanics. The points that matter for security:

- Quotas are keyed by user principal, client ID or both, and "defined on a per-broker basis" (`docs/design/design.md`, "Quotas"). A client ID is chosen by the client itself, so only user-principal quotas hold against a client that wants to avoid them. Strimzi agrees by design: "Strimzi supports user-level quotas, but not client-level quotas" (`con-configuring-client-quotas.adoc`).
- `KafkaUser.spec.quotas` takes `producerByteRate`, `consumerByteRate`, `requestPercentage` and `controllerMutationRate`. The last limits "the rate at which requests to change partitions are accepted", which stops a tool from creating thousands of partitions at once.
- A throttled client is delayed, not refused. The broker publishes `throttle-time` per user and client ID on `kafka.server:type={Produce|Fetch|Request},user=...,client-id=...` (`docs/operations/monitoring.md`). Strimzi's example JMX Exporter rules do not export these MBeans (they have no `name=` key), so add a rule if you want them in Prometheus.

Worked example 2 does the per-broker arithmetic.

## Other security controls

| Control | What it protects | Notes |
|---|---|---|
| Kubernetes `NetworkPolicy` per listener | Who can open a TCP connection at all | Strimzi creates one; `networkPolicyPeers` narrows each listener; needs a network plugin that enforces policies ([[06 - Kafka on Kubernetes with Strimzi]]). |
| Encrypted EBS volumes | Data and the metadata log at rest, including SCRAM hashes and dynamic configs | Kafka has no built-in encryption at rest ([[01 - How Kafka Works]]). |
| Remote JMX off | The JMX port can read and change broker state | "Apache Kafka disables remote JMX by default", and "authentication is disabled for JMX by default" when you enable it (`monitoring.md`, "Security Considerations for Remote Monitoring using JMX"). Exporters read JMX inside the JVM, so remote JMX is not needed for Prometheus. |
| Kubernetes RBAC on Strimzi resources | Anyone who can edit a `KafkaUser` can grant themselves ACLs | Treat write access to `KafkaUser` and to user Secrets like Kafka admin rights. |
| Secrets in configuration | Passwords in connector and client configs | Use configuration providers ([[09 - Connect Data Handling]], [[11 - Running Connect]]). |
| Telemetry requests | GET_TELEMETRY_SUBSCRIPTIONS and PUSH_TELEMETRY | The ACL table says "No authorization check is performed for this request" for both (docs). They still need an authenticated connection on an authenticated listener. |

## How Strimzi exposes metrics to Prometheus

### Two ways to get JMX metrics out

Strimzi 1.3.1 supports two `metricsConfig.type` values on `Kafka`, `KafkaConnect`, `KafkaMirrorMaker2` and `KafkaBridge` (`040-Crd-kafka.yaml`): "Type `jmxPrometheusExporter` uses the Prometheus JMX Exporter to expose Kafka JMX metrics in Prometheus format through an HTTP endpoint. Type `strimziMetricsReporter` uses the Strimzi Metrics Reporter to directly expose Kafka metrics in Prometheus format through an HTTP endpoint." Both listen on port 9404 (`proc-jmx-exporter-metrics-kafka-deploy-options.adoc`, `proc-strimzi-metrics-reporter-kafka-deploy-options.adoc`).

| | `jmxPrometheusExporter` | `strimziMetricsReporter` |
|---|---|---|
| Configuration | A ConfigMap of JMX Exporter rules that you supply; the example is `packaging/examples/metrics/kafka-metrics.yaml` | `values.allowList` of regular expressions; if omitted, "Strimzi applies a curated default set of patterns", different for broker and controller nodes |
| Metric names | Whatever the rules produce. With the example rules, rates become `<name>_total` without "PerSec", for example `kafka_server_replicamanager_isrshrinks_total` | Derived from the MBean name, for example `kafka_server_replicamanager_isrshrinkspersec_total` |
| Request latency metrics (`RequestMetrics`) | Excluded by the example rules ("its metrics aren't used by our dashboards/alerts and are numerous") | Included in the default allow list (`kafka_network_requestmetrics.*`) |
| Offline log directory gauge | Exported (`kafka_log_logmanager_offlinelogdirectorycount`) | Not in the default allow list; add `kafka_log_logmanager.*` |
| Cruise Control | Supported | Not listed |

Sources: the example files under `packaging/examples/metrics/` and `packaging/examples/metrics/strimzi-metrics-reporter/`, their Grafana dashboards, and the default allow lists in `KafkaBrokerConfigurationBuilder.java` lines 69-91 and `KafkaConnectCluster.java` lines 86-100.

Gauges such as `kafka_server_replicamanager_underreplicatedpartitions` and `kafka_controller_kafkacontroller_activecontrollercount` have the same name in both modes (both example dashboards use them). Counters and every Connect metric differ: the JMX Exporter example gives `kafka_connect_worker_connector_failed_task_count`, the reporter gives `kafka_connect_connect_worker_metrics_connector_failed_task_count`. **Rule of thumb:** pick one mode per environment, and check every alert expression against a live `/metrics` scrape from a staging pod before relying on it. An expression with a wrong metric name is not an error in Prometheus; it just never fires.

> [!warning] Two details of the example JMX Exporter rules
> The example rule for `...Percent` meters exports the `MeanRate` attribute. `RequestHandlerAvgIdlePercent` is a meter (`core/src/main/scala/kafka/server/KafkaRequestHandler.scala` line 247), and a meter's `MeanRate` is the average since the broker started, so the exported value reacts very slowly to a current overload. `NetworkProcessorAvgIdlePercent` is a gauge and is not affected. The rules also drop all `RequestMetrics`, so produce and fetch latency phases from [[01 - How Kafka Works]] are missing unless you add rules for them.

### Scraping

The Strimzi example uses the Prometheus Operator. Its `PodMonitor` named `kafka-resources-metrics` selects pods with label `strimzi.io/kind` in `Kafka`, `KafkaConnect`, `KafkaMirrorMaker2`, scrapes the port named `tcp-prometheus` at `/metrics`, and copies every `strimzi.io/*` pod label into a Prometheus label such as `strimzi_io_cluster` and `strimzi_io_name` (`packaging/examples/metrics/prometheus-install/pod-monitors/kafka-resources-metrics.yaml`). All Kafka node pods of one cluster share `strimzi_io_name=<cluster>-kafka` (`KafkaPool.java` line 106), which is what the example alerts group by. Other `PodMonitor` files cover the Cluster Operator and Entity Operator, which publish `strimzi_reconciliations_*` and `strimzi_certificate_expiration_timestamp_ms`.

### Where each metric family lives

Controller metrics exist only on nodes with the controller role. `QuorumControllerMetrics` is created in `ControllerServer`, and `ControllerMetadataMetrics` only "if processRoles contains ControllerRole" (`core/src/main/scala/kafka/server/ControllerServer.scala` line 233; `SharedServer.scala` lines 278-284). On a Strimzi cluster with separate pools, `kafka_controller_*` series come from controller pods and `kafka_server_replicamanager_*` series from broker pods. An alert that filters on broker pods for controller metrics returns nothing.

## The metrics that matter

### Broker and controller

All names below are in `docs/operations/monitoring.md` and registered in the 4.3.2 code (checked with the paths given). The Prometheus name is the one produced by Strimzi's example JMX Exporter rules and used by its example dashboards or alerts.

| What it tells you | MBean (registered in) | Prometheus name (JMX Exporter example) | Healthy |
|---|---|---|---|
| Partitions missing a replica from the ISR | `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` (`ReplicaManager.scala`) | `kafka_server_replicamanager_underreplicatedpartitions` | 0 |
| Partitions where `acks=all` writes fail | `kafka.server:type=ReplicaManager,name=UnderMinIsrPartitionCount` | `kafka_server_replicamanager_underminisrpartitioncount` | 0 |
| Partitions one failure away from under min ISR | `kafka.server:type=ReplicaManager,name=AtMinIsrPartitionCount` | (generic gauge rule) `kafka_server_replicamanager_atminisrpartitioncount` | 0 |
| ISR churn | `kafka.server:type=ReplicaManager,name=IsrShrinksPerSec`, `IsrExpandsPerSec` | `kafka_server_replicamanager_isrshrinks_total`, `..._isrexpands_total` | flat outside restarts |
| Offline partitions | `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` (`ControllerMetadataMetrics.java`) | `kafka_controller_kafkacontroller_offlinepartitionscount` | 0 |
| Controller leadership | `kafka.controller:type=KafkaController,name=ActiveControllerCount` (`QuorumControllerMetrics.java`) | `kafka_controller_kafkacontroller_activecontrollercount` | sums to exactly 1 per cluster |
| Fenced brokers | `kafka.controller:type=KafkaController,name=FencedBrokerCount` | `kafka_controller_kafkacontroller_fencedbrokercount` | 0 |
| Unclean leader elections | `kafka.controller:type=ControllerStats,name=UncleanLeaderElectionsPerSec` | `kafka_controller_controllerstats_uncleanleaderelections_total` | never increases |
| Failed log directories | `kafka.log:type=LogManager,name=OfflineLogDirectoryCount` (`LogManager.scala`) | `kafka_log_logmanager_offlinelogdirectorycount` | 0 |
| Network thread saturation | `kafka.network:type=SocketServer,name=NetworkProcessorAvgIdlePercent` (`SocketServer.scala` line 116) | `kafka_network_socketserver_networkprocessoravgidle_percent` | "ideally > 0.3" |
| Request handler saturation | `kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent` | `kafka_server_kafkarequesthandlerpool_requesthandleravgidle_percent` (lifetime mean; see warning above) | "ideally > 0.3" |
| Failed produce requests | `kafka.server:type=BrokerTopicMetrics,name=FailedProduceRequestsPerSec` (`BrokerTopicMetrics.java`) | `kafka_server_brokertopicmetrics_failedproducerequests_total` | near 0 |
| Throughput | `BytesInPerSec`, `BytesOutPerSec`, `MessagesInPerSec` | `kafka_server_brokertopicmetrics_bytesin_total` and so on | your baseline |
| Quorum health | `kafka.server:type=raft-metrics` attributes `current-state`, `current-leader`, `commit-latency-avg`, `high-watermark` | `kafka_server_raftmetrics_*` (KRaft dashboard) | one leader; stable epoch |

Disk space is not a Kafka metric. Strimzi's example alert `KafkaRunningOutOfSpace` uses the kubelet's `kubelet_volume_stats_available_bytes` and `kubelet_volume_stats_capacity_bytes` for the data PVCs and fires below 15% free (`prometheus-kafka-rules.yaml`).

> [!warning] Documented metrics that give no data on 4.3.2
> The general broker table in `docs/operations/monitoring.md` still lists `kafka.controller:type=ControllerStats,name=LeaderElectionRateAndTimeMs`, `kafka.controller:type=ControllerEventManager,name=EventQueueSize`, `kafka.controller:type=ControllerChannelManager,name=RequestRateAndQueueTimeMs`, and `KafkaController` `TopicsToDeleteCount`, `ReplicasToDeleteCount`, `TopicsIneligibleToDeleteCount` and `ReplicasIneligibleToDeleteCount`. No main code in 4.3.2 registers any of them. Dashboards and alerts built on them stay empty. Use the "KRaft Controller Monitoring Metrics" table instead (for example `EventQueueTimeMs`, `EventQueueProcessingTimeMs`, `TimedOutBrokerHeartbeatCount`). See [Where documentation and code differ](#where-documentation-and-code-differ).

### Security metrics

| What | Where | Notes |
|---|---|---|
| Failed authentications on a broker | `kafka.server:type=socket-server-metrics,listener=...,networkProcessor=...` attributes `failed-authentication-total`, `failed-authentication-rate` | The docs table lists these attributes only for clients; the broker registers the same `Selector` metrics (`clients/src/main/java/org/apache/kafka/common/network/Selector.java` lines 1188-1190, group `socket-server-metrics` from `SocketServer.scala` line 875). The example JMX Exporter rules keep only `connection-count` from this group; the reporter's default allow list includes `kafka_server_socket_server.*`. |
| Connections killed for not re-authenticating | `kafka.network:type=SocketServer,name=ExpiredConnectionsKilledCount` | "ideally 0 when re-authentication is enabled" (docs). |
| Client-side failures | `failed-authentication-total` on `kafka.[producer|consumer|connect]:type=[...]-metrics` | In the docs' common client metrics table. |
| Certificate expiry (Strimzi) | `strimzi_certificate_expiration_timestamp_ms` | From the Cluster Operator. |
| Authorization denials | Broker log `kafka.authorizer.logger` | No metric counts denials; use logs. |

### Client metrics

Client metrics live in each application, not on the brokers. [[02 - Producers]] and [[03 - Consumers and Groups]] list the ones to watch. The docs' advice for clients: "monitoring the message/byte rate (global and per topic), request rate/size/time, and on the consumer side, max lag in messages among all partitions and min fetch request rate. For a consumer to keep up, max lag needs to be less than a threshold and min fetch rate needs to be larger than 0" (`monitoring.md`, "Others").

### Connect metrics: the few that matter most

Connect workers publish all producer and consumer metrics plus their own (`monitoring.md`, "Connect Monitoring", generated from `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/ConnectMetricsRegistry.java`). [[15 - Connect Troubleshooting]] covers the full set and how to use them in an incident. For alerting, four are enough to start:

| What | Connect metric | Prometheus name (Strimzi JMX Exporter example) |
|---|---|---|
| A connector failed | `connector-metrics` attribute `status` | `kafka_connect_connector_status{status="failed"}` |
| Tasks failed | `connect-worker-metrics,connector=...` attribute `connector-failed-task-count` | `kafka_connect_worker_connector_failed_task_count` |
| Records failing in a task | `task-error-metrics` attribute `total-record-failures` | `kafka_connect_task_error_total_record_failures` |
| Sink falling behind | Consumer group lag of the sink's group | `kafka_consumergroup_lag{consumergroup="connect-<connector name>"}` from Kafka Exporter |

The sink group name comes from the code: `SinkUtils.consumerGroupId` returns `"connect-" + connector` (`connect/runtime/src/main/java/org/apache/kafka/connect/util/SinkUtils.java` line 39), unless the connector overrides `consumer.override.group.id` ([[11 - Running Connect]]). Strimzi's example Connect alerts use the first two (`prometheus-kafka-connect-rules.yaml`).

## Lag monitoring

Lag is the distance between the end of a partition and a consumer group's committed offset, defined in [[03 - Consumers and Groups]]. On Strimzi, Kafka Exporter publishes it as `kafka_consumergroup_lag` with labels `consumergroup`, `topic` and `partition`. You enable it with `spec.kafkaExporter` in the `Kafka` resource; filters `groupRegex`, `topicRegex`, `groupExcludeRegex` and `topicExcludeRegex` limit what it collects (`proc-kafka-exporter-deploy.adoc`). Strimzi 1.3.0 ships Kafka Exporter 1.10.0 (CHANGELOG).

Three limits from the docs:

- "Kafka Exporter relies on data from the `__consumer_offsets` topic to report consumer lag metrics. This topic only contains information if consumer groups are actively committing offsets." A consumer that uses `assign()` without commits, or a share group, is invisible.
- "Kafka Exporter provides only metrics related to consumer groups and lag. To collect general Kafka metrics, configure metrics on the Kafka brokers."
- Lag in records says nothing about time. The Strimzi page: "Suppose a topic streams 100 messages a second. A lag of 1000 messages ... means a 10-second delay." **Rule of thumb** (as in [[03 - Consumers and Groups]]): alert on lag that keeps growing over a window, not on a fixed count.

Amazon MSK publishes lag to CloudWatch instead: `MaxOffsetLag`, `SumOffsetLag`, `EstimatedMaxTimeLag` and `RollingEstimatedTimeLagMax` at the free `DEFAULT` level, and per-partition `OffsetLag`, `EstimatedTimeLag` at `PER_TOPIC_PER_PARTITION`; "Consumer lag metrics require ASCII-only consumer group names" ([MSK CloudWatch metrics](https://docs.aws.amazon.com/msk/latest/developerguide/metrics-details.html), read 2026-12-10).

## REST Proxy and the HTTP Bridge

Some clients cannot speak the Kafka protocol: browsers, small scripts, systems that only make HTTP calls. Two products put an HTTP interface in front of Kafka.

| | Confluent REST Proxy | Strimzi HTTP Bridge |
|---|---|---|
| What it is | "The Confluent REST Proxy provides a RESTful interface to an Apache Kafka® cluster" ([REST Proxy docs](https://docs.confluent.io/platform/current/kafka-rest/index.html), read 2026-12-10) | "a RESTful interface that allows HTTP-based clients to interact with a Kafka cluster" (`con-overview-components-http-bridge.adoc`) |
| Operations | Produce, consume, cluster state and, with API v3, admin operations such as creating topics (same page) | Send and retrieve messages, list partitions, create consumers, subscribe, assign, commit offsets, seek (same Strimzi page). No topic administration is listed. |
| Licence | Confluent Community License; an enterprise licence is needed for its security plugins ([Confluent licence page](https://docs.confluent.io/platform/current/installation/license.html), read 2026-12-10) | Part of Strimzi (Apache License 2.0) |
| On Strimzi | Not managed by Strimzi | `KafkaBridge` resource |

Both are stateful for consumers: REST Proxy says "Consumers are stateful and tied to specific REST Proxy instances". Plan load balancing with sticky routing.

The security point to understand: the bridge connects to Kafka as one Kafka principal and acts "on behalf of HTTP clients" (`proc-config-http-bridge-user-authorization.adoc`). Strimzi's page on securing the bridge says it "does not configure TLS or authentication for HTTP clients connecting to the HTTP Bridge" (`con-config-http-bridge-securing-connections.adoc`). So every HTTP caller gets that principal's ACLs. **Rule of thumb:** give the bridge's `KafkaUser` only the topics and groups its HTTP callers need, run one bridge per trust boundary, and put HTTP authentication (for example an API gateway or a service mesh policy) in front of it. Test it by calling the bridge without credentials from a pod that should not have access.

## The wider family

Every claim in this section comes from the product's own official pages, read 2026-12-10, linked in each table. Performance figures that vendors publish about their own products are quoted as their claims, not as facts. Nothing here ranks the products.

### How to tell what you are running

| You suspect | How to check | Source |
|---|---|---|
| Any Kafka-protocol cluster | Look at the bootstrap host names and ports your clients use. Then ask the platform team which product hosts them. | — |
| Apache Kafka on Strimzi | `status.kafkaVersion`, `status.kafkaMetadataVersion` and `status.operatorLastSuccessfulVersion` on the `Kafka` resource; pods named `<cluster>-<pool>-<id>`; the broker log line `Kafka version: 4.3.2` written at startup | `040-Crd-kafka.yaml` status fields; `AppInfoParser.java` line 138 |
| Apache Kafka (any packaging) | Many Kafka command-line tools, such as `kafka-topics.sh` and `kafka-acls.sh`, accept `--version` and print the version and commit of the tool itself (not of the brokers); the JMX MBean `kafka.server:type=app-info` on a broker has a `version` attribute | `tools/src/main/java/org/apache/kafka/tools/PrintVersionAndExitAction.java`, used by `TopicCommand.java`, `AclCommand.java` and others; `AppInfoParser.java` lines 101-102 |
| Amazon MSK Provisioned | Bootstrap host names under `kafka.<region>.amazonaws.com`, as in AWS's own examples; ports 9092, 9094, 9096 or 9098; `DescribeCluster` returns `currentBrokerSoftwareInfo.kafkaVersion` | [Port information](https://docs.aws.amazon.com/msk/latest/developerguide/port-info.html), [DescribeCluster API](https://docs.aws.amazon.com/msk/1.0/apireference/clusters-clusterarn.html) |
| Amazon MSK Serverless | IAM authentication is mandatory; ACL APIs are not supported | [MSK Serverless](https://docs.aws.amazon.com/msk/latest/developerguide/serverless.html) |
| Confluent Platform | The installed package (Confluent Server or `confluent-kafka`) and its release; each release maps to one Kafka minor version | [Versions and interoperability](https://docs.confluent.io/platform/current/installation/versions-interoperability.html) |
| Confluent Cloud | Clusters are created and listed in Confluent Cloud; clients authenticate with API keys, OAuth or mTLS | [Confluent Cloud authentication](https://docs.confluent.io/cloud/current/security/authenticate/overview.html) |
| Redpanda | The platform's own deployment and Redpanda's tooling | [Redpanda Kafka client compatibility](https://docs.redpanda.com/current/develop/kafka-clients/) |

> [!question] Verify against current documentation
> Confluent builds report version strings with a suffix, and community forum posts explain the suffixes, but no official Confluent page found on 2026-12-10 defines them. The exact `rpk` command for reading a Redpanda cluster's version was not checked for this file. Check both products' current docs before scripting a version check.

### Amazon MSK

From the AWS MSK Developer Guide, read 2026-12-10:

| Topic | What AWS says | Page |
|---|---|---|
| What it is | "a fully managed service that enables you to build and run applications that use Apache Kafka". "It runs open-source versions of Apache Kafka." | [What is Amazon MSK?](https://docs.aws.amazon.com/msk/latest/developerguide/what-is-msk.html) |
| Cluster types | MSK Provisioned with Standard or Express brokers; MSK Serverless, where "you only provision your Kafka server resources at a cluster level" | same |
| Kafka versions | Newest listed: 4.2.x (MSK release 2026-07-15); 3.9.x marked "(Recommended)"; 4.0.x and 4.1.x supported. "Version 3.9 is the last version to support both ZooKeeper and KRaft". No 4.3 listed. | [Supported Apache Kafka versions](https://docs.aws.amazon.com/msk/latest/developerguide/supported-kafka-versions.html) |
| Controllers | "KRaft controllers are included at no additional cost to you, and require no additional setup or management from you." | What is Amazon MSK? |
| Express brokers | "pay-as-you-go storage that scales automatically and requires no sizing"; "Express brokers are supported on the following Apache Kafka versions: 3.6, 3.8, 3.9, and 4.2"; "only available in a 3AZs configuration"; "KIP-932: Queues for Kafka is not yet supported on Express brokers". AWS also states throughput and scaling multiples compared with Standard brokers; those are AWS's own figures. | [Express brokers](https://docs.aws.amazon.com/msk/latest/developerguide/msk-broker-types-express.html) |
| Authentication | IAM, mTLS, SASL/SCRAM (credentials in AWS Secrets Manager) or unauthenticated; Kafka ACLs apply to TLS and SCRAM identities | [Authentication and authorization for Apache Kafka APIs](https://docs.aws.amazon.com/msk/latest/developerguide/kafka_apis_iam.html) |
| Encryption in transit | `clientBroker` is `TLS`, `TLS_PLAINTEXT` or `PLAINTEXT`; "The default value is `TLS`". "Amazon MSK automatically renews certificates on clusters every 13 months." | [DescribeCluster API](https://docs.aws.amazon.com/msk/1.0/apireference/clusters-clusterarn.html) |
| Monitoring | CloudWatch levels `DEFAULT`, `PER_BROKER`, `PER_TOPIC_PER_BROKER`, `PER_TOPIC_PER_PARTITION`; "`DEFAULT`-level metrics are free". Open monitoring with Prometheus "is available for free but charges apply for the transfer of data across Availability Zones". | [CloudWatch metrics](https://docs.aws.amazon.com/msk/latest/developerguide/metrics-details.html), [Open monitoring](https://docs.aws.amazon.com/msk/latest/developerguide/open-monitoring.html) |
| IAM connection limit | `IAMTooManyConnections`: "The number of connections attempted beyond 100. 0 means the number of connections is within the limit." | CloudWatch metrics page |

What changes for this series' advice on MSK: you do not run Strimzi, so the Strimzi sections of [[06 - Kafka on Kubernetes with Strimzi]] and [[07 - Operations and Upgrades]] do not apply; broker metrics come from CloudWatch or open monitoring, with CloudWatch names such as `UnderReplicatedPartitions` and `OfflinePartitionsCount` rather than the Prometheus names above; with IAM, ACL design in this file is replaced by IAM policies.

### Amazon MSK Connect

From the AWS pages, read 2026-12-10:

| Topic | What AWS says | Page |
|---|---|---|
| What it is | "MSK Connect uses Kafka Connect versions 2.7.1, 3.7.x or 3.9.x". It "supports connectors for any Apache Kafka cluster with connectivity to an Amazon VPC, whether it is an MSK cluster or an independently hosted Apache Kafka cluster." | [Understand MSK Connect](https://docs.aws.amazon.com/msk/latest/developerguide/msk-connect.html) |
| Capacity | "Each MCU represents 1 vCPU of compute and 4 GiB of memory." Provisioned mode fixes workers and MCUs per worker. In autoscaled mode "Amazon MSK Connect overrides your connector's `tasks.max` property with a value that is proportional to the number of workers running in the connector and the number of MCUs per worker." | [Connector capacity](https://docs.aws.amazon.com/msk/latest/developerguide/msk-connect-capacity.html) |
| Defaults | Default worker converters are `StringConverter` for keys and values. | [MSK Connect workers](https://docs.aws.amazon.com/msk/latest/developerguide/msk-connect-workers.html) |
| Networking | "Each worker uses one IP address from one of the customer-provided subnets." | same |
| Authentication to Kafka | `authenticationType` valid values `NONE` and `IAM` | [API reference](https://docs.aws.amazon.com/MSKC/latest/mskc/API_KafkaClusterClientAuthenticationDescription.html) |
| Metrics | CloudWatch, under the `ConnectorName` dimension, "by default and at no additional cost": for example `ErroredTaskCount`, `RunningTaskCount`, `CpuUtilization`, `SinkRecordReadRate`, `RebalanceCompletedTotal` | [Monitoring MSK Connect](https://docs.aws.amazon.com/msk/latest/developerguide/mkc-monitoring-overview.html) |

Two consequences for the Connect files in this series. First, the newest Kafka Connect version AWS lists is 3.9.x, so behaviour added to Connect in 4.x and described in [[08 - Connect Architecture]] to [[10 - Connect Delivery Guarantees]] may not be available there. Second, in autoscaled mode `tasks.max` is not yours to set, which matters for connectors whose throughput and file layout depend on the task count ([[13 - The S3 Sink in Depth]]).

### Confluent Platform

From Confluent's pages, read 2026-12-10:

| Topic | What Confluent says | Page |
|---|---|---|
| Versions | Confluent Platform 8.4.x ships Apache Kafka 4.4.x; 8.3.x ships 4.3.x; 8.0.x ships 4.0.x. ZooKeeper is "Not supported" and KRaft "Required" from 8.0. | [Supported versions and interoperability](https://docs.confluent.io/platform/current/installation/versions-interoperability.html) |
| Support windows | For 8.3.x (released Jun 17, 2026): community end of support Jun 17, 2027; enterprise standard Jun 17, 2028 | same |
| Licences | Apache Kafka, Connect, Streams and the Kafka clients under Apache 2.0; REST Proxy, Schema Registry, ksqlDB and community connectors under the Confluent Community License; Confluent Server features (such as RBAC, audit logs, Cluster Linking, Tiered Storage, Self-Balancing Clusters), Control Center and Confluent for Kubernetes under the enterprise licence | [Licences](https://docs.confluent.io/platform/current/installation/license.html) |
| Broker packages | Confluent Server is the default broker in the enterprise download; the `confluent-kafka` package is Apache Kafka under Apache 2.0 | same |
| Trials | Commercial features run on a 30-day trial without a licence key | same |

The Kafka version inside a Confluent Platform release follows the table above, so the 4.3.2 behaviour in this series maps to Confluent Platform 8.3.x when it runs the Apache Kafka broker. Confluent Server adds features and its own configuration on top; check Confluent's docs for anything this series marks as Strimzi- or Apache-specific.

### Confluent Cloud

From Confluent's pages, read 2026-12-10:

| Topic | What Confluent says | Page |
|---|---|---|
| Cluster types | Basic ("Development, testing, and basic use cases"), Standard ("Production workloads that use public networking"), Enterprise ("Production workloads that require private networking"), Dedicated ("High-throughput or private-networking workloads that need dedicated capacity and manual scaling"), Freight ("Cost-optimized, high-throughput workloads that tolerate relaxed latency"). Each type has published limits on throughput, partitions and connections. | [Cluster types](https://docs.confluent.io/cloud/current/clusters/cluster-types.html) |
| Authentication | API keys for service accounts, OAuth/OIDC, and mTLS | [Authentication overview](https://docs.confluent.io/cloud/current/security/authenticate/overview.html) |
| Authorization | "fine-grained access control through RBAC roles and ACLs" | same |

The cluster types page does not describe how the broker's Kafka version is chosen or shown. It states a minimum client version of 0.11.0.

### Redpanda

From Redpanda's pages for Redpanda 26.3, read 2026-12-10:

| Topic | What Redpanda says | Page |
|---|---|---|
| Compatibility | "Redpanda is compatible with the Kafka protocol, with the following exceptions". Validated clients include the Apache Kafka Java client, librdkafka, franz-go, confluent-kafka-go and others. | [Kafka client compatibility](https://docs.redpanda.com/current/develop/kafka-clients/) |
| Accepted but ignored topic settings | "Redpanda accepts some Kafka topic configurations so that Kafka tools and clients work unchanged, but they have no effect." The list includes `min.insync.replicas`, `unclean.leader.election.enable` and `flush.messages`. | same |
| Other exceptions | Only one SCRAM mechanism per user; the HTTP Proxy "cannot create or manage topics or ACLs"; the `request_percentage` quota is not supported; "Redpanda does not implement the server-side portion of KIP-890". | same |
| Licence | Community Edition "is free to use, including in production, on up to 50 cores across your organization"; Enterprise Edition "requires a license key". Enterprise features include Tiered Storage, Continuous Data Balancing, Audit Logging, RBAC, OAUTHBEARER/OIDC and Kerberos authentication. New clusters get a 30-day trial of enterprise features. | [Licensing overview](https://docs.redpanda.com/current/get-started/licensing/overview/) |

What this means for advice in this series: durability settings that [[01 - How Kafka Works]] and [[04 - Storage and Retention]] build on, such as `min.insync.replicas`, do not change behaviour on Redpanda; read Redpanda's docs for its own durability model. Kafka Connect, Strimzi and Kafka's JMX metric names are not part of Redpanda.

### Side by side

| | Apache Kafka on Strimzi (this series) | Amazon MSK | Confluent Platform | Confluent Cloud | Redpanda |
|---|---|---|---|---|---|
| Who runs brokers | You | AWS | You | Confluent | You (self-managed) |
| Broker software | Apache Kafka 4.3.2 | Apache Kafka, with "minor modifications" for IAM | Confluent Server or Apache Kafka (`confluent-kafka`) | Confluent's service | Redpanda's own implementation of the Kafka protocol |
| Newest Kafka line stated | 4.3.2 (Strimzi default) | 4.2.x | 4.4.x (CP 8.4) | not stated on the cluster types page | not applicable |
| Authentication | mTLS, SCRAM-SHA-512, custom (OAuth) | IAM, mTLS, SCRAM, unauthenticated | per Confluent docs | API keys, OAuth/OIDC, mTLS | SCRAM; OIDC and Kerberos are enterprise features |
| Authorization | Kafka ACLs (`StandardAuthorizer`) | IAM policies or Kafka ACLs | ACLs; RBAC is enterprise | RBAC and ACLs | per Redpanda docs; RBAC is enterprise |
| Managed Connect | Strimzi `KafkaConnect` (you run it) | MSK Connect (Connect 2.7.1, 3.7.x, 3.9.x) | you run Connect | per Confluent docs | not covered here |
| Metrics | JMX via JMX Exporter or Strimzi Metrics Reporter | CloudWatch; Prometheus open monitoring | JMX | per Confluent docs | not covered here |

## Worked examples

### 1. ACLs for a producer and a consumer group

> [!info] Illustrative. Built from the ACL operations table in `docs/security/authorization-and-acls.md`, the `AclCommand.java` producer and consumer shortcuts, and `con-securing-client-acls.adoc`; checked against `044-Crd-kafkauser.yaml` (Strimzi 1.3.1). Names are placeholders. It extends the `orders-writer` example in [[06 - Kafka on Kubernetes with Strimzi]].

Requirements: `orders-writer` produces to `orders` with idempotence on (the default). `billing` consumes `orders` in group `billing-app`, and also commits offsets. Both use SCRAM on the `scram` listener of cluster `events`.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: orders-writer
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  authentication:
    type: scram-sha-512
  authorization:
    type: simple
    acls:
      - resource:
          type: topic
          name: orders
          patternType: literal
        operations:
          - Write
          - Describe
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: billing
  namespace: kafka
  labels:
    strimzi.io/cluster: events
spec:
  authentication:
    type: scram-sha-512
  authorization:
    type: simple
    acls:
      - resource:
          type: topic
          name: orders
          patternType: literal
        operations:
          - Read
          - Describe
      - resource:
          type: group
          name: billing-app
          patternType: literal
        operations:
          - Read
  quotas:
    consumerByteRate: 10485760
```

Check each request the clients make against the ACL table:

| Client | Request | Needs | Granted by |
|---|---|---|---|
| orders-writer | METADATA for `orders` | Topic `Describe` | `Describe` (also implied by `Write`) |
| orders-writer | INIT_PRODUCER_ID (idempotent) | Cluster `IdempotentWrite` per docs; topic `Write` suffices on 4.3.2 | `Write` on `orders` ([[02 - Producers]]) |
| orders-writer | PRODUCE | Topic `Write` | `Write` |
| billing | FIND_COORDINATOR | Group `Describe` | implied by group `Read` |
| billing | JOIN_GROUP, SYNC_GROUP, HEARTBEAT (classic) or CONSUMER_GROUP_HEARTBEAT (new protocol) | Group `Read` | group `Read` |
| billing | OFFSET_FETCH | Group and topic `Describe` | implied |
| billing | FETCH | Topic `Read` | `Read` |
| billing | OFFSET_COMMIT | Group `Read`, then topic `Read` | both |

`Describe` on the topic is listed explicitly even though `Read` and `Write` imply it. That follows the Strimzi example and keeps the rules readable for someone who does not know the implication rule. Neither user can create topics, change configurations or see other groups. The principals are `User:orders-writer` and `User:billing`.

### 2. What a byte-rate quota allows in total

> [!info] Illustrative. Arithmetic from "This quota is defined on a per-broker basis" (`docs/design/design.md`, "Quotas") applied to the 6-broker cluster used in [[06 - Kafka on Kubernetes with Strimzi]].

`billing` has `consumerByteRate: 10485760`, which is 10 × 1024 × 1024 bytes = 10 MiB/s, on each broker.

- `orders` has 12 partitions with leaders spread over 6 brokers: 12 / 6 = 2 leaders per broker.
- If `billing` reads all 12 partitions, it fetches from all 6 brokers. Its ceiling is 6 × 10 MiB/s = 60 MiB/s in total.
- If leadership becomes uneven, for example 4 of the 12 leaders on one broker after a restart, the share of `billing` traffic that goes to that broker is 4 / 12 = 1/3. At a total of 45 MiB/s that broker would see 45 / 3 = 15 MiB/s from `billing` and throttle it to 10 MiB/s, even though the total is below 60.
- So a per-broker quota is a cap per broker, not a promise of a total. **Rule of thumb:** size a byte-rate quota as (expected total ÷ brokers holding the topic's leaders) × a headroom factor such as 2, and watch `throttle-time` for that user after leadership changes.

### 3. Reading a "Denied" line

> [!info] Illustrative. The line is built from the format in `StandardAuthorizerData.buildAuditMessage` and `DefaultRule.toString` (Kafka 4.3.2), not copied from a live broker. Names and the IP address are placeholders.

A new consumer for group `billing-v2` fails with `GroupAuthorizationException`. The broker log shows:

```text
Principal = User:billing is Denied operation = READ from host = 10.0.12.7 on resource = Group:LITERAL:billing-v2 for request = JoinGroup with resourceRefCount = 1 based on rule DefaultDeny
```

How to read it:

- `Principal = User:billing`: authentication worked, as SCRAM user `billing`.
- `operation = READ ... Group:LITERAL:billing-v2 ... JoinGroup`: the consumer asked to join group `billing-v2`, which needs group `Read`.
- `based on rule DefaultDeny`: no ALLOW and no DENY rule matched. Either the group has no ACLs at all and `allow.everyone.if.no.acl.found` is false, or it has ACLs for other principals only. A matching DENY ACL would print `MatchingAcl(acl=...)` instead.
- Fix: add a group rule for `billing-v2`, or use `patternType: prefix` with name `billing-` if the team rotates group names. A prefixed rule is broader, so agree on the prefix first.

### 4. An alert for certificates that did not renew

> [!info] Illustrative. Built from Strimzi's `CertificateExpiration` example rule and the default `validityDays: 365`, `renewalDays: 30` in `con-certificate-renewal.adoc`.

Strimzi starts renewal when a CA certificate enters its last 30 days. The example alert fires when expiry is less than 30 days away:

- 30 days = 30 × 24 × 60 × 60 = 2,592,000 seconds.
- The example expression is `strimzi_certificate_expiration_timestamp_ms/1000 - time() < 30 * 24 * 60 * 60`.

That threshold equals the renewal window, so during a normal renewal the alert can fire for as long as the renewal takes, and a reconciliation delayed by a maintenance window keeps it firing. **Rule of thumb:** alert when expiry is below a value inside the window, for example 20 days (1,728,000 seconds). If the alert fires, renewal has not happened for 10 days after it should have started, which is worth a page. Test it by setting `renewalDays` and the threshold on a test cluster so that renewal is due, and watching the metric and the alert.

### 5. A starting set of alerts

> [!info] Illustrative. Metric names come from Strimzi 1.3.1's example JMX Exporter rules (`packaging/examples/metrics/kafka-metrics.yaml`, `kafka-connect-metrics.yaml`), example alerts and dashboards, and Kafka Exporter's metrics as used in Strimzi's dashboards. The MBeans behind them are in `docs/operations/monitoring.md` and registered in Kafka 4.3.2. Thresholds and `for` durations are rules of thumb. With `strimziMetricsReporter`, counter and Connect names differ (see above).

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: kafka-core-alerts
  namespace: kafka
  labels:
    role: alert-rules
spec:
  groups:
    - name: kafka-core
      rules:
        - alert: KafkaUnderMinIsrPartitions
          expr: max by (namespace, strimzi_io_cluster) (kafka_server_replicamanager_underminisrpartitioncount) > 0
          for: 1m
          labels:
            severity: critical
        - alert: KafkaOfflinePartitions
          expr: max by (namespace, strimzi_io_cluster) (kafka_controller_kafkacontroller_offlinepartitionscount) > 0
          for: 1m
          labels:
            severity: critical
        - alert: KafkaActiveControllerCountNotOne
          expr: sum by (namespace, strimzi_io_cluster) (kafka_controller_kafkacontroller_activecontrollercount) != 1
          for: 1m
          labels:
            severity: critical
        - alert: KafkaUnderReplicatedPartitions
          expr: sum by (namespace, strimzi_io_cluster) (kafka_server_replicamanager_underreplicatedpartitions) > 0
          for: 10m
          labels:
            severity: warning
        - alert: KafkaFencedBrokers
          expr: max by (namespace, strimzi_io_cluster) (kafka_controller_kafkacontroller_fencedbrokercount) > 0
          for: 5m
          labels:
            severity: warning
        - alert: KafkaOfflineLogDirectory
          expr: kafka_log_logmanager_offlinelogdirectorycount > 0
          for: 1m
          labels:
            severity: critical
        - alert: KafkaUncleanLeaderElection
          expr: increase(kafka_controller_controllerstats_uncleanleaderelections_total[15m]) > 0
          labels:
            severity: critical
        - alert: KafkaNetworkThreadsBusy
          expr: kafka_network_socketserver_networkprocessoravgidle_percent < 0.3
          for: 15m
          labels:
            severity: warning
        - alert: KafkaCertificateNotRenewed
          expr: strimzi_certificate_expiration_timestamp_ms / 1000 - time() < 20 * 24 * 60 * 60
          for: 1h
          labels:
            severity: warning
    - name: kafka-clients
      rules:
        - alert: ConsumerGroupLagGrowing
          expr: (sum by (namespace, consumergroup, topic) (kafka_consumergroup_lag) > 10000) and (sum by (namespace, consumergroup, topic) (kafka_consumergroup_lag) - sum by (namespace, consumergroup, topic) (kafka_consumergroup_lag offset 30m) > 0)
          for: 30m
          labels:
            severity: warning
        - alert: ConnectConnectorFailed
          expr: max by (namespace, connector) (kafka_connect_connector_status{status="failed"}) > 0
          for: 5m
          labels:
            severity: warning
        - alert: ConnectTasksFailed
          expr: sum by (namespace, connector) (kafka_connect_worker_connector_failed_task_count) > 0
          for: 5m
          labels:
            severity: warning
```

Why these choices:

- **Grouping.** Controller metrics come only from controller pods and are the same on every controller, so `max` per cluster avoids one alert per controller. `ActiveControllerCount` must be summed: exactly one controller reports 1.
- **Severity.** Under-min-ISR and offline partitions stop writes or reads at once ([[01 - How Kafka Works]]), so they are critical with a short `for`. Under-replicated partitions are normal during every rolling restart ([[07 - Operations and Upgrades]]), so they wait 10 minutes. Test the `for` value by rolling a staging cluster and checking that the warning does not fire.
- **Lag.** 10000 records and 30 minutes are placeholders. The rule fires only when lag is both above a floor and higher than 30 minutes ago, which ignores the sawtooth of periodic commits described in [[03 - Consumers and Groups]].
- **What is missing on purpose.** No alert uses the controller metrics that 4.3.2 does not register. No alert uses `RequestHandlerAvgIdlePercent`, because the example rule exports its lifetime mean. Disk space uses Strimzi's `KafkaRunningOutOfSpace` example as is. The two Connect failure alerts don't see everything: a task that fails while it is being created, or a connector whose plugin can't be loaded, isn't counted by the metrics they use. [[15 - Connect Troubleshooting]] shows the extra alerts for that case.

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Listener encryption | `PLAINTEXT` in plain Kafka; Strimzi `tls` is required per listener | `tls: true` on every listener, including internal ones | **Documented**: SCRAM and OAUTHBEARER "should be used only with TLS"; PLAIN "only with SSL" | A plaintext listener only for a short migration, behind a `NetworkPolicy` | Credentials and data readable on the network |
| Client authentication | none | `scram-sha-512` for most apps; `tls` (mTLS) where certificate rotation is automated; `custom` OAuth if an identity provider already issues tokens | **Rule of thumb**: matches what Strimzi manages for you; test by rotating credentials on staging | Use OAuth when you need central identity and revocation | mTLS clients outside Kubernetes break at CA renewal unless they reload trust |
| Authorization | none (Strimzi: "no restrictions") | `authorization.type: simple` | **Documented**: `con-securing-kafka-authorization.adoc` | `custom` only for an external policy system | Without it, any authenticated user can delete topics and change ACLs |
| `allow.everyone.if.no.acl.found` | `false` | Keep `false` | **Documented**: "Behavior Without ACLs" | Never in production | New topics and groups become open to everyone |
| Super users | Strimzi's internal components only | Add at most one break-glass identity | **Rule of thumb**: least privilege; test by running each tool with its own ACLs | — | Super users bypass all ACLs |
| `connections.max.reauth.ms` | `0` (never) | Token lifetime for OAuth listeners; for SCRAM, a value such as 3600000 if you rotate passwords | **Documented** default; value is a **Rule of thumb** | Lower when you need faster revocation | Too low adds re-authentication load; check `reauthentication-latency-max` |
| `ssl.enabled.protocols` | `TLSv1.2,TLSv1.3` | Keep the default | **Documented**: configuration reference | Drop TLSv1.2 only when all clients support 1.3 | Adding TLSv1 or TLSv1.1 weakens security |
| `KafkaUser.spec.quotas` | none | `producerByteRate` and `consumerByteRate` for shared clusters; `controllerMutationRate` for tools | **Documented** mechanism; values are a **Rule of thumb** (Worked example 2) | Raise when `throttle-time` is non-zero for a client that should not be limited | Too low throttles legitimate traffic; per-broker semantics surprise people |
| Metrics mode | none | One of `jmxPrometheusExporter` (with added rules for `RequestMetrics`) or `strimziMetricsReporter` (with `kafka_log_logmanager.*` added) | **Documented**: both supported in 1.3.1; additions are a **Rule of thumb** from the gaps above | Switch only with a plan to rewrite alert names | Wrong names give silent alerts |
| Kafka Exporter | off | On, with `groupRegex`/`topicRegex` limited to groups you care about | **Documented**: `proc-kafka-exporter-deploy.adoc` | Exclude short-lived test groups | Very many groups make large scrapes |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| TLS handshake fails, client log mentions certificate path or "PKIX" | Client does not trust the cluster CA, or the CA was renewed and the client has the old one | Load the current `ca.crt` from `<cluster>-cluster-ca-cert`; automate reloading for external clients. |
| Handshake fails with a host name error | Client connects by an address missing from the broker certificate's SANs | On Strimzi, add the name with `bootstrap.alternativeNames` or `advertisedHost` ([[06 - Kafka on Kubernetes with Strimzi]]). Do not disable `ssl.endpoint.identification.algorithm`. |
| Brokers reject a corporate CA certificate between themselves | Certificate lacks the client authentication Extended Key Usage | Reissue with both server and client authentication usages (docs, "Common Pitfalls in Production"). |
| `SaslAuthenticationException`, "Authentication failed during authentication due to invalid credentials with SASL mechanism SCRAM-SHA-512" | Wrong password, user not yet created, or mechanism mismatch | Check the `KafkaUser` is Ready and the Secret is current; client must use `SCRAM-SHA-512` on Strimzi. |
| OAuth client or broker fails at startup with "The URL cannot be accessed due to restrictions" | `org.apache.kafka.sasl.oauthbearer.allowed.urls` not set (empty default since 4.0) | Add the token and JWKS URLs to the system property ([Where documentation and code differ](#where-documentation-and-code-differ)). |
| Clients connected with a revoked token keep working | `connections.max.reauth.ms` is 0 | Set it on the listener. |
| `TopicAuthorizationException` or `GroupAuthorizationException` | Missing ACL for this principal, or ACL written for a different principal name | Read the authorizer log line (Worked example 3); compare the principal there with the ACL. |
| A `KafkaUser` with ACLs stays not ready | Cluster has no `authorization` | Set `spec.kafka.authorization.type: simple` ([[06 - Kafka on Kubernetes with Strimzi]]). |
| Lag tool shows no groups or fails to describe them | Tool principal lacks cluster `Describe` or group `Describe` | Grant them ([[03 - Consumers and Groups]]). |
| Producers slow but no errors, `throttle-time` > 0 | Quota reached on one or more brokers | Check per-broker share (Worked example 2); raise the quota or rebalance leaders. |
| An alert never fires, even in a test | Metric name wrong for the chosen metrics mode, metric not registered in 4.3.2, or metric not exported by the rules | Query the name in Prometheus; check the MBean exists; check the exporter rules or allow list. |
| Controller alerts empty on a split-role cluster | Expression filtered to broker pods | Controller metrics exist only on controller pods. |
| `kafka_consumergroup_lag` missing for a consumer | It does not commit offsets, or it is a share group | Use client metrics (`records-lag-max`) or `kafka-share-groups.sh` ([[03 - Consumers and Groups]]). |
| MSK clients see connection errors when many start at once with IAM | IAM connection limit | Watch `IAMTooManyConnections` ("connections attempted beyond 100") and stagger client start-up. |

## Debugging

### Evidence to collect first

All commands are examples to read, not to run against a live cluster from this page.

1. **Which link failed?** Client log: handshake error (TLS), `SaslAuthenticationException` (authentication), `...AuthorizationException` (ACL), or only slowness (quota).
2. **Principal and rule.** Broker log lines from `kafka.authorizer.logger` for the client's IP address.
3. **What ACLs exist.** `kafka-acls.sh --bootstrap-server <host:9093> --command-config admin.properties --list --topic <name> --resource-pattern-type match`, and the same for `--group`. On Strimzi, also the `KafkaUser` resource and its status conditions.
4. **Credentials.** The `KafkaUser` Secret's age against the client's last restart; for mTLS, the certificate's `Not After` (`openssl x509 -in user.crt -noout -enddate`).
5. **Metrics path.** For a missing metric: does the pod's `/metrics` endpoint on port 9404 show it, does the MBean exist on that node role, and is it in the exporter rules or allow list?

### Metrics that map to this file's concepts

| Concept | Metric | Healthy value |
|---|---|---|
| Authentication failures (broker) | `kafka.server:type=socket-server-metrics,listener=...,networkProcessor=...` `failed-authentication-total` | flat |
| Re-authentication enforcement | `kafka.network:type=SocketServer,name=ExpiredConnectionsKilledCount` | 0 |
| Quota throttling | `kafka.server:type={Produce|Fetch|Request},user=...,client-id=...` `throttle-time` | 0 for unthrottled clients |
| Durability | `UnderMinIsrPartitionCount`, `OfflinePartitionsCount` | 0 |
| Controller health | `ActiveControllerCount` (sum 1), `FencedBrokerCount` (0), `TimedOutBrokerHeartbeatCount` (flat) | as stated |
| Certificate expiry | `strimzi_certificate_expiration_timestamp_ms` | more than `renewalDays` away, outside renewals |
| Lag | `kafka_consumergroup_lag` | not growing |

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| Controller metrics from the ZooKeeper era | The general broker metrics table lists `ControllerStats` `LeaderElectionRateAndTimeMs`, `ControllerEventManager` `EventQueueSize`, `ControllerChannelManager` `RequestRateAndQueueTimeMs`, and `KafkaController` `TopicsToDeleteCount`, `ReplicasToDeleteCount`, `TopicsIneligibleToDeleteCount`, `ReplicasIneligibleToDeleteCount` (`docs/operations/monitoring.md`, rows at lines 93-483) | No main code registers these names. Registered controller metrics are in `metadata/src/main/java/org/apache/kafka/controller/metrics/ControllerMetadataMetrics.java` and `QuorumControllerMetrics.java` | Alerts on these names never fire. Use the KRaft controller table. [[01 - How Kafka Works]] logs all but `LeaderElectionRateAndTimeMs`. |
| Where `ActiveControllerCount` lives | "Is controller active on broker ... only one broker in the cluster should have 1" (`monitoring.md`, general table) | Registered only on nodes with the controller role (`core/src/main/scala/kafka/server/ControllerServer.scala` line 233; `SharedServer.scala` lines 278-284). The KRaft table says "on this node" | With separate controller pools, query controller pods. Brokers report nothing for any `kafka.controller` metric. |
| Allowed TLS protocols | Broker and client examples set `ssl.enabled.protocols=TLSv1.2,TLSv1.1,TLSv1` (`docs/security/encryption-and-authentication-using-ssl.md`, "Configuring Kafka Brokers" and "Configuring Kafka Clients") | The configuration reference and default are `TLSv1.2,TLSv1.3` (`clients/src/main/java/org/apache/kafka/common/config/SslConfigs.java` lines 49-56) | Two docs pages disagree; this file follows the more specific configuration reference. Do not copy the example list. |
| OAuth URL allow list | The OAUTHBEARER broker and client examples set `...jwks.endpoint.url` and `sasl.oauthbearer.token.endpoint.url` with no other requirement (`docs/security/authentication-using-sasl.md`) | URLs must be listed in the system property `org.apache.kafka.sasl.oauthbearer.allowed.urls`, default empty, or configuration fails (`clients/.../oauthbearer/internals/secured/ConfigurationUtils.java` lines 214-234, 375-414; `BrokerSecurityConfigs.java` lines 138-142). `docs/configuration/system-properties.md` documents the property | Following the SASL page alone stops a broker or client from starting. Set the property. |
| Production OAuth validation | "Production use cases will also require writing an implementation of ... `AuthenticateCallbackHandler` that can handle ... `OAuthBearerValidatorCallback`" (`authentication-using-sasl.md`, "Secure/Production Use of SASL/OAUTHBEARER") | The built-in `OAuthBearerValidatorCallbackHandler` validates JWTs against a JWKS endpoint, and the same page's "Configuring Production Kafka Brokers" uses it (`clients/src/main/java/org/apache/kafka/common/security/oauthbearer/OAuthBearerValidatorCallbackHandler.java`) | Writing your own validator is not required; the built-in one is the documented production broker setup. |
| ACL for idempotent producers | `IdempotentWrite` on the cluster required (`authorization-and-acls.md`) | Topic `Write` is enough (`KafkaApis.scala`); logged in [[02 - Producers]] | Do not grant cluster-wide `IdempotentWrite`. |

## Checklist

- [ ] Every client listener has `tls: true` and an `authentication` type; no `PLAINTEXT` listener is reachable from outside the namespace.
- [ ] `spec.kafka.authorization.type` is `simple` (or a deliberate `custom`), and `allow.everyone.if.no.acl.found` is not set.
- [ ] Super users are limited to Strimzi's internal components and at most one break-glass identity.
- [ ] Every application has its own `KafkaUser` with literal or agreed-prefix ACLs and no cluster-wide rights it does not need.
- [ ] Producer users have topic `Write` (and transactional-ID rights where needed), not `IdempotentWrite` on the cluster.
- [ ] Clients outside Kubernetes reload the cluster CA automatically, and an alert covers certificates that did not renew.
- [ ] OAuth listeners set `connections.max.reauth.ms`, and clients using Kafka's built-in OAuth set the allowed-URLs system property.
- [ ] Shared clusters set user quotas and alert on unexpected `throttle-time`.
- [ ] Controller and broker volumes are encrypted, and access to controller pods is restricted like a password store.
- [ ] One metrics mode is chosen per environment, and every alert expression was checked against a real `/metrics` scrape.
- [ ] No dashboard or alert uses the controller metrics that 4.3.2 does not register.
- [ ] Kafka Exporter is enabled for lag, with filters, and lag alerts look at growth, not only a fixed count.
- [ ] Connect alerts cover failed connectors and failed tasks ([[15 - Connect Troubleshooting]] for the rest).
- [ ] The team knows which distribution and version each cluster runs, and has read that product's own docs where it differs from this series.

## Sources

Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2; Strimzi paths are in the GitHub repository `strimzi/strimzi-kafka-operator` at 1.3.1.

Kafka documentation:

- `docs/security/security-overview.md`, `listener-configuration.md`, `encryption-and-authentication-using-ssl.md`, `authentication-using-sasl.md`, `authorization-and-acls.md`.
- `docs/operations/monitoring.md`: all metric tables, JMX security, client advice.
- `docs/configuration/system-properties.md`: OAuth allowed URLs and files.
- `docs/getting-started/upgrade.md`: 4.0 notes on the OAuth system property.
- `docs/design/design.md`: quotas.

Kafka code (where the docs are silent or differ):

- `metadata/src/main/java/org/apache/kafka/metadata/authorizer/StandardAuthorizerData.java`: decision order, implied operations, audit log format.
- `clients/src/main/java/org/apache/kafka/common/acl/AclOperation.java`: implication javadoc.
- `tools/src/main/java/org/apache/kafka/tools/AclCommand.java`: `--producer` and `--consumer` shortcuts.
- `clients/src/main/java/org/apache/kafka/common/config/SslConfigs.java`, `clients/.../config/internals/BrokerSecurityConfigs.java`: TLS and re-authentication defaults, OAuth allow lists.
- `clients/src/main/java/org/apache/kafka/common/security/oauthbearer/internals/secured/ConfigurationUtils.java`.
- `clients/src/main/java/org/apache/kafka/common/network/Selector.java`, `core/src/main/scala/kafka/network/SocketServer.scala`: authentication metrics.
- `core/src/main/scala/kafka/server/ReplicaManager.scala`, `KafkaRequestHandler.scala`, `ControllerServer.scala`, `SharedServer.scala`, `core/src/main/scala/kafka/log/LogManager.scala`, `metadata/src/main/java/org/apache/kafka/controller/metrics/*.java`, `storage/src/main/java/org/apache/kafka/storage/log/metrics/BrokerTopicMetrics.java`: metric registration.
- `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/ConnectMetricsRegistry.java`, `connect/runtime/src/main/java/org/apache/kafka/connect/util/SinkUtils.java`.
- `clients/src/main/java/org/apache/kafka/common/utils/AppInfoParser.java`: version reporting.
- `config/log4j2.yaml`: authorizer logger.

Strimzi:

- `packaging/install/cluster-operator/040-Crd-kafka.yaml`, `044-Crd-kafkauser.yaml`: authentication, authorization, metrics and status fields.
- `documentation/modules/security/con-securing-kafka-authorization.adoc`, `con-securing-client-acls.adoc`, `con-securing-client-authorization.adoc`, `con-configuring-client-quotas.adoc`, `con-certificate-renewal.adoc`, `con-internal-cluster-security.adoc`.
- `documentation/modules/oauth/con-oauth-migration.adoc`, `con-oauth-server-config.adoc`.
- `documentation/modules/metrics/*.adoc`: metrics modes, Kafka Exporter.
- `documentation/modules/overview/con-overview-components-http-bridge.adoc`, `documentation/modules/configuring/con-config-http-bridge-securing-connections.adoc`, `proc-config-http-bridge-user-authorization.adoc`.
- `packaging/examples/metrics/`: `kafka-metrics.yaml`, `kafka-connect-metrics.yaml`, `prometheus-install/prometheus-rules/*.yaml`, `prometheus-install/pod-monitors/kafka-resources-metrics.yaml`, `grafana-dashboards/*.json`, `strimzi-metrics-reporter/`.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaBrokerConfigurationBuilder.java`, `KafkaConnectCluster.java`, `KafkaPool.java`; `cluster-operator/src/main/resources/default-logging/KafkaCluster.properties`.
- `CHANGELOG.md`: 0.49.0 (OAuth deprecation), 1.3.0 (Kafka Exporter 1.10.0, PKCS12 deprecation, internal cluster security).

Vendor pages, all read 2026-12-10:

- AWS: [What is Amazon MSK?](https://docs.aws.amazon.com/msk/latest/developerguide/what-is-msk.html), [Supported Apache Kafka versions](https://docs.aws.amazon.com/msk/latest/developerguide/supported-kafka-versions.html), [Express brokers](https://docs.aws.amazon.com/msk/latest/developerguide/msk-broker-types-express.html), [MSK Serverless](https://docs.aws.amazon.com/msk/latest/developerguide/serverless.html), [Authentication and authorization for Apache Kafka APIs](https://docs.aws.amazon.com/msk/latest/developerguide/kafka_apis_iam.html), [IAM access control](https://docs.aws.amazon.com/msk/latest/developerguide/iam-access-control.html), [Configure clients for IAM access control](https://docs.aws.amazon.com/msk/latest/developerguide/configure-clients-for-iam-access-control.html), [Port information](https://docs.aws.amazon.com/msk/latest/developerguide/port-info.html), [CloudWatch metrics for Standard brokers](https://docs.aws.amazon.com/msk/latest/developerguide/metrics-details.html), [Open monitoring with Prometheus](https://docs.aws.amazon.com/msk/latest/developerguide/open-monitoring.html), [DescribeCluster API](https://docs.aws.amazon.com/msk/1.0/apireference/clusters-clusterarn.html), [Understand MSK Connect](https://docs.aws.amazon.com/msk/latest/developerguide/msk-connect.html), [MSK Connect workers](https://docs.aws.amazon.com/msk/latest/developerguide/msk-connect-workers.html), [Connector capacity](https://docs.aws.amazon.com/msk/latest/developerguide/msk-connect-capacity.html), [MSK Connect API: KafkaClusterClientAuthenticationDescription](https://docs.aws.amazon.com/MSKC/latest/mskc/API_KafkaClusterClientAuthenticationDescription.html), [Monitoring MSK Connect](https://docs.aws.amazon.com/msk/latest/developerguide/mkc-monitoring-overview.html).
- Confluent: [Supported versions and interoperability](https://docs.confluent.io/platform/current/installation/versions-interoperability.html), [Licences](https://docs.confluent.io/platform/current/installation/license.html), [REST Proxy](https://docs.confluent.io/platform/current/kafka-rest/index.html), [Confluent Cloud cluster types](https://docs.confluent.io/cloud/current/clusters/cluster-types.html), [Confluent Cloud authentication](https://docs.confluent.io/cloud/current/security/authenticate/overview.html).
- Redpanda (26.3): [Kafka client compatibility](https://docs.redpanda.com/current/develop/kafka-clients/), [Licensing overview](https://docs.redpanda.com/current/get-started/licensing/overview/).

## Self-check questions

1. Name the four links of the security chain in order, and say which one produces an error code in a normal response rather than closing the connection.
2. A Strimzi `KafkaUser` of type `tls` is named `billing`. What principal must a hand-written ACL or a `superUsers` entry use?
3. A consumer has `Read` on topic `orders` and `Read` on group `billing-app`, but no `Describe` anywhere. Can it fetch its committed offsets? Why?
4. Why does `--producer` in `kafka-acls.sh` grant more than a typical producer needs on 4.3.2?
5. A cluster has `authentication.type: scram-sha-512` on every listener but no `authorization` block. What can an authenticated user do?
6. Your alert on `kafka.controller:type=ControllerEventManager,name=EventQueueSize` has never fired. What is the likely reason, and what should you use instead?
7. You switch from `jmxPrometheusExporter` to `strimziMetricsReporter`. Which of your alerts from Worked example 5 must change, and why?
8. On Amazon MSK with IAM access control, you add a Kafka ACL that denies a role's principal write access to a topic. What happens?

> [!success]- Answers
> 1. Encryption (TLS), authentication, authorization (ACLs), quotas. Authorization failures return an error code such as TOPIC_AUTHORIZATION_FAILED in the response; TLS and authentication failures end the connection, and quotas only delay.
> 2. `User:CN=billing`. In `superUsers` you write `CN=billing`, because Strimzi adds the `User:` prefix.
> 3. Yes. OFFSET_FETCH needs `Describe` on the group and topic, and the authorizer treats an ALLOW for `Read` as also allowing `Describe` (`StandardAuthorizerData.java`; `AclOperation` javadoc).
> 4. It grants topic `Create` in addition to `Write` and `Describe`, and with `--idempotent` it also grants `IdempotentWrite` on the cluster. On 4.3.2 an idempotent producer needs only topic `Write` (with `Describe` implied), and only producers that create topics need `Create`.
> 5. Everything. With no authorizer, "no authorization is enabled and clients have no restrictions": any authenticated user can produce, consume, delete topics and change configurations.
> 6. 4.3.2 does not register that MBean, although the general metrics table still lists it. Use the KRaft controller metrics, such as `EventQueueTimeMs`, `EventQueueProcessingTimeMs` and `TimedOutBrokerHeartbeatCount`.
> 7. The counter alert (`kafka_controller_controllerstats_uncleanleaderelections_total` becomes `..._uncleanleaderelectionspersec_total`) and both Connect alerts (`kafka_connect_...` names gain the `connect_worker_metrics` and `connector_metrics` forms). The offline log directory alert needs `kafka_log_logmanager.*` added to the allow list. The gauge names for brokers and controllers stay the same.
> 8. Nothing changes for that identity. AWS: "Apache Kafka ACLs have no effect on authorization for IAM identities. You must use IAM policies to control access for IAM identities."

**Next:** [[Kafka/_landing]]
