#kubernetes #extending

# Code Generation and Typed Clients

> [!abstract] What you will learn
> - Why Kubernetes projects generate code at all, and what stops working when one generated piece is missing.
> - What each generator reads, which marker switches it on, what it writes, and why the output has that shape: `controller-gen` and the nine `k8s.io/code-generator` tools an API project uses.
> - How to run them together with `kube_codegen.sh`, and what this script does behind your back.
> - How to use a generated clientset, informer, lister and apply configuration for your own type, and how they compare with the controller-runtime client and the dynamic client on the same task.
> - Which mistakes in markers are reported and which are silently ignored.
> - What works and what does not when you use `validation-gen` outside the Kubernetes repository in v1.38.
> - How to keep generated files honest in CI, and how to publish an API module that others can import without pain.

## Summary

You write one file by hand: the Go types of your API. Everything else that a program or a cluster needs to work with the type can be derived from it. A **generator** is a program that parses your Go source, reads the types and the special comments beside them, and writes more Go code or YAML. The special comments start with `// +` and are called **markers** (the word in the kubebuilder world) or **tags** (the word in the Kubernetes repository). They mean the same thing.

```mermaid
flowchart LR
    T["types.go and doc.go<br/>types and markers"] --> CG["controller-gen"]
    T --> KG["code-generator tools<br/>(kube_codegen.sh)"]
    CG --> Y["YAML: CRD, ClusterRole,<br/>webhook configuration"]
    KG --> H["In the API package:<br/>deepcopy, register, defaults,<br/>conversion, validation"]
    KG --> C["Client packages:<br/>clientset, listers, informers,<br/>apply configurations"]
    Y --> S["API server"]
    H --> P["Your program"]
    C --> P
```

Two families of tools do this work, and they come from two projects:

- **`controller-gen`** from `kubernetes-sigs/controller-tools`. It writes the YAML that the *cluster* needs, and the deep copy code. This is what kubebuilder projects use.
- **`k8s.io/code-generator`**, published from the Kubernetes repository. It writes the Go code that *programs* need: typed clients, listers, informers, apply configurations, conversions, defaults. The built-in APIs use the same tools.

Six facts carry most of this chapter:

1. **Only deep copy and registration are compulsory.** Without them the type is not a `runtime.Object` and no Kubernetes library accepts it. All the rest is a choice.
2. **The API server never sees your Go code.** It sees the CustomResourceDefinition (CRD). A marker that does not reach the CRD has no effect in the cluster.
3. **The two families parse comments differently.** A marker in the wrong file or the wrong place works for one and is invisible to the other.
4. **An unknown marker is ignored without a word** by most of the tools. The exit code is 0.
5. **Generated code is tied to the library version it was generated for.** Generator and library must be raised together.
6. **Generated files are committed**, and CI proves that they match their source.

The chapter carries one small API through all of this. How a CRD works in the server is in [[01 - Custom Resources and CRDs]], how client-go works is in [[02 - Programming Against the API - client-go and Friends]], and reconcilers are in [[04 - Writing Controllers with controller-runtime]].

### What was run

> [!info] All code and output in this chapter is real
> The Go code compiled with Go 1.27.4 on Linux and passed `go vet` and its tests with the race detector on. Output is pasted and shortened only where the text says so. The tests against an API server used the v1.38.0 `kube-apiserver` and `etcd` binaries as local processes (envtest). No cluster was used.

| Module | Version | Note |
|---|---|---|
| `k8s.io/apimachinery`, `client-go`, `code-generator` | v0.38.0 | The libraries of Kubernetes v1.38.0 |
| `sigs.k8s.io/controller-tools` (`controller-gen`) | v0.23.0 | Latest release on 2026-12-29, built on `k8s.io/*` v0.37.0 |
| `sigs.k8s.io/controller-runtime` | v0.25.3 | Latest release on 2026-12-29, built on `k8s.io/*` v0.37.0 |

> [!warning] controller-runtime v0.25.3 is only partly usable with v0.38.0 libraries
> Its main packages compiled and worked. Its fake client, `pkg/client/fake`, does not compile, because client-go v0.38.0 moved from `sigs.k8s.io/structured-merge-diff/v6` to `v7` and the fake passes types of the old module. `pkg/envtest` compiled only after `k8s.io/apiextensions-apiserver` was raised to v0.38.0 by hand. This is why a real project should wait for the matching controller-runtime release.

## Why generate code

Go has no macros, and until version 1.18 it had no generics. A library that copies, converts or fetches "any API object" therefore had three choices: use reflection at run time, ask every author to write the same methods by hand, or generate them.

- **Reflection is slow and fails late.** Controllers copy objects from the informer cache constantly. A generated copy is a few assignments that the compiler checks.
- **Handwritten copies rot.** Someone adds a slice field and forgets the copy method. The program compiles, and two goroutines now share memory. Generated code cannot forget a field, as long as it is generated again.
- **Generated code is ordinary code.** You can read it, set a breakpoint in it, and see in a review what a change of the type does.

Generics have since made the output smaller, not unnecessary. In v1.38 a typed client for one kind is about sixty lines around `gentype.ClientWithListAndApply`, a generic type in client-go. What generics cannot do is make a method for each *field*, read a comment, or write YAML.

## The example API

The example is a backup service. The kind is `BackupPolicy`, the group is `backup.example.com`, and there are two versions: `v1alpha1`, which is old and small, and `v1`, which is stored. The repository holds three Go modules, for reasons that the section "Publishing an API module" explains.

```text
backup/
  api/          module example.com/backup/api: v1/ and v1alpha1/, types and their helpers
  client/       module example.com/backup/client: generated clients
  internal/     module example.com/backup: controller, webhook, the example program
  config/       generated YAML: crd/, rbac/, webhook/
  hack/         update-codegen.sh, verify-codegen.sh, boilerplate.go.txt
  go.work       lets the three modules see each other during development
```

The heart of `api/v1/types.go`:

```go
// CopyMethod says how the data of a volume is copied.
// +k8s:enum
type CopyMethod string

const (
	// CopySnapshot copies through a volume snapshot.
	CopySnapshot CopyMethod = "Snapshot"
	// CopyFiles reads the files one by one.
	CopyFiles CopyMethod = "Files"
)
```

```go
// BackupPolicy says when volumes are copied and how many copies are kept.
//
// +genclient
// +k8s:deepcopy-gen:interfaces=k8s.io/apimachinery/pkg/runtime.Object
// +kubebuilder:object:root=true
// +kubebuilder:resource:shortName=bp,categories=all
// +kubebuilder:storageversion
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Schedule",type=string,JSONPath=`.spec.schedule`
// +kubebuilder:printcolumn:name="Last success",type=date,JSONPath=`.status.lastSuccessTime`
type BackupPolicy struct {
	metav1.TypeMeta `json:",inline"`
	// +optional
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +required
	Spec BackupPolicySpec `json:"spec"`
	// +optional
	Status BackupPolicyStatus `json:"status,omitempty"`
}
```

```go
// BackupPolicySpec is the desired state.
type BackupPolicySpec struct {
	// Schedule is a cron expression in UTC.
	// +required
	// +k8s:required
	// +kubebuilder:validation:MinLength=9
	Schedule string `json:"schedule"`

	// Suspend stops new copies. Existing copies stay.
	// +optional
	// +k8s:optional
	Suspend *bool `json:"suspend,omitempty"`

	// Method says how the data is copied.
	// +optional
	// +k8s:optional
	// +default="Snapshot"
	Method CopyMethod `json:"method,omitempty"`

	// Retention says which copies are kept.
	// +optional
	// +kubebuilder:default={}
	Retention Retention `json:"retention,omitempty"`

	// Volumes lists the claims to copy.
	// +required
	// +k8s:required
	// +k8s:listType=map
	// +k8s:listMapKey=claimName
	// +k8s:maxItems=16
	// +listType=map
	// +listMapKey=claimName
	Volumes []VolumeSource `json:"volumes"`
}
```

```go
// Retention limits the number and the age of the copies.
type Retention struct {
	// KeepLast is the number of copies to keep for each volume.
	// +optional
	// +k8s:optional
	// +k8s:minimum=1
	// +default=7
	KeepLast *int32 `json:"keepLast,omitempty"`

	// MaxAge removes copies that are older.
	// +optional
	MaxAge *metav1.Duration `json:"maxAge,omitempty"`
}
```

Some of these choices matter to the generators:

- **Pointers for optional scalars.** `KeepLast *int32` can be absent. With a plain `int32`, "not set" and "set to 0" look the same to defaulting, to validation and to every client.
- **`json` tags on every field.** The JSON name is the API. The generators take the names of fields in the CRD and in the apply configuration from it.
- **A list with a key.** `listType=map` and `listMapKey=claimName` tell the API server that an entry is identified by its `claimName`. Two field managers can then each own one entry.
- **Some rules appear twice**, once with `+k8s:` and once without, such as `+required` and `+k8s:required`. Not every tool reads both spellings. The next section shows who reads what.

Package-wide settings are in `api/v1/doc.go`:

```go
// Package v1 contains the v1 API types of the group backup.example.com.
//
// +k8s:deepcopy-gen=package
// +k8s:defaulter-gen=TypeMeta
// +k8s:validation-gen=TypesWithSuffix=Spec
// +k8s:validation-gen-scheme-registry=nil
// +k8s:openapi-gen=true
// +k8s:openapi-model-package=com.example.backup.api.v1
// +groupName=backup.example.com
package v1
```

> [!warning] Put package tags in a file named `doc.go`
> The code-generator tools take package tags **only from `doc.go`**. The parser compares the file name (derived from `parser/parse.go` of `k8s.io/gengo/v2`, whose comment says "for historical reasons"). The same comment above `package v1` in `types.go` does nothing. In a test, `validation-gen` then wrote no file, printed nothing and exited with 0. `controller-gen` has no such rule and accepts the group name in any file of the package.

## Markers: who reads what

A marker belongs to a package, a type or a field. The generator decides which kinds it accepts.

