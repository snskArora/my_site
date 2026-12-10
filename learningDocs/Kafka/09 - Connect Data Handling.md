#kafka #connect

# Connect Data Handling

> [!abstract] What you will learn
> - The Connect data model (schemas, structs, logical types, schemaless data, tombstones) and exactly where in the source and sink pipelines converters, header converters, transforms and predicates run.
> - Every converter that ships with Kafka 4.3.2 and its settings, what the JSON envelope looks like with `schemas.enable=true`, and why a converter set on a connector ignores the worker's converter settings.
> - How the Confluent and Apicurio Avro and Protobuf converters use a schema registry, which settings matter, and which licence each one carries.
> - All 16 built-in single message transforms and 3 predicates with their exact settings and defaults, the order they run in, and what happens when a transform returns null or meets a tombstone.
> - Every `errors.*` setting with its default, which pipeline stages it covers and which it does not, how retries back off, and how dead letter queue topics and their headers work.
> - How config providers (file, directory, environment) resolve `${provider:path:key}` placeholders, when that happens, and the places where secrets can still leak: REST API, config topic, logs, status and DLQ.
> - Where the 4.3 documentation and the 4.3.2 code disagree on logging, retry jitter and provider defaults.

## Summary

Kafka stores keys, values and header values as plain bytes. Connectors do not work with bytes. A source connector hands Connect records whose key and value are in Connect's own data model: a schema (a description of the type, for example "a struct with a 64-bit integer `id` and an optional string `status`") plus a value that matches it. A sink connector receives records in that same model. A converter is the plugin that translates between the model and bytes, once for the key and once for the value. A header converter does the same for each header. Because converters are separate from connectors, any connector can read or write any format: JSON (JavaScript Object Notation, a plain-text data format), Avro or Protobuf (two compact binary formats that need a schema to read), plain strings or raw bytes.

Between the connector and the converter sits the transform chain. A single message transform (SMT) changes one record at a time: renames a field, masks a value, moves a field into a header, changes the destination topic, or drops the record. A predicate makes a transform conditional. Transforms are for light, stateless edits. Anything that needs joins, lookups or state belongs in stream processing ([[18 - Stream Processing]]).

The order differs by direction. A source task runs the connector's `poll()`, then transforms, then converters, then produces. A sink task consumes bytes, runs converters, then transforms, then hands the record to the connector's `put()`. So on the source side a transform sees the connector's records before they become bytes, and on the sink side it sees what the converter decoded.

Bad records are the commonest Connect incident. By default Connect fails fast: the first record a converter or transform cannot handle fails the task, and nothing moves until someone fixes the cause and restarts it. The `errors.*` connector settings change that. They can retry, skip and log bad records, and for sink connectors write the original bytes to a dead letter queue (DLQ), a Kafka topic that collects records that could not be processed. They only cover the converter and transform stages, plus a few narrow cases. They do not cover a sink connector's own write failures unless the connector reports them, and they do not cover the source connector's own reads.

Secrets do not belong in connector configurations, because Connect stores those as plain JSON in the config topic and returns them from its REST API (an interface of plain HTTP requests). Config providers replace `${provider:path:key}` placeholders with values read from files, directories or environment variables when a connector or task starts, so only the placeholder is stored. On Strimzi the usual pattern is to mount a Kubernetes Secret into the Connect pods and read it with the directory or file provider. Placeholders reduce exposure but do not remove it, and this file lists the remaining leak paths.

This file builds on the architecture and vocabulary in [[08 - Connect Architecture]]. Offsets and delivery guarantees, including what skipped records mean for them, are deepened in [[10 - Connect Delivery Guarantees]]. Installing converter plugins, worker settings and REST security are in [[11 - Running Connect]]. The schema registry itself (subjects, compatibility, wire format, operations) is in [[16 - Schemas and Schema Registry]]; this file covers only how converters use it.

## Vocabulary used in this file

This file uses the Kafka glossary in [[01 - How Kafka Works]] (record, topic, partition, offset, consumer group, producer) and the Connect glossary in [[08 - Connect Architecture]] (worker, connector, task, plugin, converter, header converter, transform (SMT), predicate, config provider, source offset, sink offset, config topic, status topic, sink consumer group) with exactly those meanings. The terms below are added here.

| Term | Meaning in this series | Deeper in |
|---|---|---|
| Connect data model | The in-memory types Connect passes between connectors, transforms and converters: a `Schema` plus a value. Defined in `connect/api`, package `org.apache.kafka.connect.data`. | this file |
| Schema (Connect) | A description of one value: its type, whether it is optional, an optional name, version, doc, parameters and default. Not the same thing as a registry schema, although converters translate one into the other. | this file, [[16 - Schemas and Schema Registry]] |
| Struct | A Connect value with named, typed fields, described by a `STRUCT` schema. The usual shape of a database row or event. | this file |
| Logical type | A named schema that gives a primitive type a richer meaning, for example `Decimal` stored as bytes or `Timestamp` stored as a 64-bit integer. | this file |
| Schemaless data | A value with no Connect schema (schema `null`), for example a Java `Map` produced by the JSON converter with `schemas.enable=false`. | this file |
| Tombstone | A record whose value is null. On a compacted topic it means "delete this key" ([[04 - Storage and Retention]]). | this file |
| JSON envelope | The `{"schema": ..., "payload": ...}` wrapper the JSON converter writes when `schemas.enable=true`. | this file |
| Schema registry | A separate service that stores schemas and gives each one an ID, so records carry an ID instead of the whole schema. Confluent Schema Registry and Apicurio Registry are the two in this series. | [[16 - Schemas and Schema Registry]] |
| Transform chain | The ordered list of transforms named in a connector's `transforms` setting. | this file |
| Error tolerance | The `errors.tolerance` setting: `none` fails the task on the first error, `all` skips the bad record and carries on. | this file |
| Dead letter queue (DLQ) | A Kafka topic, named by `errors.deadletterqueue.topic.name`, that receives the original bytes of sink records that failed in a converter, a transform or (if the connector reports it) the connector itself. | this file |
| Errant record reporter | The API a sink task can call to report a single record it could not write, so the record goes to the DLQ or the log instead of failing the task. | this file |
| Placeholder (config variable) | A `${provider:path:key}` or `${provider:key}` reference in a configuration value that a config provider replaces at runtime. | this file |

## Where data handling happens in the pipeline

### Source pipeline

```mermaid
flowchart LR
  P["task.poll(): SourceRecord in Connect data model"] --> T["transform chain (each step: predicate, then transform)"]
  T -- "null: record dropped, source offset still committed" --> X["dropped"]
  T --> H["header converter: each header"]
  H --> K["key converter"]
  K --> V["value converter"]
  V --> PR["producer.send(bytes)"]
  PR --> KT["Kafka topic"]
```

The code order is in `AbstractWorkerSourceTask.sendRecords` and `convertTransformedRecord` (4.3.2): `transformationChain.apply`, then the header converter for all headers, then `keyConverter.fromConnectData`, then `valueConverter.fromConnectData`. The converters receive the transformed record, so the topic they see (which registry-based converters use to name subjects) is the topic after any routing transform.

### Sink pipeline

```mermaid
flowchart LR
  KT["Kafka topic"] --> C["task consumer poll: bytes"]
  C --> K["key converter"]
  K --> V["value converter"]
  V --> H["header converter: each header"]
  H --> T["transform chain"]
  T -- "null: record dropped, offset still advances" --> X["dropped"]
  T --> PUT["task.put(records)"]
```

The code order is in `WorkerSinkTask.convertAndTransformRecord`: key converter, value converter, header converter, then the transform chain. The converters see the original topic; transforms see decoded records.

### What runs where

