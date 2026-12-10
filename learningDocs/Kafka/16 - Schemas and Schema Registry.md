#kafka #schemas

# Schemas and Schema Registry

> [!abstract] What you will learn
> - Why a topic needs a schema at all when the broker treats every key and value as opaque bytes, and what Avro, Protobuf and JSON Schema each bring.
> - What a subject, a version and a schema ID are, how naming strategies map topics to subjects, and which default the 8.4.1 serializers really use.
> - The seven compatibility modes, which versions each one checks, and the exact rules per format in Confluent Schema Registry 8.4.1 and Apicurio Registry 3.4.0, including where the two registries give different verdicts for the same change.
> - The wire format: the magic byte, the 4-byte schema ID, Protobuf message indexes, the newer schema GUID header, and Apicurio's own variants.
> - How each registry stores its data, keeps one writer, and survives failures, with licences taken from each repository.
> - The registry side of Kafka Connect converters, so that [[09 - Connect Data Handling]] can stay on the Connect side.
> - Starting settings, failure modes, the REST calls to run first in an incident, and where the docs and code disagree.

## Summary

Kafka brokers never look inside a record. Keys and values are bytes ([[01 - How Kafka Works]]). A producer and every consumer of a topic must therefore agree, outside Kafka, on how those bytes are laid out. A schema is that agreement written down: field names, types, which fields may be missing, and what to assume when they are.

A schema registry is a small REST service (REST is the HTTP request style these services use) that stores schemas and hands out a short ID for each one. Producers put the ID in front of every record. Consumers read the ID, fetch the schema once, cache it, and decode. The registry also refuses a new schema version that would break existing readers or writers. That refusal is the compatibility check, and it is the main reason to run a registry.

This file covers two registries:

- **Confluent Schema Registry 8.4.1.** The de facto standard API. The server is under the Confluent Community License, which is not an open-source licence; the client and serializer libraries are mostly Apache 2.0. It stores everything in one compacted Kafka topic, `_schemas`, and elects a single primary node that does all writes.
- **Apicurio Registry 3.4.0.** Apache 2.0 throughout. It stores data in a SQL database (PostgreSQL, MySQL or SQL Server) or in a Kafka topic ("KafkaSQL"), runs stateless replicas, and offers its own API plus a Confluent-compatible API at `/apis/ccompat/v7` and `/v8`.

The two registries use the same compatibility mode names, but they do not give the same verdict for every change. The largest differences are in Protobuf (Apicurio is much stricter) and JSON Schema (different checkers). They also differ in defaults: Confluent enforces `BACKWARD` on every subject out of the box, while Apicurio enforces nothing until you configure a rule.

Connect converters are serializers wrapped for Connect, so everything here about subjects, IDs, auto-registration and compatibility also applies to connectors. The converter settings themselves are in [[09 - Connect Data Handling]].

## The vocabulary for this file

Terms from [[01 - How Kafka Works]] keep their meaning. These are added here.

| Term | Meaning in this series |
|---|---|
| Schema | A machine-readable description of a record's key or value: fields, types, defaults. Written in Avro, Protobuf or JSON Schema. |
| Schema registry | A service that stores schemas, assigns IDs, and checks compatibility between versions. |
| Subject (Confluent) | A named sequence of schema versions with its own compatibility setting. By default `<topic>-key` or `<topic>-value`. |
| Artifact (Apicurio) | Apicurio's equivalent of a subject: a named sequence of versions inside a group. Through the Confluent-compatible API a subject is an artifact in the `default` group. |
| Group (Apicurio) | A namespace for artifacts. Rules can be set per group. |
| Version | A position in a subject: 1, 2, 3. Versions are per subject. |
| Schema ID (Confluent) | A number that identifies one schema text across the whole registry. The same text registered under two subjects gets the same ID. |
| contentId / globalId (Apicurio) | contentId identifies schema content (like the Confluent schema ID). globalId identifies one artifact version. Apicurio 3.x serializers write contentId by default. |
| Schema GUID (Confluent) | A 16-byte ID derived from a fingerprint of the schema, its references, rules and metadata. A GUID (globally unique identifier) is a 128-bit identifier written as 8-4-4-4-12 hex digits. Used by the newer header wire format. |
| Compatibility mode | The rule a registry applies before it accepts a new version: `NONE`, `BACKWARD`, `FORWARD`, `FULL` and their `_TRANSITIVE` forms. |
| Reader schema / writer schema | The schema the data was written with (writer) and the schema the consumer wants to see it as (reader). Avro resolves one into the other. |
| Wire format | The exact byte layout a serializer writes into the record: a magic byte, an ID, then the encoded data. |
| Naming strategy | The rule that turns a topic and a record type into a subject (Confluent) or artifact (Apicurio). |
| Schema reference | A schema that imports or names another registered schema, such as a Protobuf `import`. |
| Primary | In Confluent Schema Registry, the one node allowed to write. Older docs say "leader" or "master". |

## Why schemas matter

Without a schema, three things go wrong as soon as more than one team touches a topic.

1. **Readers break silently.** A producer renames `amount` to `total`. Every consumer that reads `amount` now gets nothing, and nobody is told. The registry's compatibility check is what turns this into an error at deploy time instead of a data incident.
2. **Every record carries its own field names.** Plain JSON repeats every key in every record. Avro and Protobuf encode only values, because the reader has the schema. The Confluent docs make this point: with the schema available at decode time, "the field names don't have to be explicitly encoded in the data" (Confluent docs, "Schema Registry Concepts").
3. **Sinks cannot build tables.** A sink connector that writes Parquet to S3 or rows to a database needs field types up front. With a registry-backed converter the connector gets a typed schema with every record ([[13 - The S3 Sink in Depth]], [[14 - Other Common Connectors]]).

The cost is one more service on the critical path. Clients cache schemas, so a running producer or consumer only calls the registry when it meets a schema or ID it has not seen. A registry outage therefore stops new schemas, new producers and restarted consumers first, not steady traffic. The section on failure modes below gives the detail.

## Avro, Protobuf and JSON Schema compared

| | Avro | Protobuf | JSON Schema |
|---|---|---|---|
| Encoding on the wire | Compact binary, values only, in field order | Compact binary, each value tagged with its field number | Plain JSON text with field names |
| How a field is identified | By name (the reader may list aliases) | By field number (tag); the name is not on the wire | By property name |
| Optional fields | A union with `null`, usually with `"default": null` | proto3 fields are optional by default; proto2 has `required` | Absent from `required` |
| Defaults used when reading old data | Yes, from the reader schema | Type defaults (zero, empty) | No; JSON Schema validates, it does not fill in |
| Needs the schema to decode | Yes, the writer schema | No for basic decoding; yes for names and types | No; the schema is for validation |
| Typical producers | Kafka Connect, Debezium, JVM applications | Services that already use gRPC or Protobuf | Teams that already emit JSON and want validation |
| Confluent Connect converter | `io.confluent.connect.avro.AvroConverter` (Apache 2.0) | `io.confluent.connect.protobuf.ProtobufConverter` (Confluent Community License) | `io.confluent.connect.json.JsonSchemaConverter` (Confluent Community License) |

The converter licences come from the `LICENSE` file in each module of the pinned clone (`avro-converter/LICENSE`, `protobuf-converter/LICENSE`, `json-schema-converter/LICENSE`) and the repository `README.md`, "License".

Avro was designed for this job. Its specification defines exactly how a reader schema resolves data written with a different writer schema, and both registries call the Apache Avro library for the Avro check. Protobuf and JSON Schema have no such standard, so each registry wrote its own rules. The Confluent docs say so: "The rules and grammar for JSON Schema and Protobuf can be more nuanced" (`schema-evolution`, "Avro, Protobuf, and JSON Schema have different compatibility rules").

## How a schema-aware client works

```mermaid
sequenceDiagram
  participant P as "Producer (serializer)"
  participant R as "Schema registry"
  participant K as "Kafka topic orders"
  participant C as "Consumer (deserializer)"
  P->>P: "derive schema from the object"
  P->>R: "register or look up schema under subject orders-value"
  R-->>P: "schema ID 42 (cached by the client)"
  P->>K: "record value = magic byte + ID 42 + encoded data"
  C->>K: "fetch"
  K-->>C: "record bytes"
  C->>C: "read magic byte and ID 42"
  C->>R: "GET /schemas/ids/42 (first time only)"
  R-->>C: "writer schema (cached)"
  C->>C: "decode, resolving to the reader schema if one is set"
```

Four behaviours follow from this picture.

- **The ID is per record, the subject is not.** A record carries only the ID. Two producers with different schemas can write to the same topic, and each record decodes with its own writer schema.
- **Registration happens on the producer by default.** With the Confluent serializers `auto.register.schemas` defaults to `true` (`AbstractKafkaSchemaSerDeConfig.java` line 95). The first record with a new schema shape registers a new version, and the compatibility check runs at that moment, inside `send()`. A rejected schema surfaces as a serialization error in the producer or connector.
- **Consumers need the registry only for IDs they have not seen.** Lookups by ID are cached. The Confluent client caches up to `max.schemas.per.subject` (default 1000) schemas per subject (`AbstractKafkaSchemaSerDeConfig.java` line 85).
- **Deleting a schema can break old data.** The schema ID inside an old record must still resolve. The Confluent docs: if the schema ID is missing, "such as after deletion, deserialization fails with a schema not found error" (`serdes-develop`, "Handle differences between preregistered and client-derived schemas").

## The wire format

### Confluent: schema ID in the payload prefix (default)

Every key or value that a Confluent serializer writes starts with this prefix (`serdes-develop`, "Wire format"; code `schema-serializer/.../schema/id/SchemaId.java`, `idToBytes`):