| Marker | Place | Read by | Effect |
|---|---|---|---|
| `+groupName=` | package | all | The API group. Without it, `controller-gen` wrote a CRD named `things.` with an empty group, and exited with 0. |
| `+groupGoName=` | package | client-gen, informer-gen, applyconfiguration-gen | The Go name of the group. Default: the first part of the group name, so `BackupV1()`. Needed when two groups begin with the same word. |
| `+k8s:deepcopy-gen=package` | package, or `=true` / `=false` on a type | deepcopy-gen, controller-gen | Copy functions |
| `+k8s:deepcopy-gen:interfaces=…runtime.Object` | type | deepcopy-gen, controller-gen | Adds `DeepCopyObject` |
| `+kubebuilder:object:generate`, `+kubebuilder:object:root` | package or type; type | controller-gen | The same two things in kubebuilder's spelling |
| `+k8s:defaulter-gen=TypeMeta` | package | defaulter-gen | Default functions for every type with a `TypeMeta` field |
| `+default=` | field | defaulter-gen, controller-gen, openapi-gen | A default, written as JSON |
| `+kubebuilder:default=` | field | controller-gen | A default for the CRD only, in a looser syntax |
| `+k8s:conversion-gen=<package>` | package | conversion-gen | Conversion to and from the same-named types of that package |
| `+k8s:validation-gen=` | package | validation-gen | Validation functions |
| `+kubebuilder:validation:…` | field or type | controller-gen | Keywords in the CRD schema |
| `+k8s:required`, `+k8s:minimum`, … | field or type | validation-gen, and a few of them by controller-gen | See the section "validation-gen" |
| `+genclient`, `+genclient:nonNamespaced`, … | type | client-gen, lister-gen, informer-gen, applyconfiguration-gen | Clients for this type |
| `+kubebuilder:resource`, `:subresource`, `:printcolumn`, `:storageversion` | type | controller-gen | Parts of the CRD beside the schema |
| `+kubebuilder:rbac`, `+kubebuilder:webhook` | package (anywhere in a file) | controller-gen | One rule, one webhook |

`controller-gen crd -w` prints every marker of that generator, 133 lines in v0.23.0. For the validation tags, run `validation-gen --docs`, which prints JSON.

### Where a marker may stand

Both families accept a marker in the comment directly above a type or field, and in the one comment block before that, separated by a blank line. One block further up is too far. In a test, `+genclient` and `+kubebuilder:subresource:status` placed two blocks above the type were both ignored without a message.

Package-level markers have the opposite trap. `controller-gen` never treats a marker inside a documentation comment of a type or function as a package marker (derived from `pkg/markers/collect.go`). So an RBAC marker must be followed by a blank line:

| Position of `+kubebuilder:rbac:…` | Result of the run |
|---|---|
| Above a function, with a blank line between | Rule written |
| Inside a function body | Rule written |
| Directly above `func`, no blank line | **Ignored, no message, exit code 0** |
| Directly above `type`, no blank line | **Ignored, no message, exit code 0** |

### Silently ignored markers

This type compiles. It has one correct marker and eight mistakes:

```go
// +kubebuilder:subresource:statuss
```

```go
type ThingSpec struct {
	// +kubebuilder:validation:Minimum=1
	Correct int32 `json:"correct"`

	// +kubebuilder:validation:Minimun=1
	Misspelled int32 `json:"misspelled"`

	// +kubebuilder:validation:minimum=1
	LowerCase int32 `json:"lowerCase"`

	// + kubebuilder:validation:Minimum=1
	SpaceAfterPlus int32 `json:"spaceAfterPlus"`

	// kubebuilder:validation:Minimum=1
	NoPlus int32 `json:"noPlus"`

	/* +kubebuilder:validation:Minimum=1 */
	BlockComment int32 `json:"blockComment"`

	EndOfLine int32 `json:"endOfLine"` // +kubebuilder:validation:Minimum=1

	// +k8s:maxLength=9
	OtherGenerator string `json:"otherGenerator"`
}
```

`controller-gen crd paths=./... output:crd:dir=crd` printed nothing and exited with 0. This is the part of the schema for the fields, unchanged:

```yaml
blockComment:
  description: +kubebuilder:validation:Minimum=1
  format: int32
  type: integer
correct:
  format: int32
  minimum: 1
  type: integer
endOfLine:
  format: int32
  type: integer
lowerCase:
  format: int32
  type: integer
misspelled:
  format: int32
  type: integer
noPlus:
  description: kubebuilder:validation:Minimum=1
  format: int32
  type: integer
otherGenerator:
  type: string
spaceAfterPlus:
  format: int32
  type: integer
```

Only `correct` has a `minimum`. The CRD has no `subresources` section either. Two of the mistakes at least leave a trace: a marker without `+`, or in a block comment, becomes part of the `description`.

The reason is in `pkg/markers/collect.go`: if the registry does not know a marker, the code says `continue`. My reading of the reason: many tools share the `// +` form, and no tool can know the names of all others. It also means that the tools cannot tell a typo from somebody else's marker.

What *is* reported is a marker with a known name and a wrong argument. All of these stop with exit code 1:

```text
v1/types.go:14:1: invalid minimum value: strconv.ParseFloat: parsing "abc": invalid syntax
v1/types.go:7:1: unknown argument "shortNames" (at <input>:1:11)
v1/types.go:15:1: must apply maxlength to a textual value, found type "integer"
v1/types.go:15:1: k8s:enum must be set on a type, not a field
```

The code-generator tools behave in the same way, with some islands of strictness:

- `+genclient:nonNamespace` (the `d` is missing) stops client-gen with `panic: unknown tag detected: genclient:nonNamespace`. But `+genclinet` is ignored, and the clientset simply has no client for the type.
- `+k8s:deepcopy-gen=pakage` stops with `unsupported k8s:deepcopy-gen value: "pakage"`. But `+k8s:deepcpoy-gen=package` is ignored.
- `+k8s:minimun=1` on a field is ignored by `validation-gen`, and the check is missing from the generated function.

The flag `--lint-rules known-tags-only,require-explicit-disablement` helps with package tags. It exists on the code-generator tools used here and on `gen_helpers`, `gen_register` and `gen_client` of `kube_codegen.sh`, and is off by default. With it, the misspelled deep copy tag is an error:

```text
api/v1/doc.go: unrecognized +k8s: tag(s): +k8s:deepcpoy-gen
recognized generator tags: genclient, genclient:method, genclient:noStatus, …
```

It checks only package tags of the form `+k8s:…-gen…`. The misspelled `+k8s:minimun=1` still passed with both rules on.

> [!tip] The only reliable check is the effect
> For every rule you rely on, write one test that sends an object which breaks the rule and expects a refusal. Read the diff of the CRD in every review: a marker you added that changes nothing in the diff did nothing.

## controller-gen

`controller-gen` runs one or more generators over the packages in `paths`. Each generator can have its own output rule:

```bash
controller-gen crd paths=./api/... output:crd:dir=config/crd
controller-gen rbac:roleName=backup-controller webhook paths=./internal/... \
    output:rbac:dir=config/rbac output:webhook:dir=config/webhook
```

It has six generators: `object`, `crd`, `rbac`, `webhook`, `applyconfiguration` and `schemapatch`. The last one updates the schema inside an existing CRD file and is not covered here.

### object

`object` writes `zz_generated.deepcopy.go`, the same work as `deepcopy-gen`. For the example, the two outputs differ only in the header, an old-style build tag and the redundant `return` at the end of some functions. Both use the same file name. **Use one of them, never both**, or they overwrite each other for ever. This chapter uses `deepcopy-gen`, because `kube_codegen.sh` runs it anyway. A kubebuilder project uses `object`.

### crd

`crd` reads every type that has a `TypeMeta` and an `ObjectMeta` field, follows its fields, and writes one YAML file for each group and kind, with all versions in it. An excerpt of `config/crd/backup.example.com_backuppolicies.yaml` for `v1`:

```yaml
method:
  default: Snapshot
  description: Method says how the data is copied.
  enum:
  - Files
  - Snapshot
  type: string
retention:
  default: {}
  description: Retention says which copies are kept.
  properties:
    keepLast:
      default: 7
      description: KeepLast is the number of copies to keep for each
        volume.
      format: int32
      minimum: 1
      type: integer
    maxAge:
      description: MaxAge removes copies that are older.
      type: string
  type: object
```

Line by line, from Go to YAML:

- `default: Snapshot` comes from `+default="Snapshot"`.
- `enum` comes from `+k8s:enum` on the type `CopyMethod`. The generator collected the constants of that type. With the older `+kubebuilder:validation:Enum=Snapshot;Files` you repeat the values in a comment, and they can drift from the constants.
- `description` is the Go comment without its markers. `kubectl explain` shows it, so write field comments for users.
- `default: {}` on `retention` is not decoration. The server applies the default of `keepLast` only if the object `retention` exists. A user who leaves out `retention` gets `keepLast: 7` only because the empty object is filled in first.
- `minimum: 1` comes from `+k8s:minimum=1`.
- `format: int32` comes from the Go type.

And for the list:

```yaml
volumes:
  description: Volumes lists the claims to copy.
  items:
    description: VolumeSource names one PersistentVolumeClaim in the
      namespace of the policy.
    properties:
      claimName:
        description: ClaimName is the name of the claim.
        minLength: 1
```

```yaml
maxItems: 16
minItems: 1
type: array
x-kubernetes-list-map-keys:
- claimName
x-kubernetes-list-type: map
```

`minLength: 1` and `minItems: 1` were never written as markers. They come from `+k8s:required`. Its meaning is "present and not empty", so `controller-gen` adds a minimum length to strings and a minimum number of items to lists. Plain `+required` means only that the key must be present, and `claimName: ""` would pass.

**Required or optional** is decided in this order (from `pkg/crd/schema.go`): an explicit `optional` or `required` marker wins. Without one, a field is required unless its `json` tag has `omitempty` or `omitzero`. The package marker `+kubebuilder:validation:Optional` turns the default around. Write the marker always, so that a change of the `json` tag does not change your API.

**The generator validates little.** It accepted `+default="x"` on an `int32` field and wrote `default: x`. It accepted two versions marked as storage version and wrote `storage: true` twice. In both cases it exited with 0, and only the API server refuses the CRD (derived from `apiextensions/validation/validation.go` of `k8s.io/apiextensions-apiserver`, not run; [[01 - Custom Resources and CRDs]] describes the rules). So a CI job must also *install* the CRD into a real API server, for which envtest is enough.