| Stage | Source task | Sink task | Covered by `errors.*` |
|---|---|---|---|
| Connector reads the outside system (`poll()`) | 1st | n/a | No |
| Consumer reads Kafka | n/a | 1st | No |
| Key, value, header converters | After transforms | Before transforms | Yes |
| Transforms and their predicates | Before converters | After converters | Yes |
| Producer send to Kafka | Last | n/a (DLQ only) | Tolerance only, see [Error handling](#error-handling) |
| Connector writes the outside system (`put()`, `flush()`) | n/a | Last | Only records the connector reports through the errant record reporter |

## The Connect data model

Connect's types live in `connect/api/src/main/java/org/apache/kafka/connect/data/`. The connector developer guide introduces them as the `Schema` and `Struct` classes ("Working with Schemas", `connector-development-guide.md`).

### Schema types

| Connect type | Java value | Notes |
|---|---|---|
| `INT8`, `INT16`, `INT32`, `INT64` | `Byte`, `Short`, `Integer`, `Long` | Signed. The `Schema.Type` javadoc notes that unsigned sources need the next wider type, or `Decimal` for unsigned 64-bit. |
| `FLOAT32`, `FLOAT64` | `Float`, `Double` | |
| `BOOLEAN` | `Boolean` | |
| `STRING` | `String` | |
| `BYTES` | `byte[]` or `ByteBuffer` | |
| `ARRAY` | `List` | One value schema for all elements. |
| `MAP` | `Map` | A key schema and a value schema. |
| `STRUCT` | `Struct` | Ordered, named fields, each with its own schema. |

Every schema also has: `optional` (whether null is allowed), an optional `name`, `version`, `doc`, a `parameters` map, and an optional `default` value.

### Logical types

| Logical type (schema name) | Stored as | Java value | Parameter |
|---|---|---|---|
| `org.apache.kafka.connect.data.Decimal` | `BYTES` (two's-complement unscaled value) | `BigDecimal` | `scale` |
| `org.apache.kafka.connect.data.Date` | `INT32` (days since 1970-01-01) | `java.util.Date` | |
| `org.apache.kafka.connect.data.Time` | `INT32` (milliseconds since midnight) | `java.util.Date` | |
| `org.apache.kafka.connect.data.Timestamp` | `INT64` (milliseconds since the Unix epoch) | `java.util.Date` | |

All four set schema version 1 (`Decimal.java`, `Date.java`, `Time.java`, `Timestamp.java`). Connectors define more logical types of their own by naming schemas; Debezium does this for microsecond timestamps and other database types ([[12 - Change Data Capture with Debezium]]). A converter that does not know a logical name treats the value as its underlying type.

### With schema or schemaless

A record's key or value either has a schema or does not.

- **With a schema**, a struct value is a `Struct` and every field has a declared type. Transforms work on the struct and must build a new schema when they change its shape. Sinks that create tables or columnar files (JDBC sink, S3 sink with Parquet or Avro output) need this.
- **Schemaless**, the schema is `null` and the value is a plain Java `Map`, `List`, `String`, number or boolean. The JSON converter with `schemas.enable=false` produces this on the sink side. Many transforms support both modes, but some sink output formats refuse schemaless data ([[13 - The S3 Sink in Depth]]).

The connector developer guide states the duty of sinks clearly: "When the schema does not match ... sink connectors should throw an exception to indicate this error to the system" ("Working with Schemas"). That exception is thrown in `put()`, which `errors.tolerance` does not cover (see below).

### Tombstones

A tombstone has a null value. Converters pass it through: the JSON converter returns `SchemaAndValue.NULL` for null bytes, and the Confluent Avro converter does the same. Transforms differ in how they treat a null value; see [Transforms and tombstones](#transforms-and-tombstones). Dropping tombstones is common in sink pipelines and fatal for compacted topics that rely on them for deletes, so do it deliberately.

## Converters

### Where converters are configured

| Setting | Where | Default | Notes |
|---|---|---|---|
| `key.converter` | Worker, optionally per connector | None in Kafka (required); Strimzi sets `org.apache.kafka.connect.json.JsonConverter` (`KafkaConnectConfiguration.java`) | |
| `value.converter` | Worker, optionally per connector | Same | |
| `header.converter` | Worker, optionally per connector | `org.apache.kafka.connect.storage.SimpleHeaderConverter` | |
| `key.converter.plugin.version`, `value.converter.plugin.version`, `header.converter.plugin.version` | Worker or connector | Unset (latest installed) | Picks one version when several versions of a converter plugin are installed. |
| `<prefix>.<setting>` | Same place as the class | | For example `value.converter.schemas.enable`. Everything after the prefix is passed to the converter. |

The user guide calls the connector-level settings "(optional) Override the default key converter set by the worker" ("Configuring Connectors", `user-guide.md`).

The override is all or nothing. The worker builds a connector's converter from the connector configuration only if the connector sets the class (`value.converter` itself). It then passes the converter only the connector's `value.converter.*` settings. If the connector does not set the class, the worker's converter and the worker's `value.converter.*` settings are used, and any `value.converter.*` settings in the connector configuration are ignored (`Plugins.newConverter` checks `config.originals().containsKey(classPropertyName)`; `Worker.java` falls back to the worker config). Confluent's documentation describes the same rule for its converters: Connect "first looks for converter configuration properties in the connector configuration. If none are found there, properties in the Connect worker configuration are used", so "you must always include both the converter and the Schema Registry URL" (docs.confluent.io, "Using Kafka Connect with Schema Registry", Confluent Platform 8.4, read 2026-12-10).

> [!warning] Setting only `value.converter.schemas.enable` on a connector does nothing
> If the connector configuration has `value.converter.schemas.enable=false` but no `value.converter`, the worker's converter and settings are used. Always set the converter class together with its settings. The worker logs which one it used: `Set up the value converter class ... for task orders-to-s3-0 using the connector config` or `... using the worker config` (`Worker.java`).

The converter is also told whether it handles keys or values (the `converter.type` setting, `ConverterConfig.java`), which matters for registry converters because keys and values get different subjects.

### Built-in converters (Kafka 4.3.2)

All of these ship with Kafka and are Apache-licensed. Each also works as a header converter.

| Class | Converts | Settings (default) | Sink side gives | Typical use |
|---|---|---|---|---|
| `org.apache.kafka.connect.json.JsonConverter` | Connect data to JSON text and back | `schemas.enable` (true), `schemas.cache.size` (1000), `schema.content` (null), `decimal.format` (`BASE64`), `replace.null.with.default` (true) | Struct with schema, or schemaless `Map` | Strimzi's default; development; sinks reading JSON written by other apps |
| `org.apache.kafka.connect.storage.StringConverter` | Any value to its `toString()` text; text to an optional string | `converter.encoding` (`UTF-8`) | Optional `STRING` | Keys that are plain IDs; text topics |
| `org.apache.kafka.connect.converters.ByteArrayConverter` | Pass-through of `byte[]` or `ByteBuffer` | None | Optional `BYTES` | Copying bytes unchanged (MirrorMaker 2, archiving raw records) |
| `org.apache.kafka.connect.converters.IntegerConverter`, `LongConverter`, `ShortConverter`, `FloatConverter`, `DoubleConverter` | One number in Kafka's standard serializer format | None beyond `converter.type` | The matching number type | Numeric keys written by Java producers |
| `org.apache.kafka.connect.converters.BooleanConverter` | One boolean | None beyond `converter.type` | `BOOLEAN` | Rare |

Sources: `JsonConverterConfig.java`, `StringConverterConfig.java`, `ByteArrayConverter.java`, `NumberConverter.java` and subclasses, `BooleanConverter.java`.

Two traps from the code:

- `StringConverter.fromConnectData` calls `value.toString()`. A `Struct` becomes text like `Struct{id=42,status=PAID}`, which no reader can parse back. Use it only when the value really is a string.
- `ByteArrayConverter` refuses anything that is not bytes: "Invalid schema type for ByteArrayConverter" or "ByteArrayConverter is not compatible with objects of type ...". A source connector that emits structs cannot use it.

### The JSON converter in depth

| Setting | Default | What it does | When to change | Risk |
|---|---|---|---|---|
| `schemas.enable` | `true` | "Include schemas within each of the serialized values and keys." On the sink side, also requires every message to be an envelope. | `false` when other applications write plain JSON, or when sinks do not need schemas and size matters | Turning it off on a source loses types downstream; mismatching it with the data fails every record |
| `schemas.cache.size` | 1000 | "The maximum number of schemas that can be cached in this converter instance." | Raise if one task sees more than 1000 distinct schemas | Memory, per converter instance |
| `schema.content` | null | "When set, this is used as the schema for all messages, and the schemas within each of the message will be ignored." Applies only with `schemas.enable=true` and "exclusively affects the sink connector". | Sinks that read plain JSON but need a schema (for example to write Parquet) | Every message must fit the one schema |
| `decimal.format` | `BASE64` | Writes `Decimal` values as base64 text of the unscaled bytes, or with `NUMERIC` as JSON numbers. | `NUMERIC` when humans or non-Connect consumers read the JSON | Readers that expect one form fail on the other |
| `replace.null.with.default` | `true` | When a field with a default value is null, write the default instead of null. | `false` if null must stay null (for example to tell "unset" from "default") | Silent change of meaning |

Descriptions are from `JsonConverterConfig.java`, which generates the reference documentation.

The envelope. With `schemas.enable=true` each key and each value is written as an object with exactly two fields. For a struct with an integer, an optional string, a decimal and a timestamp, the converter writes (one line in Kafka, wrapped here for reading):

```json
{"schema":{"type":"struct","fields":[
   {"type":"int64","optional":false,"field":"id"},
   {"type":"string","optional":true,"field":"status"},
   {"type":"bytes","optional":false,"name":"org.apache.kafka.connect.data.Decimal","version":1,"parameters":{"scale":"2"},"field":"amount"},
   {"type":"int64","optional":false,"name":"org.apache.kafka.connect.data.Timestamp","version":1,"field":"created_at"}],
  "optional":false,"name":"orders.Order"},
 "payload":{"id":42,"status":"PAID","amount":"BOI=","created_at":1796860800000}}
```

The field names and type names (`int8` to `int64`, `float`, `double`, `boolean`, `string`, `bytes`, `array` with `items`, `map` with `keys` and `values`, `struct` with `fields`) are from `JsonSchema.java` and `JsonConverter.asJsonSchema`. `"amount":"BOI="` is 12.50 at scale 2: the unscaled value 1250 is the bytes `0x04 0xE2`, base64-encoded, because `decimal.format` defaults to `BASE64`. With `schemas.enable=false` the same record is just the payload object.

What the sink side does with each combination (`JsonConverter.toConnectData`):

| Bytes in the topic | `schemas.enable=true` | `schemas.enable=false` |
|---|---|---|
| Envelope written by a JSON converter with schemas | Struct with the full schema | The whole envelope becomes a schemaless `Map` with keys `schema` and `payload` (almost never what you want) |
| Plain JSON object from another application | Fails: `JsonConverter with schemas.enable requires "schema" and "payload" fields and may not contain additional fields. If you are trying to deserialize plain JSON data, set schemas.enable=false in your converter configuration.` | Schemaless `Map`; integers become `INT64`, decimals `FLOAT64`, objects `MAP` |
| Not JSON at all (Avro bytes, a string without quotes) | `Converting byte[] to Kafka Connect data failed due to serialization error` | Same |
| Null (tombstone) | Null value | Null value |
| Plain JSON with `schema.content` set | Parsed with the configured schema | `schema.content` ignored |

### Registry-based converters: Avro, Protobuf and JSON Schema

Avro and Protobuf are binary formats: the bytes carry no field names, so a reader needs the writer's schema. Registry converters solve that by storing the schema in a schema registry and putting a small schema ID in each record. On the source side the converter turns the Connect schema into an Avro or Protobuf schema, registers or looks it up, and writes the ID plus the binary data. On the sink side it reads the ID, fetches the schema (cached after the first time) and decodes into a Connect `Struct`. How IDs are placed in the bytes or headers, subject naming and compatibility rules are covered in [[16 - Schemas and Schema Registry]].

None of these converters ships with Kafka or with Strimzi's Kafka image. You add them as plugins to the Connect image ([[11 - Running Connect]]). Licences, from each repository's `LICENSE` file at the pinned tag:

| Converter class | Project and module (tag) | Licence |
|---|---|---|
| `io.confluent.connect.avro.AvroConverter` | Confluent `schema-registry`, `avro-converter` and `avro-data` (v8.4.1) | Apache License 2.0 |
| `io.confluent.connect.protobuf.ProtobufConverter` | Confluent `schema-registry`, `protobuf-converter`; depends on `protobuf-provider` (v8.4.1) | Confluent Community License 1.0 |
| `io.confluent.connect.json.JsonSchemaConverter` | Confluent `schema-registry`, `json-schema-converter`; depends on `json-schema-provider` (v8.4.1) | Confluent Community License 1.0 |
| `io.apicurio.registry.utils.converter.AvroConverter` | Apicurio Registry, `apicurio-registry-utils-converter` (3.4.0) | Apache License 2.0 |
| `io.apicurio.registry.utils.converter.ProtobufConverter` | Same module (3.4.0) | Apache License 2.0 |
| `io.apicurio.registry.utils.converter.ExtJsonConverter` | Same module (3.4.0); the Apicurio docs call it the JSON Schema converter | Apache License 2.0 |

The Confluent repository's root `LICENSE` says: "The project is licensed under the Confluent Community License, except some modules such as the client-* and avro-* libs, which are licensed under the Apache 2.0 license." The Confluent Community License allows use, modification and redistribution, but not for an "Excluded Purpose", defined as "making available any software-as-a-service, platform-as-a-service, infrastructure-as-a-service or other similar online service that competes with Confluent products or services that provide the Software" (`LICENSE-ConfluentCommunity`, section 1.1). Running the Protobuf converter inside your own data platform is not that, but have your legal team confirm it for your case.

#### Confluent converters: settings that matter

All three Confluent converters share the serializer settings in `AbstractKafkaSchemaSerDeConfig.java` (v8.4.1). Set them with the converter prefix, for example `value.converter.schema.registry.url`.

| Setting | Default | What it does (code doc) | Connect advice |
|---|---|---|---|
| `schema.registry.url` | None (required) | "Comma-separated list of URLs for schema registry instances" | Always set, with the converter class, at the same level |
| `auto.register.schemas` | `true` | "Specify if the Serializer should attempt to register the Schema with Schema Registry" | Source connectors register a new schema version whenever the source table changes. Set `false` where schemas are governed centrally ([[16 - Schemas and Schema Registry]]) |
| `use.latest.version` | `false` | "Specify if the Serializer should use the latest subject version for serialization" | Used with `auto.register.schemas=false`; the Confluent page says it "Only applies when `auto.register.schemas` is set to `false`" |
| `latest.compatibility.strict` | `true` | "Whether to check for backward compatibility between the latest subject version and the Schema of the object to be serialized" | The Confluent page says relaxing it "may be useful, for example, when implementing Kafka Connect converters" |
| `key.subject.name.strategy`, `value.subject.name.strategy` | `io.confluent.kafka.serializers.subject.AssociatedNameStrategy` | Subject naming; the doc says "By default, <topic>-key is used as subject" (or `-value`) | Owned by [[16 - Schemas and Schema Registry]] |
| `basic.auth.credentials.source` | `URL` | "The supported values are URL, USER_INFO and SASL_INHERIT" | `USER_INFO` with `basic.auth.user.info` from a config provider |
| `basic.auth.user.info` | empty | `{username}:{password}`; declared as a password type, so masked in logged config | Use a placeholder, never a literal |
| `max.schemas.per.subject` | 1000 | "Maximum number of schemas to create or cache locally." | Keep |

Avro-specific settings (`AvroDataConfig.java`, `AbstractDataConfig.java`):

| Setting | Default | What it does |
|---|---|---|
| `connect.meta.data` | `true` | Adds Connect metadata (such as the Connect schema name and version) to the generated Avro schema |
| `enhanced.avro.schema.support` | `false` | Preserves enum symbols and package names |
| `scrub.invalid.names` | `false` | Replaces characters that are not valid in Avro names |
| `schemas.cache.config` | 1000 | "Size of the converted schemas cache" |
| `ignore.default.for.nullables` | `false` | "Whether to ignore the default for nullable fields when the value is null" |

Protobuf-specific settings with defaults (`ProtobufDataConfig.java`): `enhanced.protobuf.schema.support` (false), `scrub.invalid.names` (false), `int.for.enums` (false), `optional.for.nullables` (false), `wrapper.for.nullables` (false), `wrapper.for.raw.primitives` (true), `generate.struct.for.nulls` (false), `generate.index.for.unions` (true), `flatten.unions` (false).

How Confluent converter failures are classified matters for `errors.*` (`AvroConverter.java`, `ProtobufConverter.java`, v8.4.1):

| Registry problem | Exception the converter throws | What Connect does with it |
|---|---|---|
| Registry call times out | `org.apache.kafka.connect.errors.RetriableException` | Retried within `errors.retry.timeout` |
| Connection refused or similar network error | `org.apache.kafka.common.errors.NetworkException` | Not retried by Connect (it is not the Connect retriable type). With `errors.tolerance=all`, the record is skipped |
| Authentication or authorization failure | Rethrown as is | Not retried; skipped under `errors.tolerance=all` |
| Bytes that are not in the registry format, or schema not found | `DataException` | Not retried; skipped under `errors.tolerance=all` |

> [!warning] `errors.tolerance=all` turns a registry outage into skipped records
> With tolerance `all`, a schema registry that refuses connections for longer than the retry window makes every converter call fail, and Connect skips each record instead of stopping. Sink records go to the DLQ (or are dropped if there is none); source records are dropped and their source offsets committed. This follows from the code paths above and `RetryWithToleranceOperator.java`. Alert on `total-records-skipped` and DLQ growth, and see [Recommended starting points](#recommended-starting-points).

#### Apicurio converters

The Apicurio converters wrap Apicurio's Kafka serializers (`SerdeBasedConverter.java`, 3.4.0). Their settings use the `apicurio.registry.` prefix after the converter prefix. The Apicurio docs show this Debezium example (`assembly-schema-lifecycle-best-practices.adoc`):

```properties
key.converter=io.apicurio.registry.utils.converter.AvroConverter
key.converter.apicurio.registry.url=http://MY-REGISTRY-URL/apis/registry/v3
key.converter.apicurio.registry.auto-register=true
value.converter=io.apicurio.registry.utils.converter.AvroConverter
value.converter.apicurio.registry.url=http://MY-REGISTRY-URL/apis/registry/v3
value.converter.apicurio.registry.auto-register=true
```

| Setting | Default (3.4.0 code) | Note |
|---|---|---|
| `apicurio.registry.url` | None | The docs: the converter uses the v3 API by default; use `/apis/registry/v2` for clients that need v2 |
| `apicurio.registry.auto-register` | `false` | Unlike Confluent's `true`. A source connector with no pre-registered schema fails until this is `true` or the schema exists |
| `apicurio.registry.headers.enabled` | `false` | Whether the schema identifier goes in record headers instead of the value bytes |
| `apicurio.registry.id-handler` | `io.apicurio.registry.serde.Default4ByteIdHandler` | How IDs are written; wire compatibility with Confluent clients is covered in [[16 - Schemas and Schema Registry]] |
| `apicurio.registry.auth.username`, `apicurio.registry.auth.password`, `apicurio.registry.auth.client.secret` | None | Use placeholders |

Sources: `SchemaResolverConfig.java`, `KafkaSerdeConfig.java`, `SerdeConfig.java` in `src/apicurio-registry` at 3.4.0.

> [!question] Verify against current documentation
> The 3.4.0 code also has `io.apicurio.registry.utils.converter.ProtobufConverter`, but the Apicurio documentation lists only "Kafka Connect converters for Apache Avro and JSON Schema" (`assembly-intro-to-the-registry.adoc`). Treat the Protobuf converter as undocumented and test it before relying on it.

### Choosing a converter

| Situation | Key converter | Value converter | Why |
|---|---|---|---|
| Debezium or JDBC source feeding S3 Parquet, with a registry available | Avro (registry) | Avro (registry) | Compact, typed, schema evolution checked by the registry ([[16 - Schemas and Schema Registry]]) |
| No registry, sink needs types | JSON, `schemas.enable=true` | Same | Self-describing but large (see worked example 1) |
| Sink reading plain JSON from applications | `StringConverter` or JSON with `schemas.enable=false` | JSON, `schemas.enable=false` (plus `schema.content` if the sink needs a schema) | Matches what producers wrote |
| Copy bytes unchanged | `ByteArrayConverter` | `ByteArrayConverter` | No decoding cost, no format assumptions |
| String or numeric IDs as keys | `StringConverter` or `LongConverter` | Any | Keys used for partitioning and compaction stay readable |

**Rule of thumb**: the converter of a sink must match whatever wrote the topic. Before creating a sink, read a few records with `kafka-console-consumer.sh` (with `--property print.headers=true`) to see whether they are JSON envelopes, plain JSON or binary.

## Header converters

Headers are key-value pairs attached to a record ([[01 - How Kafka Works]]). Connect converts each header value separately with the header converter. The default, `SimpleHeaderConverter`, "serializes header values as strings and that deserializes header values to the most appropriate numeric, boolean, array, or map representation. Schemas are not serialized, but are inferred upon deserialization when possible" (`SimpleHeaderConverter.java` class comment; the worker setting doc says the same). It has no settings.

The built-in converters in the table above also implement the header converter interface, so `header.converter=org.apache.kafka.connect.storage.StringConverter` keeps every header as a plain string, and `ByteArrayConverter` keeps raw bytes. Registry converters from Confluent implement only the record converter interface in v8.4.1 (`AvroConverter implements Converter`), so they cannot be header converters.

When it matters:

- A header written by an application as bytes that happen to look like a number or `true` is turned into that type by `SimpleHeaderConverter` on the sink side. Use `StringConverter` or `ByteArrayConverter` as the header converter if headers must stay exactly as written.
- A header that fails to convert fails the record at the `HEADER_CONVERTER` stage, which `errors.*` covers.
- On sinks, every header of every record is converted, even if the connector never reads headers. `DropHeaders` cannot help there, because transforms run after conversion on the sink side.

## Single message transforms

### Configuration syntax

From `user-guide.md` ("Transformations", "Predicates") and `ConnectorConfig.java`:

| Setting | Meaning |
|---|---|
| `transforms` | Comma-separated aliases, "specifying the order in which the transformations will be applied". Default empty. Duplicate aliases are rejected. |
| `transforms.<alias>.type` | Class of the transform. For transforms that work on keys or values, pick the `$Key` or `$Value` inner class. |
| `transforms.<alias>.<setting>` | The transform's own settings. |
| `transforms.<alias>.predicate` | Alias of a predicate; the transform runs only for records where the predicate is true. |
| `transforms.<alias>.negate` | `true` to run the transform only where the predicate is false. |
| `transforms.<alias>.plugin.version` | Optional version requirement when several versions of the plugin are installed. |
| `predicates` | Comma-separated predicate aliases. |
| `predicates.<alias>.type` | Class of the predicate. |
| `predicates.<alias>.<setting>` | The predicate's own settings. |
| `predicates.<alias>.plugin.version` | As for transforms. |

The docs' own example, which drops records for topic `foo` and extracts a key field for all topics except `bar`:

```properties
transforms=Filter,Extract
transforms.Filter.type=org.apache.kafka.connect.transforms.Filter
transforms.Filter.predicate=IsFoo
transforms.Extract.type=org.apache.kafka.connect.transforms.ExtractField$Key
transforms.Extract.field=other_field
transforms.Extract.predicate=IsBar
transforms.Extract.negate=true
predicates=IsFoo,IsBar
predicates.IsFoo.type=org.apache.kafka.connect.transforms.predicates.TopicNameMatches
predicates.IsFoo.pattern=foo
predicates.IsBar.type=org.apache.kafka.connect.transforms.predicates.TopicNameMatches
predicates.IsBar.pattern=bar
```

### Order, null and per-step behaviour

The chain runs in the order of the `transforms` list, one record at a time (`TransformationChain.apply`, 4.3.2):

1. For each step, if a predicate is configured, Connect evaluates it (`negate` XOR the predicate's result). If the result is false, the record passes to the next step unchanged.
2. Otherwise the transform's `apply(record)` runs and its result becomes the input of the next step.
3. If any step returns `null`, the chain stops at once and the record is dropped. Later transforms never see it.
4. Each step, predicate included, runs inside the error handler with stage `TRANSFORMATION`, so `errors.*` covers exceptions from both.

What a dropped record means for offsets:

| Direction | What happens to a record dropped by the chain (for example by `Filter`) | Source |
|---|---|---|
| Source | Not produced. Its source offset is still treated as done and committed with the next offset commit, so the record is not read again after a restart. | `AbstractWorkerSourceTask.sendRecords` calls `recordDropped`; `WorkerSourceTask.recordDropped` commits it |
| Sink | Not passed to `put()`. Its Kafka offset still counts as consumed and is committed with the batch. | `WorkerSinkTask.convertMessages` adds the offset before checking for null |

So filtering is a permanent decision, not a pause. The metrics show it: for sources `source-record-poll-total` (before transforms) minus `source-record-write-total`; for sinks `sink-record-read-total` minus `sink-record-send-total` ("records output from the transformations and sent/put to this task").

The `Transformation` interface sets three rules for anyone writing or choosing a transform (`Transformation.java` javadoc): return a record or `null` "corresponding to a map or filter operation"; "must not mutate objects reachable from the given record"; and "The implementation must be thread-safe."

### Built-in transforms reference

All classes are in `org.apache.kafka.connect.transforms`. Settings and defaults are from each class's `CONFIG_DEF`, which generates the reference page included in `user-guide.md` (`TransformationDoc.java`). "Key/Value" means the transform has `$Key` and `$Value` variants. "Both" in the schema column means it supports records with and without a schema.

| Transform | Key/Value | What it does | Settings: name (default) | Schema |
|---|---|---|---|---|
| `Cast` | Yes | Casts fields, or the whole key or value, to another primitive type. Binary can only be cast to string (base64). | `spec` (required): `field1:type,field2:type`, or a single type for the whole value; types `int8`, `int16`, `int32`, `int64`, `float32`, `float64`, `boolean`, `string`. `replace.null.with.default` (true) | Both |
| `DropHeaders` | No | Removes headers by name. | `headers` (required, list, no duplicates) | n/a |
| `ExtractField` | Yes | Replaces the key or value with one of its fields. "Any null values are passed through unmodified." | `field` (required). `field.syntax.version` (`V1`; `V2` allows nested paths like `a.b`, with backticks around names that contain dots). `replace.null.with.default` (true) | Both |
| `Filter` | No | Drops every record it is applied to. Intended for use with a predicate. | None | n/a |
| `Flatten` | Yes | Flattens nested structs or maps into top-level fields named by joining the path. Arrays are left as they are. | `delimiter` (`.`) | Both |
| `HeaderFrom` | Yes | Copies or moves fields from the key or value into headers. | `fields` (required, list), `headers` (required, list, same order as `fields`), `operation` (required: `move` or `copy`), `replace.null.with.default` (true) | Both |
| `HoistField` | Yes | Wraps the whole key or value in a struct (or map) with one field. | `field` (required) | Both |
| `InsertField` | Yes | Adds fields from record metadata or a static value. | `topic.field`, `partition.field`, `offset.field` (sink only), `timestamp.field`, `static.field`, `static.value` (all default null); suffix a field name with `!` to make it required or `?` to keep it optional (the default). `replace.null.with.default` (true) | Both |
| `InsertHeader` | No | Adds one header with a literal value to every record. | `header` (required), `value.literal` (required) | n/a |
| `MaskField` | Yes | Replaces fields with a "valid null value for the field type (i.e. 0, false, empty string, and so on)", or with a replacement. | `fields` (required, list), `replacement` (null; numeric or non-empty string), `replace.null.with.default` (true) | Both |
| `RegexRouter` | No | Changes the topic: if the regular expression matches the whole topic name, `replaceFirst` with the replacement gives the new topic. Otherwise the topic is unchanged. | `regex` (required), `replacement` (required) | n/a |
| `ReplaceField` | Yes | Keeps, drops or renames fields. | `exclude` (empty; "takes precedence over the fields to include"), `include` (empty), `renames` (empty; `old:new,...`), `replace.null.with.default` (true) | Both |
| `SetSchemaMetadata` | Yes | Sets the schema name, version or both. | `schema.name` (null), `schema.version` (null), `replace.null.with.default` (true) | With schema |
| `TimestampConverter` | Yes | Converts a timestamp field, or the whole value, between Unix epoch numbers, strings and Connect `Date`, `Time`, `Timestamp`. | `target.type` (required: `string`, `unix`, `Date`, `Time`, `Timestamp`), `field` (empty: the whole value), `format` (empty; a `SimpleDateFormat` pattern), `unix.precision` (`milliseconds`; also `seconds`, `microseconds`, `nanoseconds`; the doc warns of "precision loss" for sub-millisecond values), `replace.null.with.default` (true). Times are in UTC. | Both |
| `TimestampRouter` | No | Changes the topic to a format of the original topic and the record timestamp. "Mainly useful for sink connectors". | `topic.format` (`${topic}-${timestamp}`), `timestamp.format` (`yyyyMMdd`) | n/a |
| `ValueToKey` | No | Replaces the key with a struct (or map) of fields taken from the value. | `fields` (required, list), `replace.null.with.default` (true) | Both |

Notes from the code:

- **Nested field paths** (`field.syntax.version=V2`) are available only on `ExtractField` in 4.3.2 (`FieldSyntaxVersion.appendConfigTo` is called only there). Other transforms take top-level field names only.
- **`ReplaceField`** lost its old `whitelist` and `blacklist` settings in 4.0; use `include` and `exclude` (`upgrade.md`, "Notable changes in 4.0.0").
- **`TimestampRouter`** fails with `Timestamp missing on record` if a record has no timestamp.
- **`replace.null.with.default`** exists on most field transforms and on the JSON converter. Its default `true` means a null field with a schema default is silently turned into the default value.

### Transforms and tombstones

How each transform handles a record whose value is null, read from each `apply` method (4.3.2). This matters for sinks that consume compacted topics or Debezium output.

| Behaviour on a null value | Transforms |
|---|---|
| Passes the record through with a null value | `Cast`, `ExtractField`, `Flatten`, `InsertField`, `ReplaceField`, `TimestampConverter`, `SetSchemaMetadata` (value variants); the header and routing transforms `DropHeaders`, `InsertHeader`, `RegexRouter`, `TimestampRouter` do not read the value |
| Fails with `DataException` (for example "Only Map objects supported in absence of schema for [copying fields from value to key], found: null") | `ValueToKey`, `MaskField$Value`, `HeaderFrom$Value` (they call `Requirements.requireMap` or `requireStruct` on the value) |
| Turns the tombstone into a non-null record | `HoistField$Value` wraps the null into a struct or map with one field (`{"<field>": null}` when schemaless), so the record is no longer a tombstone |

Guard such transforms with the tombstone predicate and `negate=true`, as in worked example 3.

### Predicates

All in `org.apache.kafka.connect.transforms.predicates` (`user-guide.md`; settings from each `CONFIG_DEF`):

| Predicate | True when | Settings |
|---|---|---|
| `TopicNameMatches` | The record's topic matches the Java regular expression | `pattern` (required, non-empty, must be a valid regex). Uses a full match of the topic name. |
| `HasHeaderKey` | The record has at least one header with the name | `name` (required, non-empty) |
| `RecordIsTombstone` | The record's value is null | None |

Predicates see the record as it is at that step, after earlier transforms. A `TopicNameMatches` placed after a `RegexRouter` sees the new topic name.

### Transforms that change topics on sinks

On a sink, `RegexRouter` or `TimestampRouter` changes the topic that the connector sees, for example to choose a table or an S3 prefix. Since Kafka 3.6 a `SinkRecord` also keeps the original topic, partition and offset (`originalTopic()`, `originalKafkaPartition()`, `originalKafkaOffset()`), and the javadoc says these are what a connector should use when it reports offsets back through `preCommit` (`SinkRecord.java`). The javadoc warns that "sink connectors that do their own offset tracking will be incompatible with SMTs that mutate topic names" on older runtimes. Whether a given sink uses the original coordinates is a property of the connector; check it in its own docs ([[13 - The S3 Sink in Depth]], [[14 - Other Common Connectors]]) before routing topics on a sink.

### What not to do with transforms

**Rule of thumb**, from the interface contract above and the fact that transforms run on the task's single thread for every record:

- No calls to outside systems (databases, HTTP lookups) inside a transform. A slow call slows the whole task, and a failing one becomes a record error.
- No state across records (counting, deduplication, joins). Transforms see one record and are restarted with the task. Use stream processing ([[18 - Stream Processing]]).
- Keep chains short. Each step on a schema-ful record may build a new schema and a new `Struct`; measure throughput with and without the chain using the task metrics `sink-record-send-rate` or `source-record-write-rate`.
- Prefer configuring the connector itself when it can do the same job (for example Debezium's own options for event shape, [[12 - Change Data Capture with Debezium]]).

## Error handling

### What `errors.*` covers

The user guide: "By default, any error encountered during conversion or within transformations will cause the connector to fail. Each connector configuration can also enable tolerating such errors by skipping them ... These mechanisms also capture errors when a sink connector is processing the messages consumed from its Kafka topics" ("Error Reporting in Connect"). The code defines the stages in `Stage.java` and decides which exceptions are tolerable in `RetryWithToleranceOperator.java`:

| Stage (as shown in logs and DLQ headers) | Source | Sink | Retried | Tolerated by `errors.tolerance=all` | Goes to DLQ |
|---|---|---|---|---|---|
| `KEY_CONVERTER`, `VALUE_CONVERTER`, `HEADER_CONVERTER` | Yes | Yes | Only Connect `RetriableException` | Any exception | Sink only |
| `TRANSFORMATION` (transform or predicate) | Yes | Yes | Only Connect `RetriableException` | Any exception | Sink only |
| `KAFKA_PRODUCE` (the source producer fails to send a record) | Yes | n/a | No (the producer has its own retries) | Yes: the record is skipped and its source offset committed | No |
| `TASK_PUT` (the sink connector reports a record through the errant record reporter) | n/a | Yes | No | Yes | Yes |
| `TASK_POLL` (exception from a source connector's `poll()`) | Defined but not used | n/a | No | No: the task fails | No |
| Exception thrown from a sink connector's `put()` | n/a | Not covered | `RetriableException` from `put()` is handled separately (below) | No: the task fails | No |
| `KAFKA_CONSUME` | n/a | Defined but not used | No | No | No |
| Connector start, task start, offset commit, `flush()`, `preCommit()` | Not covered | Not covered | No | No | No |

Two consequences:

- A sink connector that throws on one bad row in `put()` fails the whole task even with `errors.tolerance=all`. Only connectors that call the errant record reporter get per-record handling for write errors. Check each sink connector's documentation for whether it uses the reporter ([[13 - The S3 Sink in Depth]], [[14 - Other Common Connectors]]).
- A sink connector that throws Connect's `RetriableException` from `put()` gets a different retry: the worker pauses all its partitions and hands the same batch to `put()` again on the next loop, with no time limit from `errors.retry.timeout` (`WorkerSinkTask.deliverMessages`). The connector's own settings decide how long that goes on.

### The settings

All are connector settings, defined in `ConnectorConfig.java` and `SinkConnectorConfig.java`, which generate the configuration reference.

| Setting | Applies to | Default | Meaning (reference doc) |
|---|---|---|---|
| `errors.retry.timeout` | Source and sink | `0` | "The maximum duration in milliseconds that a failed operation will be reattempted. The default is 0, which means no retries will be attempted. Use -1 for infinite retries." |
| `errors.retry.delay.max.ms` | Source and sink | `60000` | "The maximum duration in milliseconds between consecutive retry attempts. Jitter will be added to the delay once this limit is reached to prevent thundering herd issues." |
| `errors.tolerance` | Source and sink | `none` | "'none' is the default value and signals that any error will result in an immediate connector task failure; 'all' changes the behavior to skip over problematic records." |
| `errors.log.enable` | Source and sink | `false` | "If true, write each error and the details of the failed operation and problematic record to the Connect application log. This is 'false' by default, so that only errors that are not tolerated are reported." |
| `errors.log.include.messages` | Source and sink | `false` | "Whether to include in the log the Connect record that resulted in a failure. For sink records, the topic, partition, offset, and timestamp will be logged. For source records, the key and value (and their schemas), all headers, and the timestamp, Kafka topic, Kafka partition, source partition, and source offset will be logged." |
| `errors.deadletterqueue.topic.name` | Sink only | empty (no DLQ) | "The name of the topic to be used as the dead letter queue (DLQ) for messages that result in an error when processed by this sink connector, or its transformations or converters." |
| `errors.deadletterqueue.topic.replication.factor` | Sink only | `3` | "Replication factor used to create the dead letter queue topic when it doesn't already exist." |
| `errors.deadletterqueue.context.headers.enable` | Sink only | `false` | "If true, add headers containing error context to the messages written to the dead letter queue." Header names start with `__connect.errors.` |

Setting DLQ options on a source connector has no effect: source connectors have no DLQ in Connect.

> [!warning] Two documentation pages disagree on what error logging prints
> The user guide says `errors.log.enable=true` logs "each error and problem record's topic, partition, and offset" and that `errors.log.include.messages=true` adds "the problem record key, value, and headers". The configuration reference and the 4.3.2 code say otherwise for sinks: without `include.messages` only the stage and class are logged, and with it only topic, partition, offset and timestamp, never the key or value. For sources, `include.messages` logs the whole record, including values and headers. This file follows the configuration reference. See [Where documentation and code differ](#where-documentation-and-code-differ).

### Retries and backoff

Only exceptions of type `org.apache.kafka.connect.errors.RetriableException` are retried. Any other exception goes straight to the tolerance decision. The backoff (`RetryWithToleranceOperator.backoff`, 4.3.2) is:

- Wait 300 ms after the first failure, then double each time: 300, 600, 1200, 2400 ms and so on.
- Once the doubled delay would exceed `errors.retry.delay.max.ms`, each wait is a random value between 0 and `errors.retry.delay.max.ms`.
- No wait goes past the deadline `errors.retry.timeout` after the first attempt. When the deadline has passed, the last exception goes to the tolerance decision.

While a record is being retried, the task thread does nothing else. On a sink, the task does not poll its consumer during that time.

> [!warning] Long retries on sinks can exceed the consumer's poll interval
> **Rule of thumb**: keep `errors.retry.timeout` for sink connectors below the sink consumer's `max.poll.interval.ms` (default 300000 ms, [[03 - Consumers and Groups]]), unless you raise that too. The retry loop blocks the task thread that would otherwise call `poll()`, so a retry window longer than the poll interval can make the consumer leave its group and trigger a rebalance of the sink consumer group. Test it by pointing a test sink at an unreachable registry with a retriable timeout and watching the group with `kafka-consumer-groups.sh --describe --members`.

### Tolerance: what "skip" really does

| | `errors.tolerance=none` (default) | `errors.tolerance=all` |
|---|---|---|
| First error at a covered stage | Reported (logged if enabled, sent to the DLQ if configured), then the task fails with `Tolerance exceeded in error handler` | Reported, then the record is skipped |
| Sink offset of the bad record | Not committed; the task restarts on it | Committed with its batch; the record will not be read again |
| Source offset of the bad record | Not committed | Committed; the source will not produce it again |
| Task state | `FAILED`, needs a restart ([[08 - Connect Architecture]]) | `RUNNING` |

With `errors.tolerance=none`, a configured DLQ still receives the record that failed the task, because the report happens before the failure is raised (`RetryWithToleranceOperator.execute`, `finally` block). On restart the task fails on the same record again and writes another copy, so a DLQ is not a reason to stay on `none` or to switch to `all`. It is an evidence store.

> [!warning] Source connectors with `errors.tolerance=all` can lose records silently
> For source connectors, `all` also skips records that the producer finally fails to send (for example a record larger than the broker accepts) and commits their source offsets (`WorkerSourceTask.producerSendFailed`). There is no DLQ for sources, so the only trace is the log (if `errors.log.enable=true`) and the `total-records-skipped` metric. The 4.3 docs describe tolerance only for conversion and transformation; this producer behaviour is from the code. **Rule of thumb**: use `all` on sources only together with `errors.log.enable=true`, `errors.log.include.messages=true` in a log store that may hold the data, and an alert on skipped records.

### Dead letter queues

How a sink DLQ works in 4.3.2 (`DeadLetterQueueReporter.java`, `Worker.sinkTaskReporters`, `SinkConnectorConfig.validate`):

- **Creation.** When a task starts, a dedicated admin client checks whether the topic exists. If not, it logs at ERROR `Topic <name> doesn't exist. Will attempt to create topic.` and creates it with **1 partition** and `errors.deadletterqueue.topic.replication.factor`. If it cannot (for example missing ACLs, the broker's access control list permissions), the task fails to start with `Could not initialize dead letter queue with topic=<name>`.
- **Clients.** Each sink task gets its own DLQ producer (`connector-dlq-producer-<connector>-<task>`) and admin client (`connector-dlq-adminclient-<connector>-<task>`), built from the same settings as task producers, so `producer.override.*` applies.
- **Content.** The DLQ record is the original consumed record: the same key bytes, value bytes, headers and timestamp, before any conversion or transform. It is not partitioned like the original; the partition is left to the producer's partitioner, by key.
- **Validation.** The DLQ topic may not be one of the connector's input topics or match its `topics.regex`; the connector configuration is rejected.
- **Write failures.** A failed DLQ write is logged (`Could not produce message to dead letter queue. topic=<name>`) and counted in `deadletterqueue-produce-failures`, and the task carries on. For converter and transform errors the worker does not wait for the DLQ write before committing offsets, so a DLQ write that fails permanently loses that record. Records reported by the connector through the errant record reporter are waited for before offsets of their partitions are committed (`WorkerSinkTask`, `awaitFutures`).
- **ACLs.** The worker principal needs Write on the DLQ topic, and Create if it does not exist (`user-guide.md`, "ACL requirements"; details in [[11 - Running Connect]]).

The context headers, when `errors.deadletterqueue.context.headers.enable=true` (all values are UTF-8 strings):

| Header | Value |
|---|---|
| `__connect.errors.topic` | Original topic |
| `__connect.errors.partition` | Original partition |
| `__connect.errors.offset` | Original offset |
| `__connect.errors.connector.name` | Connector name |
| `__connect.errors.task.id` | Task number |
| `__connect.errors.stage` | `KEY_CONVERTER`, `VALUE_CONVERTER`, `HEADER_CONVERTER`, `TRANSFORMATION` or `TASK_PUT` |
| `__connect.errors.class.name` | Class that failed (converter, transform or `SinkTask`) |
| `__connect.errors.exception.class.name` | Exception class |
| `__connect.errors.exception.message` | Exception message |
| `__connect.errors.exception.stacktrace` | Full stack trace |

The errant record reporter is enabled for a sink task when a DLQ topic is set or `errors.log.enable=true` (`SinkConnectorConfig.enableErrantRecordReporter`). If neither is set, a connector that asks for it gets `null` and must handle bad records itself.

Replaying a DLQ means running something that reads the DLQ topic, fixes or filters the records, and writes them back to the input topic or straight to the target. **Rule of thumb**: a second sink connector reading the DLQ with `ByteArrayConverter` and the corrected converter or transform configuration is the simplest way, because the DLQ keeps the original bytes; test it in a non-production Connect cluster first.

### Logging bad records

With `errors.log.enable=true`, each failure is logged at ERROR by `org.apache.kafka.connect.runtime.errors.LogReporter`, with the exception attached:

```text
Error encountered in task orders-to-s3-0. Executing stage 'VALUE_CONVERTER' with class 'org.apache.kafka.connect.json.JsonConverter', where consumed record is {topic='orders', partition=3, offset=1844, timestamp=1796860800000, timestampType=CreateTime}.
```

This shape is from `LogReporter.message` and `LogReporter.Sink.appendMessage`; the part from `where consumed record` appears only with `errors.log.include.messages=true`. For a source task the same flag appends the whole source record, values included.

### Error metrics

Group `kafka.connect:type=task-error-metrics,connector=<name>,task=<id>` (`ConnectMetricsRegistry.java`):

| Metric | Meaning |
|---|---|
| `total-record-failures` | "The number of record processing failures in this task." Counts each failed attempt, retries included. |
| `total-record-errors` | "The number of record processing errors in this task." |
| `total-records-skipped` | "The number of records skipped due to errors." The alert metric for tolerance `all`. |
| `total-retries` | "The number of operations retried." |
| `total-errors-logged` | "The number of errors that were logged." |
| `deadletterqueue-produce-requests` | "The number of attempted writes to the dead letter queue." |
| `deadletterqueue-produce-failures` | "The number of failed writes to the dead letter queue." Should always be 0. |
| `last-error-timestamp` | "The epoch timestamp when this task last encountered an error." |

## Config providers and secrets

### How placeholders work

A config provider is a plugin that the worker creates at startup from its own configuration (`config.providers` in the worker config; `Worker.initConfigTransformer`). Connector configurations then refer to it with placeholders. The pattern is `${provider:path:key}` or `${provider:key}` (`ConfigTransformer.DEFAULT_PATTERN`). The docs' example (`configuration-providers.md`):

```properties
config.providers=fileProvider
config.providers.fileProvider.class=org.apache.kafka.common.config.provider.FileConfigProvider
```

```properties
database.user=${fileProvider:/path/to/connector-credentials.properties:dbUsername}
database.password=${fileProvider:/path/to/connector-credentials.properties:dbPassword}
```

The built-in providers, all in `org.apache.kafka.common.config.provider` and Apache-licensed:

| Provider | Placeholder | Reads | Restricting parameter (default) | Behaviour from the code |
|---|---|---|---|---|
| `FileConfigProvider` | `${alias:/path/file.properties:key}` | One key from a Java properties file | `allowed.paths` ("If not set, all paths are allowed") | Reads the file on every lookup. A path outside `allowed.paths` logs `The path ... is not allowed to be accessed` and returns nothing. A missing file fails with `Could not read properties from file`. |
| `DirectoryConfigProvider` | `${alias:/dir:file_name}` | The whole content of one file in a directory | `allowed.paths` (all paths) | Only regular files directly in the directory; subdirectories are ignored. The value is the exact file content, trailing newline included. |
| `EnvVarConfigProvider` | `${alias:VAR_NAME}` | One environment variable | `allowlist.pattern` (`.*`, logged as "No pattern for environment variables provided") | Reads the environment once, when the worker starts. A path part is an error: `Path is not supported for EnvVarConfigProvider`. |

Parameters go in the worker config as `config.providers.<alias>.param.<name>`, for example `config.providers.dir.param.allowed.paths=/mnt/secrets`.

> [!warning] An unresolved placeholder is passed on as literal text
> If a provider returns no value (wrong key, path not allowed, file without that property), `ConfigTransformer.replace` leaves the original `${...}` text in place. The connector then tries to log in with a password that is literally `${dir:/mnt/db:password}`. The symptom is an authentication error in the outside system, not a Connect error. Check the worker log for `is not allowed to be accessed` and test new placeholders with the validate endpoint first.

### When values are resolved

| What | When the placeholder is resolved | Code |
|---|---|---|
| Placeholders in the worker configuration | Once, when the worker starts | `AbstractConfig.resolveConfigVariables` |
| Connector configuration | Every time the connector instance starts or restarts, and during validation | `ClusterConfigState.connectorConfig`, `AbstractHerder.validateConnectorConfig` |
| Task configurations | Every time a task starts or restarts | `ClusterConfigState.taskConfig` |
| What is stored and returned by `GET .../config` | Never: the raw placeholder | `ClusterConfigState.rawConnectorConfig` |

So a rotated secret takes effect when the connector and its tasks next restart, not before. `config.action.reload` (connector setting, default `restart`) restarts a connector when a provider reports that a value expires (a TTL, time to live); the three built-in providers never report one, so with them nothing restarts automatically. **Rule of thumb**: after rotating a secret, restart the affected connectors with `POST /connectors/{name}/restart?includeTasks=true` (or by changing the `KafkaConnector` resource on Strimzi) and confirm they connect.

Placeholders in a connector configuration cannot define new providers: Connect removes `config.providers` and `config.providers.*` keys from connector configurations before validation (`AbstractHerder.removeCustomConfigProviders`). Providers exist only at worker level.

### On Strimzi

Strimzi's documented pattern ("Loading configuration values from multiple files within a directory", `proc-loading-config-from-files.adoc`) is: enable a provider in `KafkaConnect.spec.config`, mount the Secret as a volume with `spec.template.pod.volumes` and `spec.template.connectContainer.volumeMounts` (the mount path "must start with `/mnt/`"), and reference files in `KafkaConnector.spec.config`. Strimzi explains the purpose: "Using providers help prevent the passing of restricted information through the Kafka Connect REST interface", and warns: "A restart is required when using a new `Secret` or `ConfigMap` for a connector, which can disrupt other connectors" (`con-external-config.adoc`). Worked example 5 shows the resources.

Strimzi also documents `KubernetesSecretConfigProvider`, which reads Kubernetes Secrets through the Kubernetes API and needs RBAC (role-based access control, Kubernetes permissions) rights for the Connect service account. It is part of a separate Strimzi plugin, not of Kafka.

### Where secrets can still leak

| Place | What it exposes | Source |
|---|---|---|
| `GET /connectors/{name}/config`, `GET /connectors/{name}`, `GET /connectors?expand=info` | The raw connector configuration. Literal secrets are returned in clear; placeholders are returned as placeholders. | `DistributedHerder.connectorConfig`, `AbstractHerder.connectorInfo` use `rawConnectorConfig` |
| Config topic | The same raw connector configuration as plain JSON, readable by any principal with Read on the topic ([[08 - Connect Architecture]]). | `KafkaConfigBackingStore` |
| `GET /connectors/{name}/tasks` and the task records in the config topic | Task configurations. Connect puts placeholders back only for keys that had a placeholder in the connector configuration. If a connector copies a secret into a task setting under another key, or builds a derived value (for example a connection URL that contains the password), that value is stored and returned resolved. | `AbstractHerder.reverseTransform` |
| `PUT /connector-plugins/{plugin}/config/validate` and validation on create | Resolved values are replaced by their placeholders in the response; literal values of password-type settings show as `[hidden]`; literal values of settings the connector declares as plain strings are echoed. | `AbstractHerder.redactResolvedValues`, `ConfigDef.convertToString`, `Password.toString` |
| Worker log at INFO when configurations are parsed | Settings declared as password type print as `[hidden]`; everything else prints in clear, including secrets a connector declares as plain strings. | `AbstractConfig.logAll`, `Password.HIDDEN` |
| Error log with `errors.log.include.messages=true` on a source | The full source record: key, value, headers. | `LogReporter.Source` |
| Task status `trace` in `GET .../status` and the Strimzi `KafkaConnector` status | Java stack traces, which contain whatever the exception messages contain. | `AbstractHerder.connectorStatus` |
| DLQ topic | Original record bytes and, with context headers, exception messages and stack traces. | `DeadLetterQueueReporter` |
| Strimzi `KafkaConnector` resources | `spec.config` as written: literal secrets are visible to anyone who can read the resource. | Strimzi API |
| The provider itself | Anyone who can create or change a connector can reference any provider configured on the worker, with any path or variable the provider allows. | Follows from the placeholder mechanism; the `allowed.paths` and `allowlist.pattern` parameters exist to limit it |

The Kafka docs add a related control: the system property `org.apache.kafka.automatic.config.providers` limits which providers Kafka clients may create from their own configuration, and "Disabling automatic ConfigProviders is recommended in environments where configuration data comes from untrusted sources" (`system-properties.md`, citing CVE-2024-31141). It does not affect the providers you declare in the worker configuration (`AbstractConfig.resolveConfigVariables` skips the filter when providers are passed explicitly).

Hardening, in order of value (**Rule of thumb**, each backed by the table above):

1. Never write a literal secret in a connector configuration or `KafkaConnector`. Use placeholders.
2. Set `allowed.paths` on every file and directory provider you add, and `allowlist.pattern` on every environment provider, to the narrowest values that work.
3. Restrict who can call the Connect REST API and who can create or edit `KafkaConnector` resources: that right includes reading whatever the providers can reach ([[11 - Running Connect]]).
4. Restrict Read on the config topic and the DLQ topics to the Connect principal and the people who handle incidents.
5. Keep `errors.log.include.messages=false` on sources unless the log store is approved for the data.

## Worked examples

### 1. What the JSON envelope costs

> [!info] Illustrative. Built from the envelope produced by `JsonConverter.asJsonSchema` and `convertToJsonWithEnvelope` (4.3.2) for the four-field struct shown above, sizes counted on the compact JSON the converter writes. The Avro size assumes the Confluent Avro converter's binary encoding of the same struct and leaves out the schema ID prefix, whose format is in [[16 - Schemas and Schema Registry]]. Traffic numbers are placeholders.

Sizes of one record value:

| Encoding | Bytes |
|---|---|
| JSON envelope (`schemas.enable=true`) | 508 |
| Plain JSON payload (`schemas.enable=false`) | 68 |
| Avro body | 16 (id 1 + status 1+1+4 + amount 1+2 + created_at 6) plus the ID prefix |

The envelope is 508 / 68 ≈ 7.5 times the payload. For a placeholder rate of 1,000 records per second:

- Envelope: 1,000 × 508 B = 508 kB/s; per day 508 kB/s × 86,400 s ≈ 43.9 GB.
- Payload only: 1,000 × 68 B = 68 kB/s; per day ≈ 5.9 GB.
- Each of those is stored once per replica: with replication factor 3, 131.7 GB versus 17.6 GB of uncompressed data per day ([[05 - Hardware and Sizing on AWS]]).

Producer compression ([[02 - Producers]]) shrinks the envelope a lot because the schema text repeats in every record, but the converter still builds and parses it for every record. **Rule of thumb**: use the envelope only where no registry is available and the sink needs types; measure compressed sizes on your own data with `kafka-log-dirs.sh` before and after.

### 2. S3 sink reading Avro with a DLQ

> [!info] Illustrative. Built from the converter rules above, the Confluent converter settings in `AbstractKafkaSchemaSerDeConfig.java` (v8.4.1), the `errors.*` settings in `ConnectorConfig.java` and `SinkConnectorConfig.java` (4.3.2), and the `KafkaConnector` CRD (`047-Crd-kafkaconnector.yaml`, Strimzi 1.3.1). S3 settings are placeholders checked in [[13 - The S3 Sink in Depth]]. It assumes the worker has a directory provider with alias `dir` and the registry credentials mounted under `/mnt/registry`.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnector
metadata:
  name: orders-to-s3
  namespace: kafka
  labels:
    strimzi.io/cluster: data-connect
spec:
  class: io.confluent.connect.s3.S3SinkConnector
  tasksMax: 6
  config:
    topics: orders
    s3.bucket.name: example-orders-archive
    s3.region: eu-west-1
    flush.size: 10000
    storage.class: io.confluent.connect.s3.storage.S3Storage
    format.class: io.confluent.connect.s3.format.avro.AvroFormat
    key.converter: org.apache.kafka.connect.storage.StringConverter
    value.converter: io.confluent.connect.avro.AvroConverter
    value.converter.schema.registry.url: https://schema-registry.example.com:8081
    value.converter.basic.auth.credentials.source: USER_INFO
    value.converter.basic.auth.user.info: ${dir:/mnt/registry:user-info}
    errors.tolerance: all
    errors.retry.timeout: 120000
    errors.retry.delay.max.ms: 30000
    errors.log.enable: true
    errors.log.include.messages: true
    errors.deadletterqueue.topic.name: dlq.orders-to-s3
    errors.deadletterqueue.topic.replication.factor: 3
    errors.deadletterqueue.context.headers.enable: true
```

What each choice does:

- `value.converter` and its registry settings are all at connector level, so the worker's JSON converter settings play no part. The key is a plain string ID, so the key converter is `StringConverter`, also set here.
- With tolerance `all`, a record that is not valid Avro for its schema ID goes to `dlq.orders-to-s3` with headers that name the stage and the exception, and S3 writing continues. On a sink, `errors.log.include.messages=true` adds only topic, partition, offset and timestamp to the log, so it is safe for most log stores.
- `errors.retry.timeout: 120000` gives registry timeouts two minutes, which stays under the default 300000 ms `max.poll.interval.ms`. Refused connections are not retried (see the classification table), so during a registry outage records go to the DLQ. Alert on `deadletterqueue-produce-requests` rising.
- `${dir:/mnt/registry:user-info}` keeps the registry password out of the `KafkaConnector` resource, the config topic and `GET .../config`.
- Errors thrown by the S3 sink's own writes are not covered by any of this. What happens next depends on the connector and the error: some are retried and others fail the task ([[13 - The S3 Sink in Depth]]).

### 3. A source transform chain, traced record by record

> [!info] Illustrative. Built from the chain semantics in `TransformationChain.java` and `TransformationStage.java`, the transform settings in their `CONFIG_DEF`s (4.3.2), and a Debezium PostgreSQL connector as the source. Debezium settings other than the class and `topic.prefix` are left out; they are in [[12 - Change Data Capture with Debezium]].

```properties
connector.class=io.debezium.connector.postgresql.PostgresConnector
topic.prefix=orders-db
transforms=route,source,maskCard
transforms.route.type=org.apache.kafka.connect.transforms.RegexRouter
transforms.route.regex=orders-db\\.public\\.(.*)
transforms.route.replacement=cdc.$1
transforms.source.type=org.apache.kafka.connect.transforms.InsertHeader
transforms.source.header=origin
transforms.source.value.literal=orders-db
transforms.maskCard.type=org.apache.kafka.connect.transforms.MaskField$Value
transforms.maskCard.fields=card_number
transforms.maskCard.predicate=isTombstone
transforms.maskCard.negate=true
predicates=isTombstone
predicates.isTombstone.type=org.apache.kafka.connect.transforms.predicates.RecordIsTombstone
```

(The double backslash is properties-file escaping for a literal dot in the regular expression.)

Three records from the `public.payments` table, in order:

| Record | `route` | `source` | `maskCard` (only if not a tombstone) | Produced |
|---|---|---|---|---|
| Insert, value is a struct with `card_number` | Topic `orders-db.public.payments` matches; becomes `cdc.payments` | Header `origin=orders-db` added | Predicate false, negated to true: runs; `card_number` becomes `""` | Yes, to `cdc.payments` |
| Delete event, value is a struct | Becomes `cdc.payments` | Header added | Runs | Yes |
| Tombstone after the delete, value null | Becomes `cdc.payments` | Header added | Predicate true, negated to false: skipped, so no `DataException` | Yes, still a tombstone |

Two checks on this design:

- `MaskField` sees the record as the connector built it. With Debezium, the row is nested inside the change event envelope (`before`, `after`), so a top-level `card_number` field would not exist; the event would first need Debezium's own unwrap transform ([[12 - Change Data Capture with Debezium]]). This is why a transform chain must be tested against real records.
- After the chain, the converters see topic `cdc.payments`, so a registry converter registers its schema under the subject derived from `cdc.payments`, not the original topic.

### 4. Retry arithmetic

> [!info] Illustrative. Built from `RetryWithToleranceOperator.backoff` and `execAndRetry` (4.3.2) with the user guide's example values `errors.retry.timeout=600000` and `errors.retry.delay.max.ms=30000`. It assumes every attempt fails at once with a Connect `RetriableException`.

Delays after each failed attempt, 300 ms doubled each time: 300, 600, 1,200, 2,400, 4,800, 9,600, 19,200 ms. The next doubling would be 38,400 ms, above 30,000, so from then on each delay is random between 0 and 30,000 ms, about 15,000 ms on average.

- Time used by the first eight attempts: 300 + 600 + 1,200 + 2,400 + 4,800 + 9,600 + 19,200 = 38,100 ms.
- Time left before the deadline: 600,000 − 38,100 = 561,900 ms.
- Further attempts: about 561,900 / 15,000 ≈ 37.
- Total: about 8 + 37 = 45 attempts over 10 minutes, then the tolerance decision.

The docs' 10-minute example is longer than a sink consumer's default 300000 ms `max.poll.interval.ms`, which is why the recommended starting point below uses a shorter window for sinks.

### 5. Secrets from a Kubernetes Secret on Strimzi

> [!info] Illustrative. Built from Strimzi's procedure in `proc-loading-config-from-files.adoc` and `con-external-config.adoc` (Strimzi 1.3.1), the `KafkaConnect` and `KafkaConnector` CRDs (`041-Crd-kafkaconnect.yaml`, `047-Crd-kafkaconnector.yaml`), and `DirectoryConfigProvider` (4.3.2). Other required `KafkaConnect` fields are as in [[08 - Connect Architecture]] worked example 3.

```yaml
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnect
metadata:
  name: data-connect
  namespace: kafka
  annotations:
    strimzi.io/use-connector-resources: "true"
spec:
  replicas: 3
  bootstrapServers: events-kafka-bootstrap:9092
  groupId: data-connect-workers
  configStorageTopic: data-connect-configs
  offsetStorageTopic: data-connect-offsets
  statusStorageTopic: data-connect-status
  config:
    config.providers: dir
    config.providers.dir.class: org.apache.kafka.common.config.provider.DirectoryConfigProvider
    config.providers.dir.param.allowed.paths: /mnt/orders-db,/mnt/registry
  template:
    pod:
      volumes:
        - name: orders-db
          secret:
            secretName: orders-db-credentials
        - name: registry
          secret:
            secretName: schema-registry-credentials
    connectContainer:
      volumeMounts:
        - name: orders-db
          mountPath: /mnt/orders-db
        - name: registry
          mountPath: /mnt/registry
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaConnector
metadata:
  name: orders-db-source
  namespace: kafka
  labels:
    strimzi.io/cluster: data-connect
spec:
  class: io.debezium.connector.postgresql.PostgresConnector
  tasksMax: 1
  config:
    topic.prefix: orders-db
    database.hostname: orders-db.example.com
    database.user: ${dir:/mnt/orders-db:username}
    database.password: ${dir:/mnt/orders-db:password}
```

What happens:

1. Strimzi writes the `config` section into the worker configuration. Strimzi adds its own providers to `config.providers` in the generated file (`KafkaConnectConfigurationBuilder.printConfigProviders`); your alias `dir` is kept alongside them.
2. When `orders-db-source` starts, the worker lists `/mnt/orders-db`, reads the files `username` and `password` and substitutes their contents. The config topic, `GET /connectors/orders-db-source/config` and the `KafkaConnector` resource only ever hold `${dir:/mnt/orders-db:password}`.
3. `allowed.paths` means a connector that tries `${dir:/opt/kafka:...}` gets nothing back and its placeholder stays literal.
4. If the Secret's `password` value was created from a file with a trailing newline, the newline is part of the password. Create Secrets with `kubectl create secret generic ... --from-literal` or strip the newline.
5. After the password is rotated in the Secret, the kubelet updates the mounted file, but the connector keeps the old value until it restarts (see [When values are resolved](#when-values-are-resolved)).

## Recommended starting points

| Setting or choice | Default | Start with | Basis | When to change | Risk |
|---|---|---|---|---|---|
| Converter location | Worker | Set `key.converter`, `value.converter` and all their settings on every connector | **Documented** (Confluent page: connector settings first, "always include both the converter and the Schema Registry URL"); all-or-nothing rule from `Plugins.newConverter` | Never mix: no connector-level converter settings without the class | Settings silently ignored |
| Value format with a registry | n/a | Avro via the Confluent (Apache 2.0) or Apicurio (Apache 2.0) converter | **Rule of thumb**: compact (worked example 1), typed, and both Avro converters are Apache-licensed | Protobuf if producers already use it; check the Confluent Protobuf licence | Registry becomes a dependency of every task |
| `value.converter.schemas.enable` (JSON) | `true` | `true` for Connect-to-Connect pipelines without a registry; `false` for topics written by ordinary applications | **Documented** setting; choice is a **Rule of thumb** from the sink behaviour table | When the writer changes | Mismatch fails every record |
| `value.converter.decimal.format` (JSON) | `BASE64` | `NUMERIC` when non-Connect readers consume the JSON | **Documented** (`JsonConverterConfig.java`) | n/a | Existing readers expecting base64 break |
| `auto.register.schemas` (Confluent) | `true` | `true` in development; `false` plus `use.latest.version=true` where schemas are governed | **Documented** setting; governance is in [[16 - Schemas and Schema Registry]] | When a schema owner exists | `false` without a registered schema fails the source |
| `errors.tolerance` (sinks) | `none` | `all` with a DLQ and context headers | **Rule of thumb**: one bad record should not stop a whole pipeline when the DLQ keeps it; test by producing a malformed record to a test topic | Stay on `none` where every record must be written in order (for example a CDC sink that applies changes) | Skipped records must be monitored and replayed |
| `errors.tolerance` (sources) | `none` | `none` | **Rule of thumb**: sources have no DLQ and `all` commits offsets of dropped records | Only with logging, alerting and agreement that loss is acceptable | Silent data loss |
| `errors.retry.timeout` | `0` | 60000 to 120000 for registry-based converters; keep below `max.poll.interval.ms` on sinks | **Documented** setting; the limit is a **Rule of thumb** (see the warning in Retries) | Raise with `max.poll.interval.ms` if registry timeouts last longer | Too long: sink consumer rebalances; too short: transient timeouts become skips or failures |
| `errors.retry.delay.max.ms` | `60000` | `30000` | **Documented** example value in `user-guide.md` | Lower for faster recovery after short outages | Very low values hammer the registry |
| `errors.log.enable` | `false` | `true` whenever tolerance is `all` | **Documented**: without it "only errors that are not tolerated are reported" | n/a | More log volume during incidents |
| `errors.log.include.messages` | `false` | `true` on sinks (metadata only); `false` on sources unless the log store may hold the data | **Documented** in the configuration reference; see the differences table | n/a | Source records, including personal data, in logs |
| DLQ topic | none | One per sink connector, `dlq.<connector>`, pre-created with more than one partition if volume may be high, RF 3, retention long enough to replay | **Documented** creation rules; partitions and retention are a **Rule of thumb** | n/a | Auto-created DLQ has 1 partition |
| `errors.deadletterqueue.context.headers.enable` | `false` | `true` | **Rule of thumb**: without headers a DLQ record does not say why it failed | n/a | Stack traces in the DLQ may contain data |
| `header.converter` | `SimpleHeaderConverter` | Keep; use `StringConverter` or `ByteArrayConverter` where headers must stay byte-exact | **Documented** behaviour of `SimpleHeaderConverter` | Applications rely on exact header bytes | Type inference changes header values |
| Transform chains | none | Short, stateless, tested against real records; guard tombstones | **Documented** interface rules; the rest **Rule of thumb** | n/a | Silent drops, tombstone failures |
| Secrets | literals possible | Directory provider with `allowed.paths`, Secrets mounted under `/mnt/` | **Documented** (Strimzi procedure, Kafka provider docs) | Kubernetes secret provider if mounting is not possible | Literal secrets in REST, config topic and CRs |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Sink task `FAILED`: `JsonConverter with schemas.enable requires "schema" and "payload" fields` | Topic holds plain JSON; converter has `schemas.enable=true` (the default) | Set `value.converter` and `value.converter.schemas.enable=false` on the connector, both together. |
| Records reach the sink as a map with keys `schema` and `payload` | Topic holds envelopes; converter has `schemas.enable=false` | Set `schemas.enable=true`. |
| Connector config has `value.converter.schemas.enable=false` but nothing changes | Converter class not set on the connector, so worker settings apply | Add `value.converter` to the connector configuration. |
| `Converting byte[] to Kafka Connect data failed due to serialization error` | JSON converter reading non-JSON bytes (often Avro) | Match the converter to the writer; inspect a record first. |
| Registry converter fails with an unknown magic byte or schema-not-found error | Topic written without the registry format, or by a different registry, or schema deleted | Check the writer's serializer; registry details in [[16 - Schemas and Schema Registry]]. |
| Source connector with Apicurio converter fails to find a schema | `apicurio.registry.auto-register` defaults to `false` | Pre-register the schema or set auto-register to `true`. |
| Registry outage: DLQ fills, sink output stops growing, no task failure | `errors.tolerance=all` with network errors that are not retried | Fix the registry; replay the DLQ; alert on `deadletterqueue-produce-requests`. |
| Sink consumer group rebalances repeatedly while errors occur | `errors.retry.timeout` longer than `max.poll.interval.ms` | Shorten the retry timeout or raise the poll interval. |
| `Tolerance exceeded in error handler` | A covered stage failed with `errors.tolerance=none` | Read the cause in the trace; fix the data, converter or transform; restart the task. |
| `Exiting WorkerSinkTask due to unrecoverable exception` despite `errors.tolerance=all` | Exception from the sink connector's own `put()`, which `errors.*` does not cover | Fix the data or the target; check whether the connector supports the errant record reporter. |
| Task fails at start: `Could not initialize dead letter queue with topic=...` | DLQ topic missing and the principal cannot create it, or replication factor larger than the broker count | Pre-create the topic or grant Create; lower `errors.deadletterqueue.topic.replication.factor` on small test clusters. |
| Connector rejected: `The DLQ topic ... may not be included in the list of topics` | DLQ topic is also an input topic or matches `topics.regex` | Rename the DLQ or tighten the regex. |
| `deadletterqueue-produce-failures` above 0 | DLQ writes failing (ACLs, record too large, topic deleted) | Fix the cause; records that failed to reach the DLQ are lost for converter and transform errors. |
| Source output lower than source input, no errors | A transform returns null (filter or predicate), or `errors.tolerance=all` skips | Compare `source-record-poll-total` and `source-record-write-total`; check `total-records-skipped`. |
| `DataException: Only Map objects supported in absence of schema for [copying fields from value to key], found: null` | `ValueToKey`, `MaskField$Value` or `HeaderFrom$Value` on a tombstone | Guard with `RecordIsTombstone` and `negate=true`. |
| Deletes stop propagating downstream | Tombstones dropped by a filter, or turned into records by `HoistField` | Review the chain for tombstone handling. |
| `Timestamp missing on record` | `TimestampRouter` on records without timestamps | Set timestamps at the source or route differently. |
| Outside system rejects login; connector config looks right | Placeholder not resolved and passed as literal text | Check `allowed.paths`, the key name and the worker log for `is not allowed to be accessed`. |
| Login fails only with a password from a mounted file | Trailing newline in the Secret value | Recreate the Secret without the newline. |
| Rotated secret not picked up | Values are resolved only at connector and task start | Restart the connector with its tasks. |
| Secret visible in `GET /connectors/{name}/tasks` though the connector uses a placeholder | Connector derived a task setting from the secret under another key | Restrict REST and config topic access; ask the connector vendor; prefer connectors that pass the original key through. |

## Debugging

### Evidence to collect first

1. `GET /connectors/{name}/status`: the `trace` of each failed task. The first "Caused by" usually names the converter or transform class and the stage.
2. The effective connector configuration from `GET /connectors/{name}/config`: is the converter class set at connector level together with its settings?
3. The worker log line that says which converter each task uses (`Set up the value converter ... using the connector config` or `... using the worker config`).
4. Two or three raw records from the input topic (sink) with headers, to see the real format: `kafka-console-consumer.sh --topic orders --max-messages 3 --property print.headers=true --property print.key=true`.
5. `task-error-metrics` for the task, and the source or sink task record counters.
6. For sinks with a DLQ, a few DLQ records with their `__connect.errors.*` headers.

All commands here are examples to read, not to run against a live system from this page.

### Log lines that map to this file

| Log text (4.3.2) | Logged by | Meaning |
|---|---|---|
| `Set up the key converter class ... for task ... using the worker config` (or `connector config`) | `Worker` | Which converter configuration a task uses. |
| `Error encountered in task <id>. Executing stage '<STAGE>' with class '<class>'...` | `LogReporter` | A record failed at that stage (needs `errors.log.enable=true`). |
| `Tolerance exceeded in error handler` | `RetryWithToleranceOperator` (exception text) | Tolerance `none`, or the errant record reporter on `none`, and a record failed. |
| `Unhandled exception in error handler` | `RetryWithToleranceOperator` (exception text) | An exception at a stage that tolerates only retriable errors. |
| `Topic <name> doesn't exist. Will attempt to create topic.` | `DeadLetterQueueReporter` | DLQ auto-creation (ERROR level, harmless if creation succeeds). |
| `Could not produce message to dead letter queue. topic=<name>` | `DeadLetterQueueReporter` | DLQ write failed; the record may be lost. |
| `Converters and transformations returned null, possibly because of too many retries, so dropping record in topic ...` | `WorkerSinkTask` (TRACE) | A sink record was dropped by the chain or by tolerance. |
| `RetriableException from SinkTask:` | `WorkerSinkTask` | `put()` asked for redelivery; partitions are paused. |
| `Task threw an uncaught and unrecoverable exception. Task is being killed and will not recover until manually restarted.` | `WorkerSinkTask` | Exception from `put()`, not covered by tolerance. |
| `The path <path> is not allowed to be accessed` | `FileConfigProvider`, `DirectoryConfigProvider` | A placeholder points outside `allowed.paths`; the value stays literal. |
| `No pattern for environment variables provided. Using default pattern '(.*)'.` | `EnvVarConfigProvider` | An environment provider without an allowlist. |

To see each record passing through the chain, set the logger `org.apache.kafka.connect.runtime.TransformationChain` to TRACE at runtime with `PUT /admin/loggers/{name}` (`user-guide.md`), on a test cluster only: TRACE logs print record contents.

### Metrics that map to this file

| Group | Metric | Use |
|---|---|---|
| `task-error-metrics` | `total-records-skipped`, `total-record-errors`, `total-record-failures`, `total-retries`, `last-error-timestamp` | Bad records and retries per task. Alert on any skipped record where tolerance is `all`. |
| `task-error-metrics` | `deadletterqueue-produce-requests`, `deadletterqueue-produce-failures` | DLQ traffic; failures must stay at 0. |
| `source-task-metrics` | `source-record-poll-total` vs `source-record-write-total` | Records dropped by transforms or tolerance on sources. |
| `sink-task-metrics` | `sink-record-read-total` vs `sink-record-send-total` | Records dropped by converters, transforms or tolerance on sinks. |
| `connector-transform-metrics`, `connector-predicate-metrics` | `transform-class`, `transform-version`, `predicate-class`, `predicate-version` | Which plugin and version a task actually loaded. |

Metric names and descriptions are from `ConnectMetricsRegistry.java`, which generates the Connect section of `monitoring.md`. Dashboards and alert thresholds are in [[15 - Connect Troubleshooting]] and [[19 - Security, Monitoring and the Wider Family]].

### Where documentation and code differ

| Topic | What the docs say (page) | What the code does (path) | What it means for the reader |
|---|---|---|---|
| What error logging prints | `docs/kafka-connect/user-guide.md`, "Error Reporting in Connect": `errors.log.enable=true` logs "details of each error and problem record's topic, partition, and offset"; `errors.log.include.messages=true` also logs "the problem record key, value, and headers (note this may log sensitive information)". The configuration reference (generated from `ConnectorConfig.ERRORS_LOG_INCLUDE_MESSAGES_DOC`) says sinks log only "topic, partition, offset, and timestamp" and sources the full record. | `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/errors/LogReporter.java`: without `include.messages` only stage and class; with it, `Sink.appendMessage` adds topic, partition, offset, timestamp; `Source.appendMessage` appends the whole `SourceRecord`. | For sink troubleshooting, the log never shows the bad bytes; use the DLQ. For sources, `include.messages` does put values in logs. This file follows the configuration reference, the more specific page. |
| Retry delay after the cap | `errors.retry.delay.max.ms`: "Jitter will be added to the delay once this limit is reached" (configuration reference, `ConnectorConfig.ERRORS_RETRY_MAX_DELAY_DOC`). | Once the doubled delay exceeds the cap, the delay is `ThreadLocalRandom.nextLong(errorMaxDelayInMillis)`, a value between 0 and the cap, not the cap plus jitter (`RetryWithToleranceOperator.backoff`, `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/errors/RetryWithToleranceOperator.java`). | Average delay after the cap is about half the setting, so more attempts fit in `errors.retry.timeout` than the docs suggest (worked example 4). |
| Default for automatic config providers | `docs/configuration/system-properties.md`, `org.apache.kafka.automatic.config.providers`: "By default, all built-in ConfigProviders are enabled". | With the property unset, the filter accepts every class name, built-in or not (`AbstractConfig.automaticConfigProvidersFilter`, `clients/src/main/java/org/apache/kafka/common/config/AbstractConfig.java`). | The default is wider than the page suggests. Set the property explicitly where client configurations come from less trusted sources. |
| Apicurio converters | Apicurio `docs/modules/ROOT/pages/getting-started/assembly-intro-to-the-registry.adoc`: "Kafka Connect converters for Apache Avro and JSON Schema". | `utils/converter/src/main/java/io/apicurio/registry/utils/converter/ProtobufConverter.java` also exists at 3.4.0. | The Protobuf converter is undocumented at this version; test before use. |

## Checklist

- [ ] Every connector sets its key and value converter classes explicitly, together with all their settings.
- [ ] The converter of each sink matches what actually wrote the topic, checked on real records.
- [ ] Registry converters are installed as plugins on every worker, with their licence recorded (Confluent Protobuf and JSON Schema converters are under the Confluent Community License).
- [ ] Registry credentials are placeholders, not literals.
- [ ] Transform chains are short and stateless, tombstones are guarded, and the chain was tested against real records.
- [ ] Sink connectors that may meet bad data have `errors.tolerance=all`, a pre-created DLQ topic, context headers, and `errors.log.enable=true`.
- [ ] Source connectors stay on `errors.tolerance=none` unless loss is explicitly accepted and monitored.
- [ ] `errors.retry.timeout` on sinks is below `max.poll.interval.ms`.
- [ ] Alerts exist on `total-records-skipped`, `deadletterqueue-produce-requests` growth and `deadletterqueue-produce-failures` above 0.
- [ ] There is a written procedure for replaying each DLQ.
- [ ] Every file and directory config provider has `allowed.paths`; every environment provider has `allowlist.pattern`.
- [ ] No `KafkaConnector` resource or connector configuration contains a literal secret.
- [ ] Access to the Connect REST API, `KafkaConnector` resources, the config topic and DLQ topics is restricted.
- [ ] Secret rotation includes a connector restart.

## Sources

Kafka paths are in the GitHub repository `apache/kafka` at tag 4.3.2. Strimzi paths are in `src/strimzi` at 1.3.1, Confluent paths in `src/schema-registry` at v8.4.1, Apicurio paths in `src/apicurio-registry` at 3.4.0.

Kafka documentation:

- `docs/kafka-connect/user-guide.md`: "Running Kafka Connect", "Configuring Connectors", "Transformations", "Included transformations", "Predicates", "REST API", "Error Reporting in Connect", "ACL requirements".
- `docs/kafka-connect/connector-development-guide.md`: "Working with Schemas", source and sink task contracts.
- `docs/configuration/configuration-providers.md`: providers, parameters, placeholder syntax.
- `docs/configuration/system-properties.md`: `org.apache.kafka.automatic.config.providers`.
- `docs/configuration/kafka-connect-configs.md` and the generated connector, transform, predicate and metrics reference pages (generated from `ConnectorConfig.java`, `SinkConnectorConfig.java`, `TransformationDoc.java`, `PredicateDoc.java`, `ConnectMetricsRegistry.java`).
- `docs/getting-started/upgrade.md`: `ReplaceField` setting removal in 4.0.

Kafka code:

- `connect/api/src/main/java/org/apache/kafka/connect/data/`: `Schema.java`, `Decimal.java`, `Date.java`, `Time.java`, `Timestamp.java`.
- `connect/api/src/main/java/org/apache/kafka/connect/storage/`: `StringConverter.java`, `StringConverterConfig.java`, `ConverterConfig.java`, `SimpleHeaderConverter.java`.
- `connect/api/src/main/java/org/apache/kafka/connect/transforms/Transformation.java`, `transforms/predicates/Predicate.java`, `sink/SinkRecord.java`, `sink/SinkTaskContext.java`.
- `connect/json/src/main/java/org/apache/kafka/connect/json/`: `JsonConverter.java`, `JsonConverterConfig.java`, `JsonSchema.java`.
- `connect/runtime/src/main/java/org/apache/kafka/connect/converters/`: byte array, number and boolean converters.
- `connect/transforms/src/main/java/org/apache/kafka/connect/transforms/`: all 16 transforms, `field/FieldSyntaxVersion.java`, `util/Requirements.java`, `predicates/`.
- `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/`: `TransformationChain.java`, `TransformationStage.java`, `ConnectorConfig.java`, `SinkConnectorConfig.java`, `WorkerConfig.java`, `Worker.java`, `AbstractWorkerSourceTask.java`, `WorkerSourceTask.java`, `WorkerSinkTask.java`, `AbstractHerder.java`, `WorkerConfigTransformer.java`, `distributed/DistributedHerder.java`, `isolation/Plugins.java`, `ConnectMetricsRegistry.java`.
- `connect/runtime/src/main/java/org/apache/kafka/connect/runtime/errors/`: `Stage.java`, `RetryWithToleranceOperator.java`, `DeadLetterQueueReporter.java`, `LogReporter.java`, `WorkerErrantRecordReporter.java`.
- `connect/runtime/src/main/java/org/apache/kafka/connect/storage/ClusterConfigState.java`.
- `clients/src/main/java/org/apache/kafka/common/config/`: `ConfigTransformer.java`, `AbstractConfig.java`, `ConfigDef.java`, `types/Password.java`, `provider/FileConfigProvider.java`, `provider/DirectoryConfigProvider.java`, `provider/EnvVarConfigProvider.java`.

Strimzi:

- `documentation/modules/configuring/con-external-config.adoc`, `proc-loading-config-from-files.adoc`, `con-config-kafka-connect.adoc`, `con-config-kafka-connect-worker-settings.adoc`.
- `cluster-operator/src/main/java/io/strimzi/operator/cluster/model/KafkaConnectConfiguration.java`, `KafkaConnectConfigurationBuilder.java`.
- `packaging/install/cluster-operator/041-Crd-kafkaconnect.yaml`, `047-Crd-kafkaconnector.yaml`.

Confluent Schema Registry (v8.4.1):

- `LICENSE`, `LICENSE-ConfluentCommunity`, and the `LICENSE` file of each module named above.
- `avro-converter/src/main/java/io/confluent/connect/avro/AvroConverter.java`, `avro-data/src/main/java/io/confluent/connect/avro/AvroDataConfig.java`, `protobuf-converter/src/main/java/io/confluent/connect/protobuf/ProtobufConverter.java`, `ProtobufDataConfig.java`, `schema-converter/src/main/java/io/confluent/connect/schema/AbstractDataConfig.java`, `schema-serializer/src/main/java/io/confluent/kafka/serializers/AbstractKafkaSchemaSerDeConfig.java`, `client/src/main/java/io/confluent/kafka/schemaregistry/client/SchemaRegistryClientConfig.java`.
- "Using Kafka Connect with Schema Registry", https://docs.confluent.io/platform/current/schema-registry/connect.html (Confluent Platform 8.4), read 2026-12-10.

Apicurio Registry (3.4.0):

- `LICENSE`; `utils/converter/` (`SerdeBasedConverter.java`, `AvroConverter.java`, `ProtobufConverter.java`, `ExtJsonConverter.java`, `pom.xml`).
- `schema-resolver/src/main/java/io/apicurio/registry/resolver/config/SchemaResolverConfig.java`, `serdes/kafka/serde-kafka-common/src/main/java/io/apicurio/registry/serde/kafka/config/KafkaSerdeConfig.java`, `serdes/generic/serde-common/src/main/java/io/apicurio/registry/serde/config/SerdeConfig.java`.
- `docs/modules/ROOT/pages/getting-started/assembly-intro-to-the-registry.adoc`, `assembly-schema-lifecycle-best-practices.adoc`, `assembly-configuring-kafka-client-serdes.adoc`.

## Self-check questions

1. A sink connector's configuration contains `value.converter.schemas.enable=false` and nothing else about converters. The worker uses the JSON converter with default settings. What happens to plain JSON records, and why?
2. In which order do transforms and converters run in a source task, and in a sink task? Which topic name does a registry converter see if a `RegexRouter` changes the topic?
3. A `Filter` transform drops a record in a source connector. Will the record be read again after a restart?
4. A sink connector has `errors.tolerance=all` and a DLQ. The JDBC target rejects one row with a constraint violation thrown from `put()`. Does the row go to the DLQ?
5. The Confluent Avro converter cannot connect to the registry (connection refused) for five minutes. What happens with `errors.tolerance=none`, and with `errors.tolerance=all` and a DLQ?
6. Why can `errors.tolerance=all` lose data on a source connector, and what should accompany it if you use it?
7. A connector uses `${dir:/mnt/db:password}`. Where can the real password still appear?
8. You rotate the password in the Kubernetes Secret. When does the connector start using it?

> [!success]- Answers
> 1. They fail with the "requires schema and payload fields" error. Connector-level converter settings are used only if the connector also sets `value.converter`; otherwise the worker's converter and the worker's settings apply, and the worker's `schemas.enable` is `true`.
> 2. Source: `poll()`, transforms, header converter, key converter, value converter, produce. Sink: key converter, value converter, header converter, transforms, `put()`. On the source side the converter runs after the transforms, so it sees the routed topic and derives the registry subject from it.
> 3. No. A dropped source record's offset is committed like a sent one (`WorkerSourceTask.recordDropped`), so the drop is permanent.
> 4. Only if the connector reports it through the errant record reporter. An exception thrown from `put()` is not covered by `errors.*` and fails the task even with tolerance `all`.
> 5. A refused connection surfaces as a `NetworkException`, which Connect does not retry. With `none`, the first record fails the task (and is written to the DLQ if one is configured). With `all`, every record in those five minutes is skipped to the DLQ, the sink keeps running, and the DLQ must be replayed afterwards.
> 6. Records that fail conversion, transformation or the final producer send are skipped and their source offsets committed, and sources have no DLQ. Pair it with `errors.log.enable=true` (and `include.messages` where the log store may hold the data), an alert on `total-records-skipped`, and an explicit decision that loss is acceptable.
> 7. Not in the config topic, the connector `config` endpoint or the `KafkaConnector` resource. It can still appear in task configurations if the connector derives other settings from it, in the worker log if the connector declares it as a plain string, in stack traces in status output, and to anyone who can create a connector that references the same provider and path.
> 8. When the connector and its tasks next start. Built-in providers report no expiry, so `config.action.reload` does not trigger; restart the connector with its tasks after rotation.

**Next:** [[10 - Connect Delivery Guarantees]]