| Bytes | Content |
|---|---|
| 0 | Magic byte, value `0`. The docs call it the version byte. |
| 1-4 | Schema ID, a 4-byte integer, big-endian (network byte order). |
| 5 to x | Protobuf only: the message indexes, which say which message in the schema file this record is. Empty for Avro and JSON Schema. |
| x+1 onwards | The encoded data: Avro binary, Protobuf binary, or JSON text. |

The message indexes exist because one Protobuf schema can define many messages, nested to any depth. The list is a path: `[1, 0]` means "the first nested message of the second top-level message". The list is written as variable-length integers with zigzag encoding, length first, which is the same encoding Avro uses for integers. The common case, the first top-level message `[0]`, is written as a single `0` byte instead of the two values `1, 0` (`serdes-develop`, "Wire format"; code `SchemaId.java` line 184, `DEFAULT_MSG_INDEXES`). Zigzag encoding maps signed numbers to unsigned ones (0→0, 1→2, 2→4) so that small values take one byte; Kafka's `ByteUtils.writeVarint` does exactly this (`clients/.../common/utils/ByteUtils.java` line 422).

### Confluent: schema GUID in a header (8.1.1 and later)

Since Confluent Platform 8.1.1 a serializer can leave the payload untouched and put the schema identity in a record header instead (`serdes-develop`, "Wire format: schema GUID in header"):

- Header `__key_schema_id` for keys, `__value_schema_id` for values.
- Header value: byte `1` (version 1), then the 16-byte schema GUID, then the Protobuf message indexes if any.
- Turned on per client with `key.schema.id.serializer` or `value.schema.id.serializer` set to `io.confluent.kafka.serializers.schema.id.HeaderSchemaIdSerializer`. The default is `PrefixSchemaIdSerializer` (`AbstractKafkaSchemaSerDeConfig.java` lines 360-386).
- Deserializers from 8.1.1 look for the header first and fall back to the payload prefix. The default deserializer class is `DualSchemaIdDeserializer`, which does exactly that (`schema/id/DualSchemaIdDeserializer.java`).

The documented use is migrating a topic whose existing consumers do not use a registry: the payload stays plain, so they keep working. The documented upgrade orders are: from plain data, producers first then consumers; from the payload-prefix format, consumers first then producers.

> [!warning] Headers must survive the whole pipeline
> With the header format, a record without its header cannot be decoded. Anything that copies records without headers loses the schema identity. Check every hop, including MirrorMaker 2 ([[17 - Replication Between Clusters]]) and any connector or single message transform that rebuilds records ([[09 - Connect Data Handling]]), before you switch producers. **Rule of thumb**, from the layout above; test it by consuming a replicated or transformed record and checking that the header is present.

### Apicurio Registry wire format

Apicurio serializers use the same idea with different defaults (`assembly-using-kafka-client-serdes.adoc`, "Retrieving schemas using a content ID"; `assembly-configuring-kafka-client-serdes.adoc`):

| Aspect | Apicurio 3.x default | Notes |
|---|---|---|
| Magic byte | `0` | `BaseSerde.MAGIC_BYTE` |
| ID written | contentId, 4 bytes (`Default4ByteIdHandler`) | Set `apicurio.registry.use-id=globalId` to write the version's globalId instead. |
| Location | Payload prefix | `apicurio.registry.headers.enabled=true` moves the ID into headers. The deserializer checks for the magic byte first and reads headers if it is absent. |
| Protobuf payload | An Apicurio type reference (the message name), not Confluent message indexes | Set `apicurio.registry.serde.send-type-ref=false` and `apicurio.registry.serde.send-indexes=true` on producers, and the matching `read-*` settings on consumers, to exchange Protobuf with Confluent clients. |
| Apicurio 2.x | 8-byte ID, globalId by default | The 3.x migration guide lists this change. Mixed 2.x and 3.x clients need matching ID settings. |

For Avro and JSON Schema, an Apicurio 3.x serializer in its default mode writes the same 5-byte prefix as a Confluent serializer, with Apicurio's contentId in the ID slot. Through the Confluent-compatible API the "schema ID" is also the contentId by default (`apicurio.ccompat.legacy-id-mode.enabled=false`). That is what lets Confluent clients and Apicurio clients share one registry. For Protobuf the default payloads differ, as the table shows.

## Subjects and naming strategies

The subject is the unit of compatibility. Versions, compatibility settings and checks all belong to a subject, not to a topic (`serdes-develop`, "Subject name strategy").

### Confluent strategies

| Strategy | Subject name | One subject per topic? | Several record types in one topic? |
|---|---|---|---|
| `TopicNameStrategy` | `<topic>-key` or `<topic>-value` | Yes | Not in general: a second record type usually fails the compatibility check |
| `RecordNameStrategy` | The fully qualified record name, such as `com.example.Order` | No; one subject per record type across all topics | Yes |
| `TopicRecordNameStrategy` | `<topic>-<fully qualified record name>` | Yes, per record type | Yes |

Source: `serdes-develop`, "How the naming strategies work". The strategy is set on each client with `key.subject.name.strategy` and `value.subject.name.strategy`; in Connect, prefix them with `key.converter.` or `value.converter.`. Two documented limits: ksqlDB uses only `TopicNameStrategy`, and the Confluent consoles only show subjects named after the topic.