> [!warning] An error does not mean that no file was written
> When a generator reports errors, `controller-gen` still emits what it has. In the tests, a field with a type that the generator refused appeared as `ratio: {}` in the YAML, next to exit code 1. A script without `set -e` would go on and commit it.

### rbac

`rbac` turns each `+kubebuilder:rbac` marker into a rule of a ClusterRole. The markers of the example controller:

```go
// +kubebuilder:rbac:groups=backup.example.com,resources=backuppolicies,verbs=get;list;watch;patch
// +kubebuilder:rbac:groups=backup.example.com,resources=backuppolicies/status,verbs=patch
// +kubebuilder:rbac:groups="",resources=persistentvolumeclaims,verbs=get;list;watch
```

The first and the last become this, among others, in `config/rbac/role.yaml`:

```yaml
rules:
- apiGroups:
  - ""
  resources:
  - persistentvolumeclaims
  verbs:
  - get
  - list
  - watch
```

Values are separated by **semicolons**, because the comma separates arguments. `verbs=get,list` stops with `expected equals, got ""`. The generator sorts and merges rules, so the output is stable.

The generator does not look at your code. It cannot see that you call `Patch` without having the verb. The marker stands next to the code only so that a person sees both together. A test under the real role finds the gap. How roles work is in [[03 - Authorization and RBAC]].

### webhook

`webhook` writes a `ValidatingWebhookConfiguration` or a `MutatingWebhookConfiguration` from a marker:

```go
// +kubebuilder:webhook:path=/validate-backup-example-com-v1-backuppolicy,mutating=false,failurePolicy=fail,sideEffects=None,groups=backup.example.com,resources=backuppolicies,verbs=create;update,versions=v1,name=vbackuppolicy.backup.example.com,admissionReviewVersions=v1
```

`mutating` chooses the kind of object. The other arguments are fields of the webhook entry. The `path` must be the path at which your server really listens. controller-runtime derives its path from group, version and kind, so a typo here gives a webhook that always answers 404 (derived: the server is a Go `http.ServeMux`, and nothing is registered under the wrong path; not run). Service name and namespace are placeholders (`webhook-service`, `system`) that an overlay replaces, and `caBundle` is left out. The details are in [[02 - Writing Admission Webhooks]].

### applyconfiguration

Since this generator exists, `controller-gen` can write apply configurations too. It needs `+kubebuilder:ac:generate=true` on the package. Without it, the command printed nothing, wrote nothing and exited with 0. Its advantage is that it computes by itself the schema that the section "Teaching the fake client your type" needs.

With v0.23.0 the result does not compile against v0.38.0 libraries: the output imports `sigs.k8s.io/structured-merge-diff/v6`, and `managedfields.ExtractInto` of apimachinery v0.38.0 wants `v7`. This is fact 5 of the summary at work. Until a controller-tools release for Kubernetes 1.38 exists, use `applyconfiguration-gen`.

## The helpers in the API package

These generators write into the package of the types. They are tools of `k8s.io/code-generator` v0.38.0.

### deepcopy-gen

**Reads** the package or type tag. **Writes** `zz_generated.deepcopy.go`.

```go
func (in *Retention) DeepCopyInto(out *Retention) {
	*out = *in
	if in.KeepLast != nil {
		in, out := &in.KeepLast, &out.KeepLast
		*out = new(int32)
		**out = **in
	}
	if in.MaxAge != nil {
		in, out := &in.MaxAge, &out.MaxAge
		*out = new(metav1.Duration)
		**out = **in
	}
	return
}
```

`*out = *in` copies all fields at once. This is correct for strings and numbers, and wrong for pointers, slices and maps, which now point to the same memory. So the function repairs exactly these: for each one it allocates new memory and copies the content. A field of a plain type never appears by name. That is why adding a `string` field changes nothing in this file, and adding a slice does.

`DeepCopyObject` is the method that makes the type a `runtime.Object`:

```go
func (in *BackupPolicy) DeepCopyObject() runtime.Object {
	if c := in.DeepCopy(); c != nil {
		return c
	}
	return nil
}
```

It exists beside `DeepCopy` because an interface needs one fixed return type, and `DeepCopy` returns `*BackupPolicy`.

**What breaks without it.** The package does not compile, because a scheme accepts only `runtime.Object`:

```text
cannot use &BackupPolicy{} (value of type *BackupPolicy) as "k8s.io/apimachinery/pkg/runtime".Object value
in argument to scheme.AddKnownTypes: *BackupPolicy does not implement "k8s.io/apimachinery/pkg/runtime".Object
(missing method DeepCopyObject)
```

**What breaks if it is stale** is worse, because it compiles. The new slice is then shared between a "copy" and the object in the informer cache, and a change to the copy changes the cache. This test shows the difference between the two kinds of copy:

```go
func TestShallowCopySharesMemory(t *testing.T) {
	a := policy()
	shallow, deep := *a, a.DeepCopy()
	*a.Spec.Retention.KeepLast = 99
	a.Spec.Volumes[0].ClaimName = "changed"
	if *shallow.Spec.Retention.KeepLast != 99 || shallow.Spec.Volumes[0].ClaimName != "changed" {
		t.Error("the shallow copy should have changed too")
	}
	if *deep.Spec.Retention.KeepLast != 3 || deep.Spec.Volumes[0].ClaimName != "data" {
		t.Error("the deep copy should not have changed")
	}
}
```

### register-gen

**Reads** `+groupName`. **Writes** `zz_generated.register.go` with the names that connect Go types to API names. The central function:

```go
// Adds the list of known types to Scheme.
func addKnownTypes(scheme *runtime.Scheme) error {
	scheme.AddKnownTypes(SchemeGroupVersion,
		&BackupPolicy{},
		&BackupPolicyList{},
	)
	// AddToGroupVersion allows the serialization of client types like ListOptions.
	metav1.AddToGroupVersion(scheme, SchemeGroupVersion)
	return nil
}
```