> [!warning] The 8.4.1 serializers default to `AssociatedNameStrategy`, not `TopicNameStrategy`
> The docs say the default is `TopicNameStrategy`. In the 8.4.1 code the default for both keys and values is `io.confluent.kafka.serializers.subject.AssociatedNameStrategy` (`AbstractKafkaSchemaSerDeConfig.java` lines 353-373). It asks the registry which subject is associated with the topic and falls back to `TopicNameStrategy` when none is, or when the registry returns 404 for the associations endpoint. With no associations configured you get the documented names, plus one extra cached REST call per topic. If two subjects are associated with one topic, serialization fails. See [Where documentation and code differ](#where-documentation-and-code-differ).

### Apicurio strategies

Apicurio calls these artifact resolver strategies, set with `apicurio.registry.artifact-resolver-strategy` (`assembly-using-kafka-client-serdes.adoc`, "Strategies to return a reference to an artifact"):

| Strategy | Group | Artifact ID |
|---|---|---|
| `TopicIdStrategy` (default) | none (the default group) | `<topic>-key` or `<topic>-value` |
| `SimpleTopicIdStrategy` | none | `<topic>` |
| `RecordIdStrategy` (Avro) | The schema namespace | The schema name |
| `TopicRecordIdStrategy` (Avro) | The schema namespace | `<topic>-<schema name>` |
| `QualifiedRecordIdStrategy` (Avro) | `default` | The full schema name |

The default `TopicIdStrategy` produces the same names as Confluent's `TopicNameStrategy` (code: `serdes/generic/serde-common/.../strategy/TopicIdStrategy.java`).

### Choosing a strategy

- **One record type per topic** (the usual case, and every CDC topic from Debezium): keep the topic-based default. Each topic gets one value subject, and the compatibility check protects every reader of that topic.
- **Several event types in one topic, in order** (for example account events): the Confluent docs describe two routes. Either use `TopicRecordNameStrategy`, which checks each type separately and lets the topic hold any mix, or keep `TopicNameStrategy` and register a top-level schema that is a union (Avro) or `oneOf` (Protobuf, JSON Schema) of references, with `auto.register.schemas=false` and `use.latest.version=true` on producers (`serdes-develop`, "Handle differences between preregistered and client-derived schemas").
- **Avoid `RecordNameStrategy` unless you mean it.** One subject is then shared by every topic that carries that record type, so a change for one topic is checked against, and constrains, all others.

## Compatibility modes

### The seven modes

Both registries use the same names and the same meaning (Confluent `schema-evolution`; Apicurio `assembly-registry-compatibility-modes.adoc`):

| Mode | Guarantee | Compared with | Upgrade first |
|---|---|---|---|
| `BACKWARD` (Confluent default) | Consumers using the new schema can read data written with the previous one | The latest version only | Consumers |
| `BACKWARD_TRANSITIVE` | Consumers using the new schema can read data written with every earlier version | All versions | Consumers |
| `FORWARD` | Consumers still on the previous schema can read data written with the new one | The latest version only | Producers |
| `FORWARD_TRANSITIVE` | Consumers on any earlier schema can read new data | All versions | Producers |
| `FULL` | Both of the above, with the previous version | The latest version only | Either, independently |
| `FULL_TRANSITIVE` | Both, with every earlier version | All versions | Either, independently |
| `NONE` | No check | Nothing | You coordinate it yourself |

Upgrade order is from Confluent's "Order of upgrading clients". The docs add a caveat for `FORWARD`: upgrade producers first "and make sure the data already produced using the older schemas are not available to consumers", which is rarely true on a Kafka topic with days of retention. That is the documented reason `BACKWARD` is the default: it is what lets you rewind consumers to the start of a topic. For Kafka Streams, which also reads old data back from its state stores, the docs list only the backward-including modes as supported ([[18 - Stream Processing]]).

How the code implements them. In Confluent, `CompatibilityChecker` builds each mode from a direction ("can read", "can be read", "mutual") and a scope ("latest", "all") (`client/.../CompatibilityChecker.java`). In Apicurio, `AbstractCompatibilityChecker.testCompatibility` does the same with explicit loops (`schema-util/common/.../AbstractCompatibilityChecker.java`). In both, `FORWARD` is the backward check with the two schemas swapped.

### Which versions count

- **Confluent: soft-deleted versions are skipped.** Registration compares only versions that are not deleted (`KafkaSchemaRegistry.register`, lines 466-486 and 584). The deletion docs say the same: after deleting version 2, "the next schema you register to the subject needs to be backward compatible only with version 1" (`schema-deletion-guidelines`, "Schema deletion, versioning, and compatibility"). Deleting a version is therefore a way to get past a check, and it is just as unsafe as `NONE` if records written with that version are still in the topic.
- **Apicurio: `DISABLED` versions are skipped, `DEPRECATED` versions are compared** (`assembly-registry-compatibility-modes.adoc`, note under "Compatibility mode descriptions").
- **Transitive matters after the second version.** The Apicurio docs give the classic case: v1 `{name}`, v2 adds `email` with a default, v3 removes the default from `email`. v3 passes `BACKWARD` against v2, whose data always has `email`, but fails `BACKWARD_TRANSITIVE` because v1 data has no `email` and v3 gives no default. A topic that still holds v1 records needs the transitive mode.

### Where the setting lives and its default

| | Confluent Schema Registry 8.4.1 | Apicurio Registry 3.4.0 |
|---|---|---|
| Server-wide default | `schema.compatibility.level`, default `backward` (`SchemaRegistryConfig.java` line 758) | None. A rule type that is not configured at any level is not enforced (`assembly-intro-to-registry-rules.adoc`). Set `apicurio.rules.global.compatibility` to change that. |
| Change at runtime | `PUT /config` (global) and `PUT /config/{subject}` | Global, group and artifact rules via the v3 API, or `PUT /config` through the ccompat API |
| Precedence | Subject, then context, then global | Artifact, then group, then global, then the `apicurio.rules.global.*` defaults |
| ccompat check endpoint | n/a | `POST /compatibility/...` assumes `BACKWARD` when no rule is set, but registration does not enforce that default (`assembly-confluent-schema-registry-compatibility.adoc`, "Default compatibility level") |

> [!danger] An Apicurio registry accepts any change until you set a rule
> A fresh Apicurio install enforces no compatibility at all, even when clients use its Confluent-compatible API and a compatibility check through that API reports `BACKWARD`. Set a global `COMPATIBILITY` rule (or `apicurio.rules.global.compatibility`) on day one. **Documented**: `assembly-intro-to-registry-rules.adoc` and `assembly-confluent-schema-registry-compatibility.adoc`.

### Avro rules (both registries)

Both registries call `org.apache.avro.SchemaCompatibility.checkReaderWriterCompatibility`, with the new schema as reader and the old as writer for a backward check (Confluent `AvroSchema.isBackwardCompatible`, Avro 1.12.1 per the root `pom.xml`; Apicurio `AvroCompatibilityChecker`, Avro 1.12.2). The rules come from the Avro specification's schema resolution. Checked against `SchemaCompatibility.java` at tag `release-1.12.1`:

| Change (new schema compared with old) | Backward | Forward | Why |
|---|---|---|---|
| Add a field with a default | Yes | Yes | New reader fills the default; old reader ignores the extra field. |
| Add a field without a default | No | Yes | New reader has no value for old records (`READER_FIELD_MISSING_DEFAULT_VALUE`). |
| Remove a field that had a default | Yes | Yes | Old reader uses its own default. |
| Remove a field without a default | Yes | No | Old reader has no value for new records. |
| Rename a field, with the old name as an alias in the new schema | Yes | No | Reader aliases are matched (`lookupWriterField`). The old reader does not know the new name. |
| Rename a field without an alias | No | No | Unless both sides have defaults, each side misses a field. |
| Widen a number: `int`→`long`, `float` or `double`; `long`→`float` or `double`; `float`→`double` | Yes | No | Avro promotion rules. |
| `string`↔`bytes` | Yes | Yes | Allowed in both directions. |
| Add a symbol to an `enum` | Yes | Only if the old enum has a default | A reader enum with a `default` accepts unknown symbols (`checkReaderEnumContainsAllWriterEnumSymbols`). |
| Add a branch to a union | Yes | No | The old reader cannot read the new branch. |
| Change a type (for example `string`→`int`) | No | No | `TYPE_MISMATCH`. |
| Make a field nullable by changing `string` to `["null","string"]` | Yes | No | The new union contains the old type. |

The Confluent summary table (`schema-evolution`, "Avro and Protobuf compatibility") agrees: adding or removing an optional field is fully compatible; adding a required field is forward only; removing a required field is backward only; adding a union variant or widening is backward only.

Two Confluent extras: `schema.validate.new.schemas` (default `true`) makes the server validate Avro namespaces and defaults on registration, and the docs note that an Avro default must match the first branch of a union, which is why optional fields are written `["null", ...]` with `"default": null`.

### Protobuf rules: the registries differ

Protobuf identifies fields by number. Both registries compare messages field by field, matched by number, but they disagree about what is safe.

| Change | Confluent 8.4.1 | Apicurio 3.4.0 |
|---|---|---|
| Add a field with a new number | Compatible both ways | Backward: compatible. Forward: rejected unless the old schema reserves that number and name (code, see below) |
| Remove a field | Compatible both ways | Rejected unless the new schema `reserved`s both the number and the name |
| Rename a field, same number | Compatible | Rejected ("breaks JSON serialization and generated code") |
| `int32`↔`int64`↔`uint32`↔`uint64`↔`bool`↔`enum` | Compatible (same wire group) | Rejected (any type change) |
| `sint32`↔`sint64`, `fixed32`↔`sfixed32`, `fixed64`↔`sfixed64`, `string`↔`bytes` | Compatible within each group | Rejected |
| Change between groups, such as `string`→`int64` | Rejected | Rejected |
| Change a field's number | Accepted: seen as one field removed and one added, so new readers lose the old values | Rejected |
| Change the `package` | Rejected | Not a listed check |
| Add a message type | Backward only (forward sees a removed message) | Compatible |
| Remove a message type | Rejected | Not a listed check |
| Add a field to a `oneof` | Backward only | Not a listed check |
| Add or remove a proto2 `required` field | Rejected | Label changes rejected |
| Change `optional`↔`repeated` label | Numeric types: rejected; `string`/`bytes`: compatible | Rejected |

Sources. Confluent: `protobuf-provider/.../protobuf/diff/SchemaDiff.java` lines 48-73 (the list of compatible changes) and `FieldSchemaDiff.java` from line 184 (the scalar groups), matching the docs table in `schema-evolution`. Apicurio: `assembly-registry-compatibility-modes.adoc`, "Protobuf schema compatibility" (which lists backward verdicts only), and `schema-util/protobuf/.../ProtobufCompatibilityCheckerLibrary.java`, `findDifferences` (lines 62-82), `checkNoRemovingFieldsWithoutReserve` (from line 156) and `checkFieldTypeAndLabel` (lines 285-307).

The Apicurio forward verdict for an added field comes from the code, because the docs give backward verdicts only. `testForward` runs the backward checks with the schemas swapped (`ProtobufCompatibilityChecker.java`), so a field added in the new schema looks like a field removed without reservation. **Rule of thumb** from that reading: on Apicurio, prefer `BACKWARD` or `BACKWARD_TRANSITIVE` for Protobuf. Test it before relying on it by calling the compatibility endpoint with a schema that only adds one field under `FORWARD`.

The Confluent docs recommend `BACKWARD_TRANSITIVE` for Protobuf, "as adding new message types is not forward compatible" (`schema-evolution`).

> [!tip] Reserve removed Protobuf fields even on Confluent
> Confluent accepts a removed field without a `reserved` line, but it compares only with the latest version (or all versions, if transitive). A later version that reuses the old number with a new type is caught only by a transitive mode. Reserving the number and name makes the mistake impossible and keeps the schema acceptable to Apicurio too. **Rule of thumb**, from the two rule sets above.

### JSON Schema rules: two different checkers

JSON Schema describes what values are valid, not how to decode them. A change is backward compatible when every value the old schema accepted is still accepted by the new one.

**Confluent** compares the two schemas keyword by keyword and classifies each difference (`json-schema-provider/.../json/diff/SchemaDiff.java` lines 46-136). It has two policies, set per subject or globally with `compatibilityPolicy`: `STRICT` (the default when none is set) and `LENIENT`. The verdict depends on the content model: open (`additionalProperties` absent or `true`) or closed (`additionalProperties: false`). From the docs tables (`schema-evolution`, "JSON Schema with strict policy" and "with lenient policy"), which the code matches:

| Change | STRICT, open model | STRICT, closed model | LENIENT (any model) |
|---|---|---|---|
| Add optional property | Forward only | Backward only | Backward, forward and full |
| Remove optional property | Backward only | Forward only | Backward, forward and full |
| Add required property | Forward only | Neither | Forward only |
| Remove required property | Backward only | Neither | Backward only |
| Add a `oneOf` or `anyOf` branch | Backward only | Backward only | Backward only |
| Remove a branch | Forward only | Forward only | Forward only |
| Widen a type (for example `integer`→`number`) | Backward only | Backward only | Backward only |
| Narrow a type | Forward only | Forward only | Forward only |

The first row is the classic surprise. In an open model, an old record may already contain a property called `discount` with any value, because nothing forbade it. Adding `"discount": {"type": "number"}` narrows what is accepted, so the default `BACKWARD` check rejects it. Two fixes are documented: close the model with `"additionalProperties": false` from version 1, or switch the subject to `LENIENT`. One nuance from the code: in a closed model, adding a required property that has a `default` is accepted backward (`REQUIRED_PROPERTY_WITH_DEFAULT_ADDED_TO_UNOPEN_CONTENT_MODEL` is in the strict set).

**Apicurio 3.4** replaced its checker with Apitomy Data Models, which "compares two versions by what they accept, rather than by how they are written" and supports drafts 4, 6, 7, 2019-09 and 2020-12. A schema without `$schema` is read as draft 7. Its table (`assembly-registry-compatibility-modes.adoc`, "JSON Schema compatibility") reaches the same verdict as Confluent `STRICT` for the open-model case: adding a typed property when `additionalProperties` is absent breaks backward compatibility. The docs list two known over-strict verdicts and say the checker "never accepts a breaking change". There is no `LENIENT` equivalent. Upgrading from Apicurio 3.3 or earlier changes some verdicts; `assembly-upgrading-to-3-4.adoc` lists them.

### Confluent's LOGICAL policy, briefly

8.4 adds a third `compatibilityPolicy`, `LOGICAL`, for subjects whose data ends up in Apache Flink or Apache Iceberg tables. It runs the normal check (as `LENIENT`, then the `STRICT` content-model rules for JSON Schema) and adds checks for changes that are wire-compatible but corrupt values after SQL mapping: Protobuf `int64`→`int32`, Avro `date`→`timestamp-millis`, a decimal's scale, `long`→`double`. It cannot be combined with `FORWARD`, `FORWARD_TRANSITIVE` or `NONE` (`schema-evolution`, "Logical compatibility policy"). Leave the policy at its default unless Flink or Iceberg reads the topic; [[18 - Stream Processing]] covers Flink.

## Confluent Schema Registry 8.4.1

### Licence

From the pinned repository (`README.md`, "License", and the `LICENSE` file in each module):

- **Confluent Community License 1.0**: the server (`core`), `json-schema-provider`, `protobuf-provider`, `json-schema-converter`, `protobuf-converter`, `dek-registry`, `benchmark`.
- **Apache 2.0**: `client`, all `avro-*` modules including `avro-converter`, the serializer and serde modules (`schema-serializer`, `json-serializer`, `protobuf-serializer`, `json-schema-serializer`, `protobuf-serde`, `json-schema-serde`), `schema-converter`, `maven-plugin` and others listed in the README.

The Confluent Community License lets you use, modify and redistribute the software, but not for an "Excluded Purpose": "making available any software-as-a-service, platform-as-a-service, infrastructure-as-a-service or other similar online service that competes with Confluent products or services that provide the Software" (`LICENSE-ConfluentCommunity`, section 1.1). Running it inside your own platform is the normal case; ask your legal team if you offer data services to outside customers.

One dependency detail: the Apache-licensed `protobuf-serializer` and `json-schema-serializer` depend on the CCL-licensed `kafka-protobuf-provider` and `kafka-json-schema-provider` (`protobuf-serializer/pom.xml` line 42, `json-schema-serializer/pom.xml` line 43). Using Protobuf or JSON Schema with Confluent clients therefore puts CCL code on the client classpath; Avro does not.

### Architecture

```mermaid
flowchart LR
  subgraph sr["Schema Registry nodes (one group: schema.registry.group.id)"]
    A["Node A: primary"]
    B["Node B: secondary"]
    C["Node C: secondary"]
  end
  CL["Clients and Connect workers"] -- "reads: any node" --> B
  CL -- "writes" --> C
  C -- "forward write over HTTP to host.name of primary" --> A
  A -- "produce" --> T[("_schemas: 1 partition, compacted")]
  T -- "every node consumes from the start" --> A
  T --> B
  T --> C
```

- **Storage is one Kafka topic.** All schemas, subject versions, ID metadata and compatibility settings are records in `kafkastore.topic` (default `_schemas`), a single-partition compacted topic. Every node reads it from the beginning into memory at start-up and keeps reading in a background thread (Confluent docs, "Schema Registry Concepts", "Kafka backend"). Nodes have no disk state; the docs: "The only disk usage comes from storing the log4j logs" (`deployment`, "Disks").
- **One primary writes.** Nodes join a Kafka group named by `schema.registry.group.id` (default `schema-registry`) to elect a primary. Only the primary allocates IDs and appends to `_schemas`. Other nodes serve reads from memory and forward writes to the primary over HTTP, to the primary's `host.name` and port (`deployment`; `SchemaRegistryConfig` docs for `host.name`). A node with `leader.eligibility=false` never becomes primary.
- **IDs stay monotonic across failover.** "During a primary re-election, batch allocation happens only after the new primary has caught up with all the records in the store" (`fundamentals`, "Schema ID allocation").
- **Start-up checks.** The store refuses to start if the topic has more than one partition or a cleanup policy other than `compact`, and only warns if the replication factor is below `kafkastore.topic.replication.factor` (`core/.../storage/KafkaStore.java` lines 262-292).
- **No ZooKeeper.** ZooKeeper-based election and `kafkastore.connection.url` were removed in Confluent Platform 7.0 (`deployment`).

### Server settings that matter

| Setting | Default | What it does | When to change | Risk |
|---|---|---|---|---|
| `kafkastore.bootstrap.servers` | none | Kafka cluster used for storage and election | Always set | Wrong cluster means an empty registry |
| `kafkastore.topic` | `_schemas` | The storage topic | Only to run two registries on one Kafka cluster | Pointing at another registry's topic merges them |
| `kafkastore.topic.replication.factor` | 3 | RF used if the registry creates the topic | Keep 3 | Lower RF risks losing every schema with one disk |
| `schema.registry.group.id` | `schema-registry` | Election group, also the "cluster ID" | Unique per registry cluster on a shared Kafka | Two registries in one group elect one primary between them |
| `host.name` | the node's canonical host name | Address other nodes use to forward writes | Always set on Kubernetes to an address other pods can reach | Unreachable address: writes on secondaries fail with error 50003 |
| `leader.eligibility` | `true` | Whether this node may become primary | `false` for read-only nodes in another region | All nodes ineligible means no writes (50004) |
| `schema.compatibility.level` | `backward` | Default mode for subjects without their own | `backward_transitive` or `full_transitive` for long-retention topics | Too strict blocks deploys; `none` removes the safety net |
| `kafkastore.timeout.ms` | 500 | Timeout for a store operation | Raise if registrations time out (50002) against a slow or distant Kafka | Higher means slower failure reporting |
| `kafkastore.init.timeout.ms` | 60000 | Time allowed to initialise the store at start-up | Raise for a very large `_schemas` | Slow start-up hidden longer |
| `schema.providers.json.fetch.remote.schemas` | `true` | Whether the JSON Schema provider may fetch remote `$ref` URLs | Set `false` unless you rely on remote references | With `true`, registering a JSON Schema can make the server fetch arbitrary URLs |

Defaults from `core/.../rest/SchemaRegistryConfig.java` (lines 84-104, 148-149, 263, 283-292, 758, 813-850) and the configuration reference page. The last row is a source-only setting; its description says that when it is `false` "any attempt to fetch a remote URL (e.g. http, https, ftp, jar, or file with a host) is rejected". **Rule of thumb**: turn it off on a registry that untrusted teams can write to; test by registering a JSON Schema whose `$ref` points to an external URL and checking that it is rejected.

The docs also ask you to set the broker side: `min.insync.replicas=2` on `_schemas` with RF 3, and `unclean.leader.election.enable=false` (`deployment`, note under "Kafka based primary election"). Sizing is light: the docs estimate about 1,000 bytes of heap per schema and call a 1 GB heap "more than sufficient" for around 10,000 schemas (`deployment`, "Memory").

### Modes and deletes

- **Mode** is `READWRITE` (normal), `READONLY` (rejects writes) or `IMPORT` (accepts schemas with given IDs and versions and skips compatibility checks). `IMPORT` is how you migrate a registry while keeping IDs.
- **Soft delete** (`DELETE /subjects/{s}` or `/versions/{v}`) hides versions but keeps IDs resolvable, so old records still decode. **Hard delete** (`?permanent=true`, only after a soft delete) removes the ID. The docs call these APIs "primarily intended for development environments" (`schema-deletion-guidelines`).
- Deleting a subject also deletes its compatibility setting, so the next registration falls back to the global default.

### Running it on EKS

Strimzi does not deploy a schema registry; neither the Strimzi 1.3.1 docs nor its custom resources mention one. You run Confluent Schema Registry as an ordinary Kubernetes Deployment and use Strimzi only for the Kafka side: a `KafkaTopic` for `_schemas` and a `KafkaUser` with the ACLs the registry needs (worked example 5). An ACL (access control list) is a broker rule that allows a principal an operation on a resource. Run at least two replicas so that reads survive one pod, and remember that writes depend on the primary.

> [!question] Verify against current documentation
> How the Confluent container image maps environment variables to these properties, and which image tags exist for 8.4.1, are documented outside the pinned repository. Check the image documentation before writing the Deployment, and check the image's own licence.

## Apicurio Registry 3.4.0

### Licence

Apache License 2.0, for the whole repository: root `LICENSE`, the `<license>` element in the root `pom.xml`, and the only other `LICENSE` files (`utils/exportConfluent/LICENSE`, `docs-playbook/LICENSE`) are also Apache 2.0. The serializers and the Connect converters (`io.apicurio.registry.utils.converter.AvroConverter` and others) are in the same repository under the same licence.

### Architecture

- **Stateless application pods.** Any replica serves reads and writes. The UI runs as separate pods (`assembly-registry-high-availability.adoc`).
- **Storage is pluggable** with `apicurio.storage.kind`: `sql` (default), `kafkasql`, `gitops`, or `kubernetesops` (the last is an experimental feature in 3.4.0 per `ExperimentalFeaturesConfig.java`).
- **The SQL default is in-memory.** `apicurio.storage.sql.kind` defaults to `h2` and `apicurio.datasource.url` to `jdbc:h2:mem:db_${quarkus.uuid}` (configuration reference). An install with no storage settings loses every schema on restart. The HA guide: "Do not use the default embedded H2 configuration with multiple replicas."
- **KafkaSQL** writes every change to a journal topic (`kafkasql-journal`), and every replica consumes the whole journal into its own embedded H2 database at start-up, each with a unique consumer group. Snapshots (`kafkasql-snapshots`) can shorten start-up. The journal and snapshots topics must use `cleanup.policy=delete` with `retention.ms=-1` and `retention.bytes=-1`, and the registry refuses to start otherwise (`assembly-registry-high-availability.adoc`, "KafkaSQL topic configuration" and "KafkaSQL startup verification"). Note the contrast: Confluent needs a compacted topic, Apicurio needs a non-compacted, never-deleted one.
- **Do not fix the KafkaSQL consumer group.** The docs warn that setting `APICURIO_KAFKASQL_CONSUMER_GROUP_ID` makes a restarted replica resume from committed offsets, skip the replay, and appear empty. Use `APICURIO_KAFKASQL_CONSUMER_GROUP_PREFIX` for a recognisable name.
- **HA comes from the storage.** With SQL storage, the database needs replication and failover (for example a managed PostgreSQL on AWS RDS); with KafkaSQL, the Kafka topic's replication provides it.

### Rules

Apicurio has four rule types, each settable globally, per group or per artifact (`assembly-rule-reference.adoc`):

| Rule | Values | Purpose |
|---|---|---|
| `VALIDITY` | `FULL`, `SYNTAX_ONLY`, `NONE` | Is the content a valid schema? |
| `COMPATIBILITY` | The seven modes | As above |
| `INTEGRITY` | `FULL`, `NO_DUPLICATES`, `NO_CIRCULAR_REFERENCES`, `REFS_EXIST`, `ALL_REFS_MAPPED`, `NONE` | Are references correct? |
| `GOVERNANCE` | `FULL`, `BASIC`, `NONE` | Does the data contract metadata meet policy? |

To turn off a rule inherited from a higher level, set it to `NONE` at the lower level.

### The Confluent-compatible API

Apicurio serves the Confluent REST API at `/apis/ccompat/v7` and `/apis/ccompat/v8`, so Confluent serializers and converters work by pointing `schema.registry.url` there. Documented differences that matter in practice (`assembly-confluent-schema-registry-compatibility.adoc`):

- Schema IDs are contentIds by default; `apicurio.ccompat.legacy-id-mode.enabled=true` switches to globalIds.
- The Mode API stores `READONLY` but "does not currently enforce it: writes succeed in `READONLY` mode". Use `apicurio.storage.read-only.enabled` to block writes.
- Not supported: Schema Linking and exporters, KEK and DEK encryption endpoints, the cluster metadata API, and data contract rule execution (metadata and rule sets are accepted but neither stored nor enforced).
- The associations endpoint used by Confluent's 8.4.1 default naming strategy is neither documented nor implemented in Apicurio's `ccompat` code, so the request should end in a 404 and Confluent clients fall back to `TopicNameStrategy`, as the warning in the naming section describes. This is a code reading; the topic-based subject names you see in the registry confirm it.

## The two registries side by side

| | Confluent Schema Registry 8.4.1 | Apicurio Registry 3.4.0 |
|---|---|---|
| Licence | Server: Confluent Community License. Clients, Avro converter: Apache 2.0. Protobuf and JSON Schema converters: Confluent Community License | Apache 2.0 throughout |
| API | Confluent REST API (`/subjects`, `/schemas`, `/config`, `/mode`, `/compatibility`) | Own v3 API (`/apis/registry/v3`), v2 still served, plus Confluent-compatible `/apis/ccompat/v7` and `/v8` |
| Storage | One compacted Kafka topic, `_schemas` | SQL (H2 in-memory by default; PostgreSQL, MySQL, SQL Server), KafkaSQL topic, GitOps, KubernetesOps |
| Write path | Single elected primary; secondaries forward | Any replica; consistency from the database or the journal |
| HA unit | Several nodes; reads survive while any node is up; writes need a primary | Stateless replicas plus HA storage |
| Default compatibility | `BACKWARD` on every subject | Not enforced until a rule is set |
| Avro check | Apache Avro 1.12.1 | Apache Avro 1.12.2 |
| Protobuf check | Wire-oriented: renames, removals, same-group type changes allowed | Stricter: renames, unreserved removals and any type change rejected |
| JSON Schema check | Keyword diff with `STRICT` or `LENIENT` policy | Semantic checker (Apitomy Data Models), no lenient mode |
| Other artifact types | Avro, Protobuf, JSON Schema (custom providers possible) | Also OpenAPI, AsyncAPI, GraphQL, XSD and more |
| Kubernetes operator | None in the pinned repository | Apicurio Registry Operator, `ApicurioRegistry3` resource |
| Authentication | Opt-in HTTP basic authentication with `authentication.method=BASIC`, `authentication.roles` and `authentication.realm` (`security` page); TLS client certificates with `ssl.client.authentication` (default `NONE`) | OIDC (OpenID Connect, a standard login protocol built on OAuth 2.0) and basic credentials, off by default (`quarkus.oidc.tenant-enabled=false`) |

## Serializers and converters: the registry side

These settings belong to Confluent serializers and, with a `key.converter.` or `value.converter.` prefix, to Connect converters ([[09 - Connect Data Handling]] owns the converter side and the Connect data model).

| Confluent client setting | Default | Effect |
|---|---|---|
| `schema.registry.url` | none | Registry address. For Apicurio, its ccompat URL. |
| `auto.register.schemas` | `true` | Register the derived schema on first use |
| `use.latest.version` | `false` | With auto-registration off, serialize with the subject's latest version instead of the derived schema |
| `latest.compatibility.strict` | `true` | With `use.latest.version`, check that the latest version is backward compatible with the object's schema |
| `normalize.schemas` | `false` | Normalize before registering or looking up, so that cosmetic differences do not create new versions |
| `key.subject.name.strategy` / `value.subject.name.strategy` | `AssociatedNameStrategy` in code, `TopicNameStrategy` in docs | See the naming section |
| `value.schema.id.serializer` | `PrefixSchemaIdSerializer` | Set `HeaderSchemaIdSerializer` for the header format |

Defaults from `AbstractKafkaSchemaSerDeConfig.java` lines 85-160 and 353-386. Apicurio's own serializers use different names and defaults: `apicurio.registry.auto-register` defaults to `false`, `apicurio.registry.find-latest` to `false`, and `apicurio.registry.use-id` to `contentId` (`assembly-configuring-kafka-client-serdes.adoc`).

For source connectors the registry side looks like this: the converter derives a schema from the Connect record, registers it under the topic's subject (with auto-registration on), and the registration runs the compatibility check. A Debezium connector whose table gains a column therefore registers a new version the moment the first changed row arrives, and a rejected version fails the task ([[12 - Change Data Capture with Debezium]], [[15 - Connect Troubleshooting]]). For sink connectors the converter only looks up IDs, so the registry matters when a new ID appears or a worker restarts.

## Operations

- **Register schemas from CI, not from producers.** The Confluent docs recommend disabling auto-registration in production and registering "outside of the client application" (`security`, "Governance"). Confluent ships a Maven plugin that can test and register schemas, and Apicurio has a Maven plugin and a CLI. CI (continuous integration) is the automated build that runs on every change. For Connect source connectors, see the trade-off in the recommended starting points.
- **Back up the store.** Confluent: back up `_schemas` with a byte-for-byte copy, for example the S3 sink with the `ByteArrayConverter`, or `kafka-console-consumer` with keys (`deployment`, "Backup and Restore"). Apicurio: export to a ZIP through the admin API, or back up the database or the journal topic.
- **Moving data between clusters needs the same IDs.** Records hold IDs, so a consumer on another cluster must see a registry with the same ID-to-schema mapping. Either both clusters use one registry, or the target registry is filled in `IMPORT` mode with the original IDs ([[17 - Replication Between Clusters]]).
- **Migrating between registries.** Apicurio ships a Confluent export utility that keeps versions and maps Confluent IDs to contentIds, so existing records still resolve (`assembly-confluent-schema-registry-compatibility.adoc`, "Confluent Schema Registry export utility data mapping").
- **Changing a mode or deleting is an operation, not a fix.** Every way past a check (setting `NONE`, deleting the version that blocks you, `IMPORT` mode, Confluent's `?force=true`) leaves records in the topic that the new schema may not read. Prefer a new topic for a breaking change, as the Confluent docs advise under "No compatibility checking".

## Worked examples

### 1. Decoding the first bytes of a record

> [!info] Illustrative. Built from the wire format tables in the Confluent `serdes-develop` page and `SchemaId.java`; the byte values are computed, not captured.

A value on topic `orders`, written by the Confluent Avro serializer with schema ID 42:

```text
00 00 00 00 2a  <Avro binary data...>
```

- `00`: magic byte 0, payload-prefix format.
- `00 00 00 2a`: big-endian 42 (0x2a = 2 × 16 + 10 = 42).
- The rest is Avro binary for schema 42.

The same record serialized with Protobuf, where the message is the first nested message of the second top-level message (indexes `[1, 0]`):

```text
00 00 00 00 2a 04 02 00  <Protobuf binary data...>
```

- Length 2, zigzag-encoded: 2 × 2 = 4, so `04`.
- Index 1: 1 × 2 = 2, so `02`.
- Index 0: `00`.

If the message is the first top-level message, the indexes are just `00`. A consumer that fails with `Unknown magic byte!` is reading data that does not start with `00` or `01`: plain JSON, a string, or data from another serializer.

### 2. Avro evolution under BACKWARD and BACKWARD_TRANSITIVE

> [!info] Illustrative. The schemas are the Apicurio docs' transitive example ("Transitive compatibility example for Avro"); verdicts from the Avro rules in `SchemaCompatibility.java` (release-1.12.1).

| Version | `customer` record fields | Against the previous version (`BACKWARD`) | Against all versions (`BACKWARD_TRANSITIVE`) |
|---|---|---|---|
| 1 | `name: string` | n/a | n/a |
| 2 | adds `email: string` with `"default": ""` | Pass: the new field has a default for v1 data | Pass |
| 3 | `email: string` with the default removed | Pass: v2 data always contains `email` | Fail: v1 data has no `email` and v3 gives no default (`READER_FIELD_MISSING_DEFAULT_VALUE`) |

Under plain `BACKWARD`, v3 is registered. A consumer upgraded to v3 then fails on the first v1 record it meets, for example after a rewind or when it starts from the earliest offset. With 7 days of retention and weekly schema changes, at least one older version is always present as data. That is the case for the transitive modes.

A related trap: had v2 declared `email` as `["null","string"]` with `"default": null`, then v3's plain `string` would fail even plain `BACKWARD`, because a `string` reader cannot read the `null` branch of a writer union.

### 3. The JSON Schema open-model trap

> [!info] Illustrative. Verdicts from the Confluent `STRICT` tables and `json-schema-provider/.../diff/SchemaDiff.java`.

Version 1 of subject `payments-value`:

```json
{"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]}
```

Version 2 adds an optional `discount`:

```json
{"type": "object", "properties": {"id": {"type": "string"}, "discount": {"type": "number"}}, "required": ["id"]}
```

Under the default `BACKWARD` and `STRICT`, the registry rejects version 2 with an `OPTIONAL_PROPERTY_ADDED_TO_OPEN_CONTENT_MODEL` difference: version 1 allowed any extra property, so old records might hold `"discount": "ten"`. Options, in order of preference:

1. Start every JSON Schema with `"additionalProperties": false`. Then adding an optional property is backward compatible (`OPTIONAL_PROPERTY_ADDED_TO_UNOPEN_CONTENT_MODEL` is in the strict list).
2. Set `compatibilityPolicy` to `LENIENT` for the subject (`PUT /config/payments-value` with `{"compatibilityPolicy": "LENIENT"}`).
3. On Apicurio there is no lenient policy; closing the model is the fix.

### 4. One Protobuf change, two registries

> [!info] Illustrative. Verdicts from Confluent `protobuf-provider/.../diff/` and Apicurio `ProtobufCompatibilityCheckerLibrary.java`, as summarised in the Protobuf table above.

```protobuf
// version 1
syntax = "proto3";
package shop;
message Order {
  string id = 1;
  int32 quantity = 2;
  string note = 3;
}

// version 2
syntax = "proto3";
package shop;
message Order {
  string order_id = 1;
  int64 quantity = 2;
  reserved 3;
  reserved "note";
  string channel = 4;
}
```

| Change in v2 | Confluent `BACKWARD` | Apicurio `BACKWARD` |
|---|---|---|
| `id` renamed to `order_id` (same number) | Compatible | Rejected |
| `quantity` `int32`→`int64` | Compatible (same group) | Rejected |
| `note` removed, number and name reserved | Compatible | Compatible |
| `channel` added as 4 | Compatible | Compatible |
| Overall | Accepted | Rejected (two violations) |

The same schema can be fine on one registry and blocked on the other. If you might move between them, write Protobuf changes that pass the stricter set: never rename, never change a type, always reserve.

### 5. Confluent Schema Registry on a Strimzi cluster: the Kafka side

> [!info] Illustrative. Built from the Confluent `deployment` and `security` pages (topic settings, ACL list) and checked against the Strimzi 1.3.1 CRDs `043-Crd-kafkatopic.yaml` and `044-Crd-kafkauser.yaml` (API version `v1`). Cluster name `kafka-prod`, namespace `kafka`.

The storage topic. Kubernetes object names cannot contain `_`, so the topic name goes in `spec.topicName`:

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: schema-registry-schemas
  namespace: kafka
  labels:
    strimzi.io/cluster: kafka-prod
spec:
  topicName: _schemas
  partitions: 1
  replicas: 3
  config:
    cleanup.policy: compact
    min.insync.replicas: 2
```

The registry's Kafka user, with the documented ACLs: Read, Write, Describe and DescribeConfigs on `_schemas`, Read on the election group, and Describe on `__consumer_offsets`. The docs' bullet list says DescribeConfigs on `__consumer_offsets` while their command grants Describe, so both are granted here; see [Where documentation and code differ](#where-documentation-and-code-differ). Create on the cluster is left out because the topic is pre-created.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaUser
metadata:
  name: schema-registry
  namespace: kafka
  labels:
    strimzi.io/cluster: kafka-prod
spec:
  authentication:
    type: scram-sha-512
  authorization:
    type: simple
    acls:
      - resource:
          type: topic
          name: _schemas
          patternType: literal
        operations:
          - Read
          - Write
          - Describe
          - DescribeConfigs
      - resource:
          type: group
          name: schema-registry
          patternType: literal
        operations:
          - Read
      - resource:
          type: topic
          name: __consumer_offsets
          patternType: literal
        operations:
          - Describe
          - DescribeConfigs
```

The registry's own configuration (`schema-registry.properties`), with placeholder secrets:

```properties
listeners=http://0.0.0.0:8081
kafkastore.bootstrap.servers=SASL_SSL://kafka-prod-kafka-bootstrap.kafka.svc:9093
kafkastore.security.protocol=SASL_SSL
kafkastore.sasl.mechanism=SCRAM-SHA-512
kafkastore.sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required username="schema-registry" password="<placeholder>";
kafkastore.ssl.truststore.location=/etc/schema-registry/truststore.p12
kafkastore.ssl.truststore.password=<placeholder>
kafkastore.ssl.truststore.type=PKCS12
kafkastore.topic=_schemas
schema.registry.group.id=schema-registry
schema.compatibility.level=backward_transitive
host.name=<this pod's IP, injected at start>
schema.providers.json.fetch.remote.schemas=false
```

How each line maps to the text: `kafkastore.*` settings are passed to the registry's Kafka clients (the code copies everything with that prefix, `KafkaStore.java` line 172); `host.name` must be reachable from the other registry pods, which on Kubernetes means the pod IP or a per-pod DNS name, not the Service name; `backward_transitive` is the starting point recommended below.

### 6. Apicurio with KafkaSQL storage on the same cluster

> [!info] Illustrative. Built from `assembly-registry-high-availability.adoc` (topic settings, replicas) and `assembly-deploying-registry-secured-kafka.adoc` (resource shape), with field names checked in `operator/model/.../spec/StorageSpec.java` and `KafkaSqlSpec.java`. The Strimzi part uses API version `v1`, not the `v1beta2` and ZooKeeper shown in the Apicurio HA page, which Strimzi 1.3.1 no longer serves.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaTopic
metadata:
  name: kafkasql-journal
  namespace: kafka
  labels:
    strimzi.io/cluster: kafka-prod
spec:
  partitions: 3
  replicas: 3
  config:
    cleanup.policy: delete
    retention.ms: -1
    retention.bytes: -1
    min.insync.replicas: 2
---
apiVersion: registry.apicur.io/v1
kind: ApicurioRegistry3
metadata:
  name: registry
  namespace: registry
spec:
  app:
    replicas: 3
    storage:
      type: kafkasql
      kafkasql:
        bootstrapServers: "kafka-prod-kafka-bootstrap.kafka.svc:9093"
        tls:
          truststoreSecretRef:
            name: kafka-prod-cluster-ca-cert
            key: ca.p12
          truststorePasswordSecretRef:
            name: kafka-prod-cluster-ca-cert
            key: ca.password
    env:
      - name: APICURIO_RULES_GLOBAL_COMPATIBILITY
        value: BACKWARD_TRANSITIVE
      - name: APICURIO_RULES_GLOBAL_VALIDITY
        value: FULL
    ingress:
      host: registry.example.com
  ui:
    replicas: 2
    ingress:
      host: registry-ui.example.com
```

The two `env` entries set default global rules (`apicurio.rules.global.<ruleName>`, `assembly-intro-to-registry-rules.adoc`) through Quarkus's usual mapping of properties to upper-case environment variables. Without them this registry would enforce nothing. The snapshots topic `kafkasql-snapshots` needs the same retention settings if you create it yourself. The registry also needs a `KafkaUser` with access to these topics; the exact ACL list is not in the Apicurio docs.

> [!question] Verify against current documentation
> The environment-variable form of `apicurio.rules.global.*` follows the Quarkus convention the Apicurio docs point to; the docs show the property form only. Confirm by reading `GET /apis/registry/v3/admin/rules` after deployment.

### 7. How much registry traffic does a Connect cluster cause?

> [!info] Illustrative. Arithmetic from the caching behaviour described above (`max.schemas.per.subject`, lookups by ID cached) and the Confluent sizing note (about 1,000 bytes of heap per schema). The connector numbers are placeholders.

A Connect cluster runs 40 sink tasks over 200 topics, each topic with one value subject and about 5 versions.

- Steady state: each task resolves each schema ID once and caches it. Worst case, every task meets every ID: 40 × 200 × 5 = 40,000 lookups, spread over the first minutes after a restart. After that, near zero.
- Registry memory: 200 subjects × 5 versions = 1,000 schemas × about 1,000 bytes ≈ 1 MB of heap. The docs' 1 GB heap is ample.
- The real risk is the restart burst: a rolling restart of all workers repeats the 40,000 lookups. At a few milliseconds each from cache on the registry side this is small, but it all goes to the registry pods at once. **Rule of thumb**: run at least two registry replicas and watch registry request latency during a Connect rolling restart.

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Registry | n/a | Whichever your platform already licenses and supports; Apicurio if you need Apache 2.0 throughout | **Documented** licences above | Confluent if you need Schema Linking, data contract rules or encryption endpoints | Switching later means migrating IDs |
| Format for Connect pipelines | n/a | Avro | **Rule of thumb**: the only format with standard resolution rules, Apache-licensed converter, identical checks in both registries | Protobuf if producers already use it | JSON Schema has the most surprising rules |
| Global compatibility | Confluent `BACKWARD`; Apicurio none | `BACKWARD_TRANSITIVE` | **Documented**: Confluent `BACKWARD` default lets consumers rewind; transitive protects every version still in the topic. Test: register v3 against v1 as in worked example 2 | `FULL_TRANSITIVE` when producers and consumers deploy independently | Stricter modes block more changes and need a planned way out (new topic) |
| Protobuf subjects | as global | `BACKWARD_TRANSITIVE` | **Documented** (Confluent `schema-evolution`) | — | `FORWARD` rejects new message types (Confluent) and new fields (Apicurio code) |
| JSON Schemas | open model | `"additionalProperties": false` from version 1 | **Documented** STRICT tables | Use `LENIENT` only when you cannot close old schemas | Open models make adding fields a breaking change |
| `auto.register.schemas` (applications) | `true` | `false` in production, register from CI | **Documented**: Confluent `security`, "Governance" | Development environments | Unreviewed schemas enter production |
| `auto.register.schemas` (Debezium and other source connectors) | `true` | Keep `true` with a transitive compatibility mode | **Rule of thumb**: CDC schemas follow database DDL, and pre-registering every change is impractical; the compatibility mode is the gate. Test by adding a nullable column in a test database and watching a new version appear | Turn off if a team owns the schemas and registers them first | A DDL change that breaks compatibility fails the connector task |
| Naming strategy | `AssociatedNameStrategy` (code), topic-based fallback | Topic-based | **Documented** | `TopicRecordNameStrategy` for deliberate multi-type topics | `RecordNameStrategy` couples topics |
| Wire format | payload prefix | Payload prefix | **Documented** default | Header format to migrate plain-data topics | Header loss in replication or transforms |
| Confluent replicas | 1 | 2 or more, all eligible, `host.name` = pod IP | **Documented**: single primary, forwarding by `host.name` | — | A wrong `host.name` breaks writes on secondaries only |
| Apicurio storage | in-memory H2 | PostgreSQL with HA, or KafkaSQL with RF 3 | **Documented** HA guide | — | H2 in memory loses everything on restart |
| `_schemas` topic | created by registry, RF 3 | Pre-created, 1 partition, `compact`, RF 3, `min.insync.replicas=2` | **Documented** `deployment` | — | More partitions or `delete` policy stop the registry |
| Hard deletes | allowed | Never in production | **Documented**: deletion APIs "primarily intended for development" | Compliance-driven removal, after checking no records use the ID | Old records become unreadable |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Producer or source task fails with `Schema being registered is incompatible with an earlier schema`, error code 409 / 40901 | The derived schema breaks the subject's mode | Read the error's list of differences. Fix the schema, or create a new topic for a breaking change. Do not delete versions to get past it. |
| Consumer or sink fails with `Schema not found`, error code 40403 | The ID in the record was hard-deleted, or the consumer points at a different registry from the producer | Point both at the same registry; restore the schema at its old ID in `IMPORT` mode (`schema-deletion-guidelines`, "Workaround to virtually recover a hard-deleted schema"). |
| Deserializer fails with `Error deserializing schema ID`, caused by `Unknown magic byte!` | The record was not written by a registry serializer: plain JSON, a string, or the header format read by an old deserializer | Check the producer's serializer and `value.schema.id.serializer`. For Connect, check the converter on both sides ([[09 - Connect Data Handling]]). |
| Registrations fail on some registry pods with 50003 ("Error while forwarding the request to the primary") | `host.name` of the primary is not reachable from that pod | Set `host.name` to the pod IP or a per-pod DNS name; check network policies between pods. |
| All registrations fail with 50004 (unknown leader) | No primary: all nodes have `leader.eligibility=false`, or the election group cannot form (ACL on the group, Kafka down) | Check `leader.eligibility`, the group ACL, and broker reachability. Reads keep working meanwhile. |
| Registrations time out with 50002 | Store writes slower than `kafkastore.timeout.ms` (500 ms): Kafka under load, `_schemas` under min ISR | Fix the Kafka side ([[04 - Storage and Retention]]); raise the timeout only if Kafka is healthy but distant. |
| Registry pod does not start: "should have only 1 partition" or "retention policy ... incorrect" | `_schemas` created with several partitions or `cleanup.policy=delete` | Create the topic correctly. A multi-partition topic cannot be shrunk; copy the data to a new single-partition topic. |
| Two registry clusters see each other's schemas or fight over the primary | Same `kafkastore.topic` or `schema.registry.group.id` on one Kafka cluster | Give each registry its own topic and group ID. |
| Apicurio registry is empty after a restart | H2 in-memory storage, or a fixed KafkaSQL consumer group | Configure real storage; remove `APICURIO_KAFKASQL_CONSUMER_GROUP_ID`. |
| Apicurio refuses to start, naming the journal topic | Journal or snapshots topic is compacted or has finite retention | Set `cleanup.policy=delete`, `retention.ms=-1`, `retention.bytes=-1`. |
| Incompatible changes are accepted on Apicurio | No `COMPATIBILITY` rule at any level | Set a global rule. |
| A schema accepted by Confluent is rejected after moving to Apicurio, or the other way round | Different Protobuf or JSON Schema rules | Compare with the tables above; adopt the stricter rule set. |
| Every Protobuf record fails to decode between Apicurio and Confluent clients | Apicurio type reference versus Confluent message indexes | Set the `send-indexes` and `read-indexes` options on the Apicurio side. |
| New identical-looking versions keep appearing | Client-derived schema differs cosmetically from the registered one (field order, `.google.protobuf.Timestamp` versus `google.protobuf.Timestamp`) | Use `normalize.schemas=true`, or `auto.register.schemas=false` with `use.latest.version=true` (`serdes-develop`). |
| Serializer fails with "Multiple associated subjects found for topic" | Two associations for one topic under the 8.4.1 default strategy | Remove the extra association or set `TopicNameStrategy` explicitly. |

## Debugging

### Evidence to collect first

1. **Which registry and which subject.** The client's `schema.registry.url` (or `key.converter.schema.registry.url` and `value.converter.schema.registry.url` in Connect), and its naming strategy settings.
2. **What the record says.** The first five bytes of a failing record (worked example 1), or its `__value_schema_id` header.
3. **What the registry says.** These Confluent API calls work against both registries (Apicurio through `/apis/ccompat/v7`). They are examples to read, not to run against production from this page:

```bash
curl -s https://registry.example.com/subjects/orders-value/versions
curl -s https://registry.example.com/subjects/orders-value/versions/latest
curl -s https://registry.example.com/schemas/ids/42
curl -s "https://registry.example.com/config/orders-value?defaultToGlobal=true"
curl -s https://registry.example.com/mode
curl -s -X POST -H "Content-Type: application/vnd.schemaregistry.v1+json" \
  --data @candidate.json \
  "https://registry.example.com/compatibility/subjects/orders-value/versions/latest?verbose=true"
```

The last call answers "would this schema be accepted?" without registering it, and `verbose=true` lists each violation.

4. **Registry health.** Confluent: the logs of every node (which one is primary, store errors), and the `_schemas` topic's ISR. Apicurio: `/health/ready` and `/health/live` on the management port 9000, and the metrics `apicurio_storage_operation_seconds` and `http_server_requests_seconds` (`assembly-registry-high-availability.adoc`, "Key metrics to monitor").
5. **The Kafka side.** `_schemas` or `kafkasql-journal` must be fully replicated; a registry is only as available as its topic ([[01 - How Kafka Works]]).

### Error codes worth knowing

From `core/.../rest/exceptions/Errors.java` and the API reference: 40401 subject not found, 40402 version not found, 40403 schema not found, 40408 subject has no subject-level compatibility, 40901 incompatible schema, 42201 invalid schema, 42203 invalid compatibility level, 50001 store error, 50002 operation timed out, 50003 forwarding to the primary failed, 50004 unknown primary. Apicurio's ccompat API returns the same codes for the subset it implements.

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| `?force=true` on registration (Confluent) | "The force parameter skips only the LOGICAL checks. The format's own compatibility check still applies. force can't register a schema that the Avro, Protobuf, or JSON Schema compatibility rules reject." (`schema-evolution`, "Logical compatibility policy", read 2026-12-10) | Skips all compatibility checks, native and logical: `if (!mode.isImportOrForwardMode() && !force)` with the comment "force skips the compatibility checks (both the native format-specific check and the logical check)" (`core/.../storage/KafkaSchemaRegistry.java` lines 580-582). The REST parameter is described as "Whether to skip compatibility checks when registering the schema" (`SubjectVersionsResource.java` line 459). | Anyone who can register schemas can register an incompatible version with `?force=true`. Treat it like `NONE`: restrict write access to the registry and review registrations. |
| Default subject name strategy (Confluent) | Default is `TopicNameStrategy` (`serdes-develop`, "Subject name strategy configuration properties") | Default is `AssociatedNameStrategy`, which queries the associations endpoint and falls back to `TopicNameStrategy` (`schema-serializer/.../AbstractKafkaSchemaSerDeConfig.java` lines 353-373; `subject/AssociatedNameStrategy.java`) | Same subjects when no associations exist, plus one cached REST call per topic. If associations exist, the subject comes from them, and two associations fail serialization. |
| `schema.logical.checks` default | "The setting is empty by default. Every check runs." (`schema-evolution`, "Choose which LOGICAL checks run") | "every check is enabled except FIELD_REORDERED" (`SchemaRegistryConfig.java` lines 537-540; `logical-types/.../Incompatibility.java` line 53) | Under `LOGICAL`, reordering fields is not rejected unless you add `+FIELD_REORDERED`. |
| `host.name` default | "Default: 192.168.50.1" (`installation/config`, `host.name`) | The local canonical host name, `InetAddress.getLocalHost().getCanonicalHostName()` (`SchemaRegistryConfig.java` lines 1204-1210) | The docs value is an artefact of the machine that built the page. Set `host.name` explicitly. |
| Name of the group ID setting | "To customize it, set schema-registry-group-id" (`security`, "Authorizing Access to the Schemas Topic") | The setting is `schema.registry.group.id` (`SchemaRegistryConfig.java` line 69) | Use the dotted name; the hyphenated one is ignored. |
| ACL on `__consumer_offsets` | The bullet list asks for "DescribeConfigs on the internal consumer offsets topic"; the command on the same page grants `--operation Describe` (`security`) | Not checked in code | Worked example 5 grants both. |
| Apicurio JSON Schema auto-registration | Reference page: "The JSON Schema serializer does not support this feature" (`assembly-configuring-kafka-client-serdes.adoc`, `apicurio.registry.auto-register`). Usage page: supported "only when it has an explicit schema" from a location or headers (`assembly-using-kafka-client-serdes.adoc`) | Not checked in code | This file follows the reference page: do not rely on auto-registration for JSON Schema with Apicurio serializers. |
| Apicurio HA example for Kafka | Uses `kafka.strimzi.io/v1beta2`, Kafka 3.5.0 and a `zookeeper` section (`assembly-registry-high-availability.adoc`, "Configuring KafkaSQL storage for high availability") | Strimzi 1.3.1 serves only `v1` for `KafkaTopic` and `KafkaUser` (`043-Crd-kafkatopic.yaml`, `044-Crd-kafkauser.yaml`), and Kafka 4.x has no ZooKeeper ([[01 - How Kafka Works]]) | Do not copy the Kafka part of that example; use worked example 6. |

> [!warning] `?force=true` bypasses every check in 8.4.1
> The docs say `force` cannot get a schema past the format's own rules. The code skips them all. See the first row above.

## Checklist

- [ ] Every topic with structured data has a value subject (and a key subject if keys are structured) in one registry that all producers, consumers and Connect workers use.
- [ ] The global compatibility mode is set deliberately: `BACKWARD_TRANSITIVE` or `FULL_TRANSITIVE` for long-retention topics, and on Apicurio a global `COMPATIBILITY` rule exists at all.
- [ ] Protobuf subjects use a backward-transitive mode, and removed fields are `reserved` by number and name.
- [ ] JSON Schemas set `"additionalProperties": false`, or the subject uses `LENIENT` on purpose.
- [ ] Applications register schemas from CI with `auto.register.schemas=false`; source connectors that auto-register run under a transitive mode.
- [ ] The naming strategy is set explicitly on clients, or you have confirmed that no subject associations exist.
- [ ] Confluent: `_schemas` is 1 partition, compacted, RF 3, `min.insync.replicas=2`; it is backed up as raw bytes.
- [ ] Confluent: at least two nodes, `host.name` reachable between pods, unique `schema.registry.group.id` and `kafkastore.topic` per registry.
- [ ] Apicurio: storage is PostgreSQL with HA or KafkaSQL with RF 3, never in-memory H2; journal topics use `delete` with infinite retention; no fixed consumer group.
- [ ] Registry writes are restricted to people and pipelines that should register schemas, because `?force=true`, deletes and mode changes bypass checks.
- [ ] Hard deletes are not used in production.
- [ ] Licences are recorded: Confluent server and the Protobuf and JSON Schema converters are Confluent Community License; Apicurio is Apache 2.0.
- [ ] If headers carry schema IDs, every replication and transform step keeps headers.

## Sources

Confluent Schema Registry, the GitHub repository `confluentinc/schema-registry` at tag `v8.4.1`:

- `README.md` ("License"), `LICENSE`, `LICENSE-ConfluentCommunity`, and the `LICENSE` file in each module; `pom.xml` (Avro 1.12.1); `protobuf-serializer/pom.xml`, `json-schema-serializer/pom.xml`.
- `client/src/main/java/io/confluent/kafka/schemaregistry/CompatibilityChecker.java`, `CompatibilityLevel.java`, `CompatibilityPolicy.java`, `ParsedSchema.java`, `avro/AvroSchema.java`.
- `protobuf-provider/.../protobuf/diff/SchemaDiff.java`, `FieldSchemaDiff.java`, `MessageSchemaDiff.java`, `Difference.java`.
- `json-schema-provider/.../json/diff/SchemaDiff.java`, `Difference.java`; `json/JsonSchema.java`.
- `core/.../storage/KafkaSchemaRegistry.java`, `AbstractSchemaRegistry.java`, `KafkaStore.java`, `KafkaStoreReaderThread.java`; `core/.../rest/SchemaRegistryConfig.java`; `core/.../rest/exceptions/Errors.java`; `core/.../rest/resources/SubjectVersionsResource.java`.
- `schema-serializer/.../AbstractKafkaSchemaSerDeConfig.java`, `schema/id/SchemaId.java`, `HeaderSchemaIdSerializer.java`, `DualSchemaIdDeserializer.java`, `subject/*.java`.

Confluent documentation, Confluent Platform 8.4 pages under `https://docs.confluent.io/platform/current/schema-registry/`, all read 2026-12-10:

- `fundamentals/schema-evolution.html` (last updated Nov 09, 2026): modes, per-format tables, JSON policies, LOGICAL policy, upgrade order.
- `fundamentals/serdes-develop/index.html`: naming strategies, auto-registration settings, wire formats.
- `fundamentals/index.html`: concepts, single primary, ID allocation, Kafka backend.
- `installation/deployment.html` (Oct 13, 2026): hardware, primary election, storage settings, backup.
- `installation/config.html` (Jul 14, 2026): configuration reference.
- `develop/api.html` (Nov 20, 2026): API reference and error codes.
- `schema-deletion-guidelines.html` (Nov 10, 2026): soft and hard delete.
- `security/index.html` (Oct 13, 2026): governance, ACLs for `_schemas`.
- `connect.html` (Oct 13, 2026): converter properties.

Apicurio Registry, the GitHub repository `Apicurio/apicurio-registry` at tag `3.4.0`:

- `LICENSE`, `pom.xml` (licence element, Avro 1.12.2).
- Docs in `docs/modules/ROOT/pages/getting-started/`: `assembly-registry-compatibility-modes.adoc`, `assembly-rule-reference.adoc`, `assembly-intro-to-registry-rules.adoc`, `assembly-confluent-schema-registry-compatibility.adoc`, `assembly-using-kafka-client-serdes.adoc`, `assembly-configuring-kafka-client-serdes.adoc`, `assembly-registry-high-availability.adoc`, `assembly-migrating-registry-v2-v3.adoc`, `assembly-deploying-registry-secured-kafka.adoc`, `assembly-installing-registry-storage-openshift.adoc`; `docs/modules/ROOT/partials/getting-started/ref-registry-all-configs.adoc`.
- Code: `schema-util/common/.../AbstractCompatibilityChecker.java`, `schema-util/avro/.../AvroCompatibilityChecker.java`, `schema-util/protobuf/.../ProtobufCompatibilityChecker.java` and `protobuf/ProtobufCompatibilityCheckerLibrary.java`, `serdes/generic/serde-common/.../BaseSerde.java`, `Default4ByteIdHandler.java`, `strategy/TopicIdStrategy.java`, `serdes/generic/serde-common-protobuf/.../ProtobufSerializer.java`, `app/src/main/resources/application.properties`, `app/.../storage/impl/kafkasql/KafkaSqlConfiguration.java`, `operator/model/.../spec/StorageSpec.java`, `KafkaSqlSpec.java`.

Other:

- Apache Avro `lang/java/avro/src/main/java/org/apache/avro/SchemaCompatibility.java` at tag `release-1.12.1`, fetched 2026-12-10 from the Apache Avro GitHub repository into the work folder.
- Apache Kafka 4.3.2: `clients/src/main/java/org/apache/kafka/common/utils/ByteUtils.java` (zigzag varint).
- Strimzi 1.3.1: `packaging/install/cluster-operator/043-Crd-kafkatopic.yaml`, `044-Crd-kafkauser.yaml`.

## Self-check questions

1. A record's value starts with the bytes `00 00 00 01 0c`. What do they tell you, and what does a consumer do next?
2. A subject has versions 1, 2 and 3 under `BACKWARD`. Which versions is a new version 4 checked against, and what changes if the mode is `BACKWARD_TRANSITIVE`?
3. Why is `BACKWARD` the default in Confluent Schema Registry, and in which order do you upgrade producers and consumers under it?
4. You add an optional property to a JSON Schema that has no `additionalProperties` keyword. Confluent rejects it under the default settings. Why, and what are the two documented fixes?
5. A Protobuf change renames a field and changes it from `int32` to `int64`, keeping its number. What do Confluent 8.4.1 and Apicurio 3.4.0 each say under `BACKWARD`?
6. You install Apicurio with the operator and no extra settings. Name two things that make this unsuitable for production.
7. Registrations succeed on one Confluent registry pod and fail with error 50003 on another. What is the most likely cause?
8. Which parts of Confluent Schema Registry are under the Confluent Community License, and what does that licence forbid?

> [!success]- Answers
> 1. `00` is the magic byte for the payload-prefix format and `00 00 00 01` is schema ID 1. The next byte (`0c`) starts the encoded data (for Protobuf, the message indexes). The consumer fetches schema 1 from the registry with `GET /schemas/ids/1` unless it is cached, then decodes the rest.
> 2. Under `BACKWARD`, only against version 3, the latest non-deleted version. Under `BACKWARD_TRANSITIVE`, against versions 1, 2 and 3. Soft-deleted versions are skipped in both cases.
> 3. Because it lets consumers with the newest schema read everything still in the topic, so they can rewind to the start. Upgrade consumers first, then producers.
> 4. With an open content model the old schema allowed any value under that property name, so narrowing it to a type means old records might fail; the `STRICT` policy treats this as backward incompatible. Fixes: close the model with `"additionalProperties": false`, or set the subject's `compatibilityPolicy` to `LENIENT`.
> 5. Confluent accepts both: field names are not on the wire and `int32` and `int64` are in the same wire group. Apicurio rejects both: it flags renames and any field type change.
> 6. Storage defaults to in-memory H2, so all schemas are lost on restart; and no compatibility rule is configured, so any change is accepted. (Authentication is also off by default.)
> 7. The pod forwarding the write cannot reach the primary at the primary's `host.name` and port, for example because `host.name` is a name only resolvable on the primary itself.
> 8. The server (`core`), the Protobuf and JSON Schema providers and converters, and a few other modules. It forbids using the software to offer a competing software-, platform- or infrastructure-as-a-service ("Excluded Purpose"). The clients, serializers and the Avro converter are Apache 2.0.

**Next:** [[17 - Replication Between Clusters]]