A **scheme** is a table from group, version and kind to a Go type ([[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]). A client uses it in both directions: to choose the Go type for an answer, and to find the group and version for a Go type you pass in. If you forget to add the package to the scheme of a client, you get `no kind is registered for the type`.

The file also defines names that **other generated code uses**, and this is the usual reason for "undefined" errors:

| Name | Used by |
|---|---|
| `SchemeGroupVersion` | client-gen, informer-gen, applyconfiguration-gen |
| `Resource(string)` | lister-gen, for "not found" errors |
| `AddToScheme` | the scheme package of the clientset |
| `localSchemeBuilder` | conversion-gen, and validation-gen when it registers |

A kubebuilder project writes this file by hand (`groupversion_info.go`) and calls the first variable `GroupVersion`. If you want to run client-gen on such a package, add `SchemeGroupVersion` and `Resource` yourself, or let register-gen write the file. In v1.38 the generated file marks `SchemeGroupVersion` as deprecated in favour of `GroupVersion`, a `metav1.GroupVersion`, but the generated clients still use the old name.

### defaulter-gen

**Reads** `+k8s:defaulter-gen=TypeMeta` on the package, `+default=` on fields, and functions named `SetDefaults_<Type>` that you wrote. **Writes** `zz_generated.defaults.go`:

```go
func SetObjectDefaults_BackupPolicy(in *BackupPolicy) {
	if in.Spec.Method == "" {
		in.Spec.Method = "Snapshot"
	}
	if in.Spec.Retention.KeepLast == nil {
		var ptrVar1 int32 = 7
		in.Spec.Retention.KeepLast = &ptrVar1
	}
}
```

One function covers the whole object, however deep the fields are. The call order in a `SetObjectDefaults_` function follows the structure of the type, so you never have to call the parts yourself.

**Do you need it for a CRD?** Mostly not. The API server applies the defaults from the CRD schema, and your controller reads objects that already have them. The function is useful where there is no API server: in unit tests, in command-line tools that read a manifest, and in a mutating webhook for defaults that a schema cannot express. An extension API server needs it always.

Three traps:

- **It is not registered automatically.** register-gen's file does not mention it, and defaulter-gen writes no `init` function. Without the next lines, `scheme.Default(obj)` finds no function and does nothing. In a test the object came back unchanged, without an error.

```go
func init() {
	localSchemeBuilder.Register(RegisterDefaults)
}
```

- **`+default={}` on a struct that is not a pointer** produces code that does not compile. The generator writes a comparison with `nil`:

```text
v1/zz_generated.defaults.go:29:26: invalid operation: in.Spec.Retention == nil (mismatched types Retention and untyped nil)
```

  The CRD needs this default, as shown above. The way out is `+kubebuilder:default={}`, which only `controller-gen` reads. The Go function needs no such step, because a struct that is not a pointer always exists.
- **The value is JSON.** `+default=Snapshot` stops with `Failed to unmarshal default: invalid character 'S' looking for beginning of value`. Strings need quotes. The type of the value is not checked: `+default="7"` for an `int32` is written as it stands, and the compiler refuses it.

### conversion-gen

**Reads** `+k8s:conversion-gen=<package>` in `doc.go`. The named package is the *peer*. In Kubernetes itself the peer is the internal version. In a CRD project it is your **hub**, normally the storage version. Here `v1alpha1` names `v1`. **Writes** two functions for each pair of types with the same name, one in each direction.

```go
func autoConvert_v1alpha1_BackupPolicySpec_To_v1_BackupPolicySpec(in *BackupPolicySpec, out *v1.BackupPolicySpec, s conversion.Scope) error {
	out.Schedule = in.Schedule
	out.Suspend = (*bool)(unsafe.Pointer(in.Suspend))
	// WARNING: in.Keep requires manual conversion: does not exist in peer-type
	// WARNING: in.Claims requires manual conversion: does not exist in peer-type
	return nil
}
```

Fields with the same name and a compatible type are assigned. `Suspend` is converted with `unsafe.Pointer`, which means that both objects share the memory of the pointer afterwards. It is fast, and it is safe only because the source is normally thrown away. If you keep both, copy first, or generate with `--skip-unsafe`.

`Keep` and `Claims` have no partner in `v1`. The generator does not guess. It leaves a comment, does **not** write the public function `Convert_v1alpha1_BackupPolicySpec_To_v1_BackupPolicySpec`, and prints:

```text
E1229 16:20:40.264698  762454 conversion.go:792] Warning: could not find nor generate a final Conversion function for example.com/backup/api/v1alpha1.BackupPolicySpec -> example.com/backup/api/v1.BackupPolicySpec
E1229 16:20:40.264737  762454 conversion.go:793]   the following fields need manual conversion:
E1229 16:20:40.264740  762454 conversion.go:795]       - Keep
E1229 16:20:40.264742  762454 conversion.go:795]       - Claims
```

The exit code is still 0. But the other generated functions call the missing one, so the package does not compile (`undefined: Convert_v1alpha1_BackupPolicySpec_To_v1_BackupPolicySpec`). This is the design: a field that nobody thought about becomes a compiler error and not lost data. You write the missing function in a normal file, and it calls the generated half:

```go
// Convert_v1alpha1_BackupPolicySpec_To_v1_BackupPolicySpec moves Keep and Claims to their v1 fields.
func Convert_v1alpha1_BackupPolicySpec_To_v1_BackupPolicySpec(in *BackupPolicySpec, out *v1.BackupPolicySpec, s conversion.Scope) error {
	if err := autoConvert_v1alpha1_BackupPolicySpec_To_v1_BackupPolicySpec(in, out, s); err != nil {
		return err
	}
	out.Retention.KeepLast = in.Keep
	out.Volumes = make([]v1.VolumeSource, 0, len(in.Claims))
	for _, name := range in.Claims {
		out.Volumes = append(out.Volumes, v1.VolumeSource{ClaimName: name})
	}
	return nil
}
```

> [!warning] The safety net has a hole
> Once your function exists, the generator is satisfied. If someone later adds another field to only one version, the `// WARNING` comment appears in the `autoConvert_` function, but nothing fails any more, and no message is printed. Read the diff of this file, and test round trips.

The other direction loses `method`, `maxAge`, `maxSize` and `exclude`, because `v1alpha1` has no place for them. How to preserve such data, and how to serve the conversion to the API server, is the subject of [[03 - Conversion Webhooks and Moving a Type Through Versions]].

### validation-gen

`validation-gen` is the newest of these tools. It turns tags such as `+k8s:minimum=1` into Go validation code. Kubernetes uses it for its own APIs, where it replaces handwritten validation step by step. This **declarative validation** has been stable since v1.36 (KEP-5073). The documentation page addresses "Kubernetes contributors and authors of extension API servers".

> [!warning] In a CRD project these tags do not run in the API server
> For a custom resource, the API server knows only the CRD. A `+k8s:` tag has an effect there only if `controller-gen` translates it. Version v0.23.0 knows `required`, `optional`, `immutable`, `minimum`, `maximum`, `maxItems`, `enum`, `listType` and `listMapKey`. Every other tag, such as `+k8s:maxLength` or `+k8s:format`, is ignored without a message.

So what is it good for outside the main repository? It gives you the same rules as a Go function, which you can call in an extension API server, in a webhook, or in a tool that checks manifests offline.

**Reads** the package tag `+k8s:validation-gen=`, which chooses the root types. The values are `*`, `TypesWithField=<field>` and `TypesWithSuffix=<suffix>`. The value `TypeMeta`, which works for defaulter-gen, is refused with `unknown value for package tag "k8s:validation-gen": "TypeMeta"`. **Writes** `zz_generated.validations.go`. The part for `keepLast`:

```go
	{ // field Retention.KeepLast
		fn := func(
			fldPath *field.Path,
			obj, oldObj *int32,
			oldValueCorrelated bool) (errs field.ErrorList) {
			// don't revalidate unchanged data
			if oldValueCorrelated && op.Type == operation.Update {
				if obj == oldObj || (obj != nil && oldObj != nil && *obj == *oldObj) {
					return nil
				}
			}
			// call field-attached validations
			earlyReturn := false
			// optional fields with default values are effectively required
			if e := validate.RequiredPointer(ctx, op, fldPath, obj, oldObj).MarkShortCircuit(); len(e) != 0 {
				errs = append(errs, e...)
				earlyReturn = true
			}
			if earlyReturn {
				return // do not proceed
			}
			if e := validate.Minimum(ctx, op, fldPath, obj, oldObj, 1); len(e) != 0 {
				errs = append(errs, e...)
			}
			return
		}
		oldVal := safe.Field(oldObj,
			func(oldObj *Retention) *int32 {
				return oldObj.KeepLast
			})
		errs = append(errs, fn(fldPath.Child("keepLast"), obj.KeepLast, oldVal, oldObj != nil)...)
	}
```

This shape has reasons:

- **The anonymous function** lets the code for every field use the same short names `obj` and `oldObj`, and lets it `return` early without leaving the outer function.
- **"Don't revalidate unchanged data"** is **ratcheting**. On an update, a value that did not change is not checked again. Without it, a rule that you tighten today would block every later update of an old object, even one that only adds a label.
- **`earlyReturn`** avoids follow-up errors. If a required value is missing, a second message about its minimum would only confuse.
- **"Optional fields with default values are effectively required"** is a consequence of defaulting: validation runs after it, so an absent value is a bug. The practical result is that you must apply the defaults *before* you call this function on an object that did not come from the API server.

#### State in v1.38 outside the main repository

`kube_codegen.sh` runs `validation-gen` for every package that has the tag, so it looks supported. The obvious configuration for a CRD project, `+k8s:validation-gen=TypesWithField=TypeMeta`, does not work with v0.38.0. Two things go wrong, both seen in test runs with the package list that the script passes:

1. **A type with `metav1.ObjectMeta` gives code that does not compile.** The script passes `k8s.io/apimachinery/pkg/apis/meta/v1` as a read-only package, so the generator assumes that this package holds the validation functions of its types. They are in the sub-package `validation`:

```text
v1/zz_generated.validations.go:65:31: undefined: metav1.Validate_ObjectMeta
```

2. **A type with `[]metav1.Condition` stops the generator.** `Condition` got a `+k8s:customValidation` tag in v1.38, and the generator looks for the handwritten function in the wrong package. `+k8s:opaqueType` on the field did not help:

```text
failed to generate validations: field k8s.io/apimachinery/pkg/apis/meta/v1.Condition.lastTransitionTime:
tag "k8s:beta": tag "k8s:customValidation": +k8s:customValidation: expected hand-written function
k8s.io/apimachinery/pkg/apis/meta/v1.ValidateCustom_Condition_LastTransitionTime was not found
```

What works with the unchanged script is to start below the metadata, at the spec. This is why `doc.go` in the example has these two lines:

```go
// +k8s:validation-gen=TypesWithSuffix=Spec
// +k8s:validation-gen-scheme-registry=nil
```

`TypesWithSuffix=Spec` makes `BackupPolicySpec` the root type. `scheme-registry=nil` switches off the registration in the scheme, which is possible only for whole objects. You call `Validate_BackupPolicySpec` yourself. For custom resources you lose nothing by this: the API server already validates `metadata`.

> [!question] Verify against current documentation
> This describes v0.38.0 only. Before you design around it, run the generator of your own version on a type with `metadata` and conditions, and compile the result.

The generated code also needs apimachinery v0.37.0 or later, because it calls `MarkShortCircuit`. With v0.36.0 it did not compile. The other helpers of the example compiled even with v0.33.0. For a published API module this is a cost, see below.

## The client packages

### client-gen

**Reads** `+genclient` on a type. **Writes** a *clientset*: one Go client for each group and version, and a fake of each. For one kind:

```go
// newBackupPolicies returns a BackupPolicies
func newBackupPolicies(c *BackupV1Client, namespace string) *backupPolicies {
	return &backupPolicies{
		gentype.NewClientWithListAndApply[*apiv1.BackupPolicy, *apiv1.BackupPolicyList, *applyconfigurationapiv1.BackupPolicyApplyConfiguration](
			"backuppolicies",
			c.RESTClient(),
			scheme.ParameterCodec,
			namespace,
			func() *apiv1.BackupPolicy { return &apiv1.BackupPolicy{} },
			func() *apiv1.BackupPolicyList { return &apiv1.BackupPolicyList{} },
		),
	}
}
```

The generic type `gentype.ClientWithListAndApply` holds all the HTTP code. The generated file supplies what generics cannot know: the resource name in the URL, constructors for empty objects, and the codec. The interface beside it lists the methods `Create`, `Update`, `UpdateStatus`, `Delete`, `DeleteWithResult`, `DeleteCollection`, `Get`, `List`, `Watch`, `Patch`, `Apply` and `ApplyStatus`.

Tags change the list:

| Tag | Effect |
|---|---|
| `+genclient:nonNamespaced` | `BackupPolicies()` takes no namespace. Must match `scope: Cluster` in the CRD. |
| `+genclient:noStatus` | No `UpdateStatus` and `ApplyStatus` |
| `+genclient:onlyVerbs=`, `:skipVerbs=`, `:readonly`, `:noVerbs` | Fewer methods |
| `+genclient:method=GetScale,verb=get,subresource=scale,result=k8s.io/api/autoscaling/v1.Scale` | An extra method, here for a subresource |

If you use neither `noStatus` nor a status subresource in the CRD, the code compiles and `UpdateStatus` fails at run time with 404 (derived: the path `/status` is not served). The generator does not compare the two.

**Names come from directories.** The last directory must be the version and the one above it the group. `api/v1` in the example gives packages named `typed/api/v1`, while the *method* name `BackupV1()` comes from `+groupName`. `kube_codegen.sh` accepts only version directories such as `v1`, `v1beta2` or `v1alpha1`. For a directory `v1stable` it generated nothing and returned 0.

> [!warning] Two generators, two ideas of the plural
> client-gen and controller-gen each compute the plural of a kind with their own rules. If they differ, the client calls a URL that the CRD does not serve, and every request returns 404. The results for fifteen test kinds agreed for `Proxy`, `Gateway`, `Hash`, `Status`, `Quota`, `Shelf` and `Bonus`, and differed for these:
>
> | Kind | controller-gen (CRD) | client-gen (URL) |
> |---|---|---|
> | `Index` | `indices` | `indexes` |
> | `Matrix` | `matrices` | `matrixes` |
> | `Series` | `series` | `serieses` |
> | `Datum` | `data` | `datums` |
> | `Person` | `people` | `persons` |
> | `Metadata` | `metadata` | `metadatas` |
> | `Chassis` | `chassis` | `chassises` |
> | `Endpoints` | `endpoints` | `endpointses` |
>
> Change one side to match the other: either `+kubebuilder:resource:path=indexes` on the type, or `--plural-exceptions Index:Indices` for `kube::codegen::gen_client`. Never change the CRD of an API that is already in use, because its name contains the plural.

### lister-gen

**Reads** `+genclient`, and skips types without the verbs `get` and `list`. **Writes** a **lister**: a typed read interface over an informer's cache.

```go
// BackupPolicyNamespaceLister helps list and get BackupPolicies.
// All objects returned here must be treated as read-only.
type BackupPolicyNamespaceLister interface {
	// List lists all BackupPolicies in the indexer for a given namespace.
	// Objects returned here must be treated as read-only.
	List(selector labels.Selector) (ret []*apiv1.BackupPolicy, err error)
	// Get retrieves the BackupPolicy from the indexer for a given namespace and name.
	// Objects returned here must be treated as read-only.
	Get(name string) (*apiv1.BackupPolicy, error)
	BackupPolicyNamespaceListerExpansion
}
```

There is no context and no option, because nothing is sent. The comment is a contract: the pointer you get is the one in the cache. Call `DeepCopy` before you change anything.

### informer-gen

**Reads** `+genclient`, and skips types without `list` and `watch`. **Writes** a *shared informer factory* and one informer for each kind. The factory keeps one informer for each Go type, so ten callers cause one watch. An excerpt of the constructor:

```go
func (f *backupPolicyInformer) defaultInformer(client versioned.Interface, resyncPeriod time.Duration) cache.SharedIndexInformer {
	return NewTypedBackupPolicyInformerWithOptions(client, f.namespace, internalinterfaces.InformerOptions{ResyncPeriod: resyncPeriod, Indexers: cache.Indexers{cache.NamespaceIndex: cache.MetaNamespaceIndexFunc}, InformerName: f.factory.InformerName(), TweakListOptions: f.tweakListOptions})
}
```

It connects the three generated parts: the informer lists and watches with the *clientset*, fills an index by namespace, and the *lister* reads from that index. This is also the order of dependency: informers need the clientset and the listers. How informers work is in [[01 - Controllers, Informers and the Reconciliation Loop]].

In v1.38 the generated informer also has `TypedInformer()`, with event handlers that receive `*BackupPolicy` and not `interface{}`.

The factory starts only informers that somebody asked for **before** the start. Calling `.Lister()` or `.Informer()` is what registers one. If you start the factory first and ask for the lister later, the lister stays empty for ever and reports no error, until you start the factory again (derived from the generated `factory.go`).

### applyconfiguration-gen

**Reads** all types that are reachable from a type with `+genclient`. **Writes** for each struct a twin in which every field is a pointer, a slice or a map:

```go
type BackupPolicySpecApplyConfiguration struct {
	// Schedule is a cron expression in UTC.
	Schedule *string `json:"schedule,omitempty"`
	// Suspend stops new copies. Existing copies stay.
	Suspend *bool `json:"suspend,omitempty"`
	// Method says how the data is copied.
	Method *apiv1.CopyMethod `json:"method,omitempty"`
	// Retention says which copies are kept.
	Retention *RetentionApplyConfiguration `json:"retention,omitempty"`
	// Volumes lists the claims to copy.
	Volumes []VolumeSourceApplyConfiguration `json:"volumes,omitempty"`
}
```

The reason is the meaning of server-side apply. An apply request is a list of the fields you want to own ([[06 - Declarative Management and Server-Side Apply]]). A normal Go struct cannot leave out a field that has no `omitempty`. This example is a test, so its output is checked:

```go
func Example_zeroValues() {
	yes := true
	typed := backupv1.BackupPolicySpec{Suspend: &yes}
	apply := backupv1ac.BackupPolicySpec().WithSuspend(true)
	for _, v := range []any{typed, apply} {
		out, _ := json.Marshal(v)
		fmt.Println(string(out))
	}
	// Output:
	// {"schedule":"","suspend":true,"retention":{},"volumes":null}
	// {"suspend":true}
}
```

Sent as an apply, the first line would claim `schedule` and `volumes` with empty values. The second claims exactly one field.

The `With…` functions exist because you cannot write `&true` in Go, and so that calls can be chained. `WithVolumes` *appends* when it is called twice, `WithSpec` replaces.

Types from other API groups need a hint. If your spec contains a `corev1.LocalObjectReference`, the generator does not know that client-go has a twin for it. It uses the normal struct, without a message, and the zero-value problem is back inside that field. Pass the mapping:

```bash
kube::codegen::gen_client --with-applyconfig \
    --applyconfig-externals "k8s.io/api/core/v1.LocalObjectReference:k8s.io/client-go/applyconfigurations/core/v1" \
    ...
```

The common `metav1` types, such as `ObjectMeta` and `Condition`, are already in the built-in list.

#### Teaching the fake client your type

The first test of the example program failed like this (one long line, wrapped here):

```text
failed to create manager for existing fields: failed to convert new object
(shop/stale; backup.example.com/v1, Kind=BackupPolicy) to smd typed:
schema error: no type found matching: com.example.backup.api.v1.BackupPolicy
```

The generated fake clientset has a real implementation of server-side apply. To merge, it needs a *schema*: which lists have keys, which maps are atomic. It looks for this schema in `applyconfiguration/internal/internal.go`. By default the generator writes a file that knows no type at all.

You supply it with the flag `--applyconfig-openapi-schema`. The chain has three steps, and `k8s.io/sample-controller` does the same:

1. `kube::codegen::gen_openapi` runs `openapi-gen`, which writes Go code with an OpenAPI definition for each type. It needs `+k8s:openapi-gen=true` and `+k8s:openapi-model-package=com.example.backup.api.v1` in `doc.go`. The second tag sets the name under which the type is looked up.
2. A small program of your own prints these definitions as one JSON document:

```go
func main() {
	defs := openapi.GetOpenAPIDefinitions(func(name string) spec.Ref {
		return spec.MustCreateRef("#/definitions/" + name)
	})
	schemas := make(map[string]spec.Schema, len(defs))
	for name, def := range defs {
		schemas[name] = def.Schema
		if v2, ok := def.Schema.Extensions[common.ExtensionV2Schema].(spec.Schema); ok {
			schemas[name] = v2
		}
	}
	doc := spec.Swagger{SwaggerProps: spec.SwaggerProps{
		Swagger:     "2.0",
		Info:        &spec.Info{InfoProps: spec.InfoProps{Title: "backup", Version: "unversioned"}},
		Definitions: schemas,
	}}
	if err := json.NewEncoder(os.Stdout).Encode(doc); err != nil {
		log.Fatal(err)
	}
}
```

3. `gen_client` gets the file. `internal.go` then contains, among others:

```text
    - name: volumes
      type:
        list:
          elementType:
            namedType: com.example.backup.api.v1.VolumeSource
          elementRelationship: associative
          keys:
          - claimName
```

With a schema the generator also writes `ExtractBackupPolicy(obj, fieldManager)`. It returns only the fields that this manager owns, which is what you need to change one of them and apply again. The generated comment on `NewClientset` says that support for CRDs is missing. With an embedded schema, apply worked for the example.

## kube_codegen.sh

`kube_codegen.sh` is the supported way to run the code-generator tools. The older `generate-groups.sh` only prints an error now. It is a library of shell functions, which you load with `source` into a script of your own. This is the whole script of the example:

```bash
#!/usr/bin/env bash
set -o errexit -o nounset -o pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
CODEGEN_VERSION=v0.38.0
CONTROLLER_GEN_VERSION=v0.23.0
HEADER="${ROOT}/hack/boilerplate.go.txt"

cd "${ROOT}"
CODEGEN_DIR="$(go mod download -json "k8s.io/code-generator@${CODEGEN_VERSION}" | sed -n 's/^\t"Dir": "\(.*\)",$/\1/p')"
source "${CODEGEN_DIR}/kube_codegen.sh"

kube::codegen::gen_helpers --boilerplate "${HEADER}" "${ROOT}/api"
kube::codegen::gen_register --boilerplate "${HEADER}" "${ROOT}/api"
kube::codegen::gen_openapi \
    --output-dir "${ROOT}/client/openapi" \
    --output-pkg example.com/backup/client/openapi \
    --output-model-name-file zz_generated.model_name.go \
    --report-filename "${ROOT}/hack/openapi-violations.list" \
    --update-report \
    --boilerplate "${HEADER}" \
    "${ROOT}/api"
SCHEMA="$(mktemp)"
trap 'rm -f "${SCHEMA}"' EXIT
go run ./client/openapi/models-schema > "${SCHEMA}"

kube::codegen::gen_client \
    --with-watch \
    --with-applyconfig \
    --applyconfig-openapi-schema "${SCHEMA}" \
    --one-input-api api \
    --output-dir "${ROOT}/client" \
    --output-pkg example.com/backup/client \
    --boilerplate "${HEADER}" \
    "${ROOT}"

controller_gen=(go run "sigs.k8s.io/controller-tools/cmd/controller-gen@${CONTROLLER_GEN_VERSION}")
"${controller_gen[@]}" crd paths=./api/... output:crd:dir=config/crd
"${controller_gen[@]}" rbac:roleName=backup-controller webhook paths=./internal/... \
    output:rbac:dir=config/rbac output:webhook:dir=config/webhook
```

Its functions:

| Function | Finds packages by | Runs |
|---|---|---|
| `gen_helpers` | the package tag of each tool | deepcopy-gen, validation-gen, defaulter-gen, conversion-gen |
| `gen_register` | `+groupName` | register-gen |
| `gen_openapi` | `+k8s:openapi-gen` | openapi-gen |
| `gen_client` | `+genclient` | applyconfiguration-gen, client-gen, lister-gen, informer-gen |

What it does that you may not expect (all from reading the script at v0.38.0):

- **It installs the tools with `go install` into `$GOBIN`**, or `$GOPATH/bin`, and overwrites what is there. The version comes from the directory of the script: `go install` runs inside that module. The example therefore takes the script from the module cache at a pinned version. If you copy the script into your repository, `go install` runs inside your own module, and that module decides the version.
- **It finds packages with `grep`**, by tag. It does not know `doc.go`. If the tag is in the wrong file, it announces `Generating deepcopy code for 1 targets`, and the tool then writes nothing.
- **It deletes before it writes.** `gen_helpers` removes every `zz_generated.deepcopy.go` below the input directory, and likewise for the other names. `gen_client` removes files with the header `Code generated by client-gen. DO NOT EDIT.` This is how files of deleted types disappear. It is also why a generator that fails half-way leaves a package that does not compile: fix the cause and run again.
- **Order matters.** The apply configurations come before the clients, which import them, and listers before informers. `gen_helpers` and `gen_register` must come before `gen_client`, and before anything that compiles the API package, such as the schema program.
- **`gen_openapi` fails by default.** Without `--report-filename` it compares the list of API rule violations with an empty file. The list always contains 12 entries from apimachinery itself, so the function ends with `API rule check failed for /dev/null: new reported violations`. Give it a file in the repository and `--update-report`. CI then shows any new violation of your own as a diff.
- **Forgetting `--output-pkg` in `gen_client`** prints `--output-pkg is required` but does not stop the function, unlike the other two checks (derived from the script, not run).

The tools load your packages with the Go toolchain, so the working directory must be inside a module or workspace that can see them. From elsewhere you get `no required module provides package example.com/backup/api/v1`. With several modules in one repository, `go.work` solves this.

## One task, three clients

The task: suspend every policy in a namespace whose last success is older than a limit. The program must own only the field `spec.suspend`. It is written three times in `internal/suspend/`.

**With the generated client**, reading from the lister and writing with an apply configuration:

```go
// SuspendStale suspends the policies of a namespace whose last success is before limit.
func (s *Typed) SuspendStale(ctx context.Context, namespace string, limit time.Time) (int, error) {
	policies, err := s.lister.BackupPolicies(namespace).List(labels.Everything())
	if err != nil {
		return 0, err
	}
	n := 0
	for _, p := range policies {
		if !stale(p, limit) {
			continue
		}
		cfg := backupv1ac.BackupPolicy(p.Name, p.Namespace).
			WithUID(p.UID).
			WithSpec(backupv1ac.BackupPolicySpec().WithSuspend(true))
		_, err := s.client.BackupV1().BackupPolicies(namespace).Apply(ctx, cfg, metav1.ApplyOptions{FieldManager: FieldManager, Force: true})
		if err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}
```

`WithUID` protects against a stale cache. If the policy was deleted in the meantime, an apply without it would try to *create* one. With a UID in the request, the API server answers with a conflict (`uid mismatch`, from `apiserver/pkg/endpoints/handlers/patch.go`).

**With controller-runtime**, only the reading and the call change:

```go
func (s *Runtime) SuspendStale(ctx context.Context, namespace string, limit time.Time) (int, error) {
	var policies backupv1.BackupPolicyList
	if err := s.client.List(ctx, &policies, client.InNamespace(namespace)); err != nil {
		return 0, err
	}
	n := 0
	for i := range policies.Items {
		p := &policies.Items[i]
		if !stale(p, limit) {
			continue
		}
		cfg := backupv1ac.BackupPolicy(p.Name, p.Namespace).
			WithUID(p.UID).
			WithSpec(backupv1ac.BackupPolicySpec().WithSuspend(true))
		if err := s.client.Apply(ctx, cfg, client.FieldOwner(FieldManager), client.ForceOwnership); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}
```

The same function reads from a cache if the client came from a manager, and from the API server if it came from `client.New`, as in the test. It needs the Go types and a scheme, and no clientset, lister or informer. The apply configuration is still the generated one.

**With the dynamic client** there is no generated code at all:

```go
	for _, p := range list.Items {
		text, found, err := unstructured.NestedString(p.Object, "status", "lastSuccessTime")
		if err != nil {
			return n, err
		}
		if !found {
			continue
		}
		last, err := time.Parse(time.RFC3339, text)
		if err != nil {
			return n, fmt.Errorf("policy %s/%s: %w", namespace, p.GetName(), err)
		}
		if !last.Before(limit) {
			continue
		}
		cfg := &unstructured.Unstructured{Object: map[string]interface{}{
			"apiVersion": "backup.example.com/v1",
			"kind":       "BackupPolicy",
			"metadata":   map[string]interface{}{"name": p.GetName(), "namespace": namespace, "uid": string(p.GetUID())},
			"spec":       map[string]interface{}{"suspend": true},
		}}
		if _, err := policies.Apply(ctx, p.GetName(), cfg, metav1.ApplyOptions{FieldManager: FieldManager, Force: true}); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
```

Field names are now strings. A typo in `lastSuccessTime` compiles, `found` is false for every object, and the program reports success and does nothing.

| | Generated clientset | controller-runtime client | Dynamic client |
|---|---|---|---|
| Needs for your type | Types, and about 3,200 lines of generated client code in the example (without the OpenAPI definitions) | Types with deep copy and registration | Nothing |
| Where a wrong field name is found | Compiler | Compiler | At run time, or never |
| Reads | Explicit: client asks the server, lister reads the cache | One interface, the construction decides | Server; `dynamicinformer` for a cache |
| Plural and scope | Fixed at generation time | Discovery at run time (RESTMapper) | You write them |
| A type that is unknown at build time | Impossible | With `Unstructured` | Its purpose |
| Fake for tests | Generated. Apply works if you embed a schema | One fake for all types. Not usable with v0.38.0 libraries yet | Applying a custom resource failed, see below |
| Who should choose it | Libraries, extension API servers, programs without controller-runtime, published clients for other teams | Controllers and operators | Tools that work on any type, such as backup or policy tools |

**Rule of thumb:** a controller for your own type, built on controller-runtime, does not need client-gen, lister-gen or informer-gen. Generate apply configurations, because server-side apply is hard to do correctly without them. Generate a clientset when somebody outside your controller asks for one. You can test this rule on your project: delete the client directory and see what stops compiling.

### Testing the three

The generated fake needs no server. This helper wires informer, lister and client together:

```go
func newTyped(t *testing.T, client versioned.Interface) *Typed {
	ctx, cancel := context.WithCancel(context.Background())
	factory := externalversions.NewSharedInformerFactoryWithOptions(client, 0, externalversions.WithNamespace("shop"))
	s := NewTyped(client, factory.Backup().V1().BackupPolicies())
	factory.StartWithContext(ctx)
	t.Cleanup(func() {
		cancel()
		factory.Shutdown()
	})
	if err := factory.WaitForCacheSyncWithContext(ctx).AsError(); err != nil {
		t.Fatal(err)
	}
	return s
}
```

The order in `t.Cleanup` matters. `Shutdown` waits until all informers have stopped, and they stop only when the context is cancelled. The first version of this test called them in the other order and hung until it was killed.

```go
func TestTyped(t *testing.T) {
	ctx := context.Background()
	client := fake.NewClientset(objects()...)
	n, err := newTyped(t, client).SuspendStale(ctx, "shop", limit)
	if err != nil || n != 1 {
		t.Fatalf("n=%d err=%v", n, err)
	}
	got, err := client.BackupV1().BackupPolicies("shop").Get(ctx, "stale", metav1.GetOptions{})
	if err != nil || got.Spec.Suspend == nil || !*got.Spec.Suspend || got.Spec.Schedule == "" {
		t.Fatalf("got %+v, err=%v", got.Spec, err)
	}
}
```

The fake of the dynamic client could not do it. It answered `unable to find api field in struct Unstructured for the json field "metadata"`, because it treats an apply as a strategic merge patch. So the test for all three variants runs against a real API server, which also tests the generated CRD. The result, without the subtest summary:

```text
=== RUN   TestRealAPIServer
=== RUN   TestRealAPIServer/typed
    envtest_test.go:90: Apply {"f:spec":{"f:suspend":{}}}
=== RUN   TestRealAPIServer/runtime
    envtest_test.go:90: Apply {"f:spec":{"f:suspend":{}}}
=== RUN   TestRealAPIServer/dynamic
    envtest_test.go:90: Apply {"f:spec":{"f:suspend":{}}}
=== NAME  TestRealAPIServer
    envtest_test.go:105: BackupPolicy.backup.example.com "bad" is invalid: [spec.method: Unsupported value: "Tape": supported values: "Files", "Snapshot", spec.volumes[1]: Duplicate value: {"claimName":"data"}]
--- PASS: TestRealAPIServer (3.98s)
```

The logged lines are the `managedFields` entries of the program. All three variants own `spec.suspend` and nothing else, so another tool can go on managing the rest of the policy.

## Keeping generated files honest

Commit the generated files. Consumers of a Go module cannot run your generators, `go get` runs no scripts, and a reviewer should see what a new marker does. The price is that a file can be stale or edited by hand. So CI must generate again and compare:

```bash
#!/usr/bin/env bash
set -o errexit -o nounset -o pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

cp -a "${ROOT}/." "${TMP}"
"${TMP}/hack/update-codegen.sh"

if ! diff -Naupr "${ROOT}" "${TMP}"; then
    echo "generated files are out of date, run hack/update-codegen.sh" >&2
    exit 1
fi
echo "generated files are up to date"
```

It works on a copy, so a developer can run it without losing changes. For the test, `maxItems` in `types.go` was changed from 16 to 32 without generating. The script ended with exit code 1 and this diff (shortened):

```text
-			if e := validate.MaxItems(ctx, op, fldPath, obj, oldObj, 16).MarkShortCircuit(); len(e) != 0 {
+			if e := validate.MaxItems(ctx, op, fldPath, obj, oldObj, 32).MarkShortCircuit(); len(e) != 0 {
...
-                maxItems: 16
+                maxItems: 32
generated files are out of date, run hack/update-codegen.sh
```

In a CI job on a clean checkout, `hack/update-codegen.sh && git diff --exit-code` is shorter, but it misses *new* files. Add `git status --porcelain` and fail if it prints anything.

For this to be stable, the output must depend on the source only:

- **Pin the tools** in the script, by version. `@latest` breaks CI on the day of a release. The version of `controller-gen` also appears in an annotation of each CRD.
- **Pin the tools apart from your program.** `controller-gen` v0.23.0 is built on v0.37.0 libraries and your code on v0.38.0. In a common `go.mod`, Go would choose one version for both. `go run <package>@<version>` uses the `go.mod` of the tool itself.
- **No year in the file header.** The code-generator tools replace the word `YEAR` in the boilerplate file with the current year, so the check would fail on 1 January. Kubernetes itself now writes "Copyright The Kubernetes Authors".

## Publishing an API module

If other teams write programs for your API, they import your types. What they get with them is decided by your `go.mod`. Go selects one version of each module for the whole program: the highest that anyone requires (*minimal version selection*). A requirement in your API module is therefore a requirement for every consumer.

Put the types in their own module. This is the complete list of direct dependencies of `api/go.mod`:

```text
module example.com/backup/api

go 1.27.0

require k8s.io/apimachinery v0.38.0
```

The three modules of the example, counted with `go list -deps`, use code from this many modules, their own included:

| Module | Modules used | Contains |
|---|---|---|
| `example.com/backup/api` | 14 | Types and helpers. Needs only apimachinery. |
| `example.com/backup/client` | 37 | Clients. Adds client-go and its dependencies. |
| `example.com/backup` | 53 | The controller. Adds controller-runtime. |

Rules for the API module, with their reasons:

- **Only `k8s.io/apimachinery`**, and `k8s.io/api` if you embed built-in types. A `Webhook` or `SetupWithManager` method on the type would pull controller-runtime into every consumer. Keep such code in the controller, as `internal/controller` does here with the validator.
- **Require the lowest version that works**, not the newest. The warning at the top of this chapter shows what a forced upgrade does: a program that uses the fake client of controller-runtime v0.25.3 stops compiling when some dependency requires apimachinery v0.38.0. The example requires v0.38.0 because it was generated and tested with it. Its types and helpers also compiled with v0.33.0, except for the validation functions, which need v0.37.0. This alone is a reason to keep validation functions out of a widely used API module.
- **The `go` line is a requirement too.** `go mod init` wrote `go 1.27.4`, the version of the machine. A consumer with Go 1.27.0 would have to download a newer toolchain. State the lowest version you need, which here is 1.27.0, because apimachinery v0.38.0 itself requires it.
- **`replace` lines do not travel.** Go ignores them, and `go.work` as well, in a dependency. `client/go.mod` requires `example.com/backup/api v0.0.0` and works in the repository only because of its `replace`. Before a release, put the real version of the API module there. Test with `GOWORK=off`.
- **Tag each module with its path**: `api/v1.4.0` and `client/v1.4.0`, the API first.

**Two kinds of version** meet here. The *API version* is the directory `v1`, and the *module version* is the tag. They are independent. Adding `api/v2alpha1` is a minor release of the module. Removing the package `v1alpha1` breaks the programs that import it, so it needs a new major version of the module, or a clear statement that alpha packages have no guarantee. Kubernetes does the latter by staying at `v0.x`.

Some changes are safe for the API and still break Go programs. Changing `KeepLast int32` to `*int32` can leave the JSON as it was, and every caller must change its code. A new field breaks composite literals without field names, and changed method sets in a generated client interface break handwritten fakes. State in the README what you promise.

Finally, publish the CRD YAML with the same tag. A consumer whose Go types are newer than the installed CRD loses the new fields on every write, because the API server prunes them ([[01 - Custom Resources and CRDs]]).

## Worked examples

> [!info] How these examples were built
> Both were run. The first is the diff after one change to a copy of the example. The second combines generated files with the output of the tests.

### 1. Adding one field

You add `Compress *bool` with `+optional` and `+default=true` to `BackupPolicySpec` and run `hack/update-codegen.sh`. What changes, and why:

| File | Change | Reason |
|---|---|---|
| `zz_generated.deepcopy.go` | A new `if in.Compress != nil` block | A pointer needs its own memory |
| `zz_generated.defaults.go` | A new `if in.Spec.Compress == nil` block | `+default` |
| `zz_generated.validations.go` | Only a comment: `field BackupPolicySpec.Compress has no validation` | No `+k8s:` tag |
| `zz_generated.conversion.go` | `// WARNING: in.Compress requires manual conversion` in the direction to `v1alpha1` | No partner. **The build still passes**, because the handwritten function exists. |
| `backuppolicyspec.go` (apply configuration) | A pointer field and `WithCompress` | Reachable from a `+genclient` type |
| Embedded schema and OpenAPI definitions | One more field | They describe every field |
| Clientset, lister, informer | Nothing | They know kinds, not fields |
| CRD | A property with `default: true` | `+default` |

The row to remember is the conversion. Nothing fails, and a client that reads and writes through `v1alpha1` now drops the field.

### 2. One rule in two places

The rule "at least one copy" is one line, `+k8s:minimum=1`. It ends up in two places.

1. `controller-gen` writes `minimum: 1` into the CRD. The API server checks it on every create and update, whatever client is used. Only a stored value that an update leaves unchanged may keep an old violation.
2. `validation-gen` writes the call `validate.Minimum(…, 1)`. The webhook of the example calls the generated function:

```go
func validate(ctx context.Context, op operation.Operation, p *backupv1.BackupPolicy, old *backupv1.BackupPolicySpec) error {
	errs := backupv1.Validate_BackupPolicySpec(ctx, op, field.NewPath("spec"), &p.Spec, old)
	if len(errs) == 0 {
		return nil
	}
	return apierrors.NewInvalid(backupv1.SchemeGroupVersion.WithKind("BackupPolicy").GroupKind(), p.Name, errs)
}
```

The test of the validator printed:

```text
BackupPolicy.backup.example.com "nightly" is invalid: spec.retention.keepLast: Invalid value: 0: must be greater than or equal to 1
```

For this rule the webhook adds nothing: the API server refuses the object after mutating admission, in schema validation, before a validating webhook is called. The Go function pays off in a program that checks manifests in CI before they reach any cluster, and for tags that `controller-gen` does not translate.

The function was called with three broken rules at once, and then as an update of the same object to itself:

```go
func TestValidation(t *testing.T) {
	ctx, path := context.Background(), field.NewPath("spec")
	bad := policy()
	*bad.Spec.Retention.KeepLast = 0
	bad.Spec.Method = "Tape"
	bad.Spec.Volumes = append(bad.Spec.Volumes, VolumeSource{ClaimName: "data"})
	errs := Validate_BackupPolicySpec(ctx, operation.Operation{Type: operation.Create}, path, &bad.Spec, nil)
	for _, e := range errs {
		t.Log(e)
	}
	if len(errs) != 3 {
		t.Errorf("got %d errors, want 3", len(errs))
	}
	errs = Validate_BackupPolicySpec(ctx, operation.Operation{Type: operation.Update}, path, &bad.Spec, bad.DeepCopy().Spec.DeepCopy())
	if len(errs) != 0 {
		t.Errorf("an unchanged spec must pass on update: %v", errs)
	}
}
```

It logged:

```text
spec.method: Unsupported value: "Tape": supported values: "Files", "Snapshot"
spec.retention.keepLast: Invalid value: 0: must be greater than or equal to 1
spec.volumes[1]: Duplicate value: {"claimName":"data"}
```

The update produced no error. This is ratcheting: nothing changed, so nothing is checked.

## Good practice

- **Rule of thumb:** generate only what someone uses. For a controller this is deep copy, registration, CRD, RBAC and apply configurations. Each further package is code that reviewers scroll past.
- **Rule of thumb:** one generator for one file. Choose either `controller-gen object` or `deepcopy-gen`, and either of the two apply configuration generators.
- **Rule of thumb:** raise generators, `k8s.io/*` libraries and controller-runtime in one commit, and generate again in it. The `structured-merge-diff` errors in this chapter come from mixing versions.
- **Rule of thumb:** turn on `--lint-rules known-tags-only,require-explicit-disablement`. The Kubernetes repository uses both rules for its own examples and for `sample-controller`.
- **Rule of thumb:** write one refusing test for each validation marker, against envtest. It is the only check that finds a misspelled marker.
- **Documented:** treat objects from a lister as read-only (the generated comment, and [[01 - Controllers, Informers and the Reconciliation Loop]]).
- **Documented:** use `kube_codegen.sh` and not the older scripts (README of `k8s.io/code-generator`).
- **Rule of thumb:** never edit a file with the line `DO NOT EDIT`. Change the source or the marker, or add a handwritten file beside it. The generators look for your functions `SetDefaults_…` and `Convert_…`.

## Failure modes

Every message in this table was produced with the versions above, except where the row says otherwise. Paths and long type names are shortened.

| Symptom | Cause | Fix |
|---|---|---|
| `*X does not implement "k8s.io/apimachinery/pkg/runtime".Object (missing method DeepCopyObject)` | Deep copy not generated, or the `:interfaces=` tag (or `object:root`) is missing on the kind or its list | Add the marker and generate |
| `undefined: localSchemeBuilder` | register-gen did not run, or the handwritten registration uses other names | Run `gen_register`, or define the names |
| `unsupported k8s:deepcopy-gen value: "pakage"` | Wrong tag value | `package`, `true` or `false` |
| No file, no message, exit code 0 | Package tag not in `doc.go`, or misspelled | Move it. Turn the lint rules on. |
| `in.Spec.Retention == nil (mismatched types Retention and untyped nil)` | `+default={}` on a struct that is not a pointer | `+kubebuilder:default={}` |
| `Failed to unmarshal default: invalid character 'S' looking for beginning of value` | String default without quotes | `+default="Snapshot"` |
| `scheme.Default` changes nothing | `RegisterDefaults` was never registered | `localSchemeBuilder.Register(RegisterDefaults)` |
| `undefined: Convert_v1alpha1_X_To_v1_X` | A field has no partner in the other version | Write the function |
| `unknown value for package tag "k8s:validation-gen": "TypeMeta"` | Value of another generator | `TypesWithField=TypeMeta`, `TypesWithSuffix=Spec` or `*` |
| `type … is in a non-included package; either add this package to validation-gen's --readonly-pkg flag, or add +k8s:opaqueType` | A field uses a type from a package that the generator was not told about | One of the two |
| `undefined: metav1.Validate_ObjectMeta`, or `ValidateCustom_Condition_LastTransitionTime was not found` | validation-gen v0.38.0 on whole objects outside the main repository | Start at the spec, see the section "validation-gen" |
| `panic: unknown tag detected: genclient:nonNamespace` | Misspelled client tag | `nonNamespaced` |
| `panic: +genclient=[true] is invalid` | Old syntax | `+genclient` alone, or no tag |
| The clientset has no method for your kind | `+genclient` misspelled or too far above the type, or an unusual version directory | Move the tag, rename the directory |
| 404 from the generated client, `kubectl` works | Different plural, or `nonNamespaced` does not match the scope (derived) | Use the same plural and scope on both sides |
| `no required module provides package …` | Generator started outside the module | Start inside it, or use `go.work` |
| `cannot use … "sigs.k8s.io/structured-merge-diff/v6/typed" … as … v7` | Generator or library built for another minor release | Align the versions |
| Fake client: `schema error: no type found matching: com.example…` | No schema embedded in the apply configurations | `--applyconfig-openapi-schema` |
| `API rule check failed for /dev/null: new reported violations` | `gen_openapi` without a report file | `--report-filename` and `--update-report` |
| `encountered struct field "Copies" without JSON tag in type "ThingSpec"` | Missing `json` tag | Add it |
| `found float, the usage of which is highly discouraged` | `float64` in the API | Use an integer in a smaller unit, `resource.Quantity` or a string |
| `cannot generate schema for any; interface type is not supported in CRD schemas` | `any` or `interface{}` in the API | An explicit type, or `apiextensionsv1.JSON` |
| `map keys must be strings or implement encoding.TextMarshaler, not int` | `map[int]…` | `map[string]…`, or a list with a key |
| `CRD for BackupPolicy.backup.example.com has no storage version` | Several versions, none marked | One `+kubebuilder:storageversion` |
| `expected equals, got ""` | Comma inside a list in an RBAC marker | Semicolons |
| An RBAC rule is missing from the role | The marker touches the `func` or `type` below it | Blank line after the marker |

## Debugging

1. **Look at the files, not at the exit code.** Run the generator and then `git status`. No change after you added a marker means that it was not read.
2. **Raise the verbosity of the code-generator tools.** With `-v 4` (or `KUBE_VERBOSE=4` for the script), validation-gen printed the line that explained the empty result:

```text
"processing" pkg="example.com/min/v1"
"  did not find required tag" tag="k8s:validation-gen"
```

3. **Run one tool alone.** The script leaves all of them in `$GOBIN`. Call the failing one with the package path, a header file and an output file name.
4. **Print to the terminal.** `controller-gen crd paths=./api/... output:stdout` shows the YAML without touching files. `output:none` only checks for errors.
5. **Compare names** when a generated client gets a 404: the resource string in the typed client against `spec.names.plural`, and the namespace argument against `spec.scope`.
6. **If generated code does not compile**, read the import block first. A `/v6` beside a `/v7`, or an old `k8s.io` path, means a version mix. Then check whether the missing name should have come from another generator.

### Where the docs and the code differ

| Topic | What the docs say | What v0.38.0 does | What it means for you |
|---|---|---|---|
| Value of `+k8s:validation-gen` | KEP-5073 shows `+k8s:validation-gen=TypeMeta`. The lint message for a missing tag also suggests "TypeMeta or false". | Accepts `*`, `TypesWithField=…`, `TypesWithSuffix=…` (`cmd/validation-gen/generators/targets.go`) | Use `TypesWithField=TypeMeta` |
| `kube_codegen.sh` and validation | A comment says that `meta/v1` is passed as read-only package for out-of-tree projects | The code generated for a type with `ObjectMeta` does not compile | Start at the spec |
| Options of `kube_codegen.sh` | The comments above the functions do not list `--applyconfig-openapi-schema` and `--output-model-name-file` | Both are accepted | Read the `case` statements |
| Fake clientset and CRDs | The generated comment on `NewClientset`: support for CRDs "is missing" | Apply works if the schema is embedded | Embed it if you test applies |

## Checklist

- [ ] Package tags are in `doc.go`, and each version directory is named like `v1` or `v1beta1`.
- [ ] Every kind and its list have a `runtime.Object` marker.
- [ ] Optional scalars are pointers, every field has a `json` tag and an explicit `optional` or `required` marker.
- [ ] A struct whose fields have defaults has the default `{}` in the CRD.
- [ ] One generator for each file, all versions pinned, no year in the header.
- [ ] `RegisterDefaults` is registered if anything calls `scheme.Default`.
- [ ] The plural in the CRD and in the generated client are the same.
- [ ] CI generates again and fails on a difference, including new files.
- [ ] CI installs the CRD into an API server and tests one refusal for each rule.
- [ ] Apply configurations have a schema if tests use the fake clientset with apply.
- [ ] The API module needs apimachinery and little else, and builds with `GOWORK=off`.

## Try it yourself

These exercises need Go and a throwaway cluster, or only envtest.

1. **Write a marker linter.** Goal: a program that prints every `// +` comment whose name is neither in the output of `controller-gen … -w` nor in a list of code-generator tags you maintain. Observe how many findings your own projects have, and how many are real mistakes.
2. **Break the conversion quietly.** Goal: add a field to `v1` only, generate, and find the smallest test that notices the loss through `v1alpha1`.
3. **Add a scale subresource.** Goal: a kind with `spec.replicas`, a CRD that serves `/scale`, and a generated client with `GetScale` and `UpdateScale`. Observe what happens when only one of the two sides has the marker.
4. **Measure your API module.** Goal: import it into an empty program and count the modules with `go list -deps`. Find out which import costs the most.

## Sources

Official Kubernetes documentation (kubernetes.io):

- Declarative API Validation: /docs/reference/using-api/declarative-validation/
- Custom Resources, section on accessing custom resources: /docs/concepts/extend-kubernetes/api-extension/custom-resources/
- Server-Side Apply: /docs/reference/using-api/server-side-apply/

Enhancement proposals: KEP-5073 "Declarative Validation" (stable in v1.36).

The GitHub repository `kubernetes/kubernetes` at tag v1.38.0, under `staging/src/k8s.io/`:

- `code-generator/kube_codegen.sh`, `README.md`, `docs/DEVELOPMENT.md`, `go.mod`
- `code-generator/cmd/`: the `main.go` and `generators/` of deepcopy-gen, defaulter-gen, conversion-gen, register-gen, client-gen (`generators/util/tags.go`), lister-gen, informer-gen, applyconfiguration-gen; `validation-gen/generators/targets.go`, `validation-gen/validators/customvalidation.go`
- `code-generator/pkg/apidefinitions/lint.go`, `spec.go`
- `apimachinery/pkg/runtime/scheme.go`, `scheme_builder.go`; `apimachinery/pkg/util/managedfields/extract.go`; `apimachinery/pkg/apis/meta/v1/types.go` and `validation/`
- `apiserver/pkg/endpoints/handlers/patch.go`; `apiextensions-apiserver/pkg/apis/apiextensions/validation/validation.go`
- `sample-controller/hack/`, `sample-controller/pkg/generated/openapi/cmd/models-schema/main.go`

Other repositories:

- The GitHub repository `kubernetes/gengo`, module `k8s.io/gengo/v2` at v2.0.0-20260408192533-25e2208e0dc3: `parser/parse.go`
- The GitHub repository `kubernetes-sigs/controller-tools` at tag v0.23.0: `pkg/markers/collect.go`, `pkg/crd/schema.go`, `pkg/crd/spec.go`, `pkg/crd/markers/validation.go`, `pkg/applyconfiguration/gen.go`, `pkg/webhook/parser.go`, `go.mod`
- The GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3: `pkg/client/interfaces.go`, `pkg/client/fake/`, `pkg/webhook/server.go`, `pkg/webhook/admission/validator_custom.go`

## Self-check questions

1. You add `+kubebuilder:validation:MaxLenght=63` to a field and generate. What does the tool print, and how do you find the mistake?
2. Why does the CRD of the example need `default: {}` on `retention`, although `keepLast` has a default of its own? And why is `+default={}` the wrong way to write it here?
3. A colleague adds a slice to the spec and forgets to generate. The program compiles. What can go wrong, and where?
4. Which generated names must exist before the output of client-gen compiles, and who writes them?
5. A generated client gets 404 for the kind `Index`, but `kubectl get` works. What is the likely cause?
6. Why does an apply configuration consist of pointers, and what happens if you marshal the normal type and send it as an apply?
7. Your API module requires the newest apimachinery. Who is affected, and how?
8. The spec has `+k8s:maxLength=253`, and the project is a CRD with `controller-gen` v0.23.0. Which component enforces the rule?

> [!success]- Answers
> 1. Nothing, and the exit code is 0. Unknown markers are skipped. The CRD diff shows no `maxLength`, and a test that sends a value that is too long is not refused.
> 2. The server applies the default of a nested field only if its parent object exists. `+default={}` is also read by defaulter-gen, which then compares a struct with `nil`, and that does not compile. `+kubebuilder:default={}` is read only by controller-gen.
> 3. `DeepCopy` copies the slice header only. The copy and the object in the informer cache share the elements, so a change to the copy changes the cache, possibly while another goroutine reads it.
> 4. `SchemeGroupVersion` and `AddToScheme`, and `Resource` for the listers. register-gen writes them, or you do. The types also need `DeepCopyObject` from the deep copy generator.
> 5. The plural. controller-gen writes `indices` into the CRD, and client-gen calls `indexes`. Fix one side with `+kubebuilder:resource:path=` or `--plural-exceptions`.
> 6. A pointer can be absent, and only fields that are present are claimed. The normal type sends empty values for all fields without `omitempty`, here `schedule` and `volumes`, and the request claims them.
> 7. Every consumer, because Go selects the highest version that is required anywhere. Their other libraries may not compile with it, as controller-runtime's fake client shows.
> 8. None in the cluster. This version of controller-gen does not know the tag and ignores it. It has an effect only where you call the function that validation-gen writes. Add `+kubebuilder:validation:MaxLength=253` for the CRD.

**Next:** [[04 - Writing Controllers with controller-runtime]]
