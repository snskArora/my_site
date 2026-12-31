#kubernetes #extending

# Building an Operator Step by Step

> [!abstract] What you will learn
> - How to choose a problem that needs an operator, and how to write its API on paper before the first line of code.
> - What each file of a kubebuilder project is for, and which ones you can delete.
> - How the operator grows in small stages: schema, first reconcile, status, an external system, watches, metrics, permissions, a second version, packaging. Each stage compiles and passes its own tests before the next one starts.
> - Which mistake most people make at each stage, and what the failing test says.
> - How to replace a credential while its users keep working, and how to prove that no crash at any point breaks this.
> - How to derive the permissions from the requests that the program really sends, and how to test it with exactly these permissions.
> - In which order you install, upgrade and uninstall, and how owner references move before an old version ends.
> - What a finished-looking operator still lacks before you run it in production.

## Summary

This chapter builds one complete operator from an empty folder. The mechanisms are explained in the chapters before it. Here you see them work together, in the order in which you would really add them.

The kind is `Courier`. A Courier runs the mail workers of one team. The workers send their mails through a mail gateway outside the cluster, which wants an account and a key for each team. The operator creates the account and the key, runs the workers, and removes the account at the end. Its special service is one that a Helm chart cannot offer: **it replaces the key while mails are being sent, and no mail is refused.**

| Stage | What is added | The mistake shown |
|---|---|---|
| 1 | The problem and the API, on paper | An action instead of a state |
| 2 | The project | One library raised alone |
| 3 | Types, defaults, rules | A zero that turns into the default |
| 4 | The first reconcile with server-side apply | Apply without force |
| 5 | Status and conditions | A status that is older than the spec |
| 6 | The gateway, keys and a finalizer | The old key retired too early. A deletion that is too strict. |
| 7 | Watches and an index | A filter for all watches |
| 8 | An admission webhook, tried and rejected | A check that two requests pass together |
| 9 | Events, metrics, logs | A metric that never forgets |
| 10 | Permissions | The missing right that no list of calls shows |
| 11 | Version `v1` with conversion | A field that is lost on the way |
| 12 | Packaging, install, upgrade, uninstall | The program removed before its objects |
| 13 | A review: what is still missing | |

After stage 10 the operator is release 1.0. After stage 12 it is release 1.1. A small release 1.2 then moves the stored version. The last test runs the real programs of all three releases through the life of one object, kills one of them in the middle of a key replacement, and counts the refused mails.

### What was run

Each stage is a complete copy of the project, which you can build and test alone. Everything was compiled with Go 1.27.4 and passed `go vet` and its tests on 2026-12-30 and 31, on one Linux laptop. The stages ran with the race detector, the whole-life test without it. The API server and etcd are real binaries of v1.38.0, started by envtest. All blocks of output are from these runs. I shortened long lines, marked with `...`, and removed the timestamps and the logger's prefix.

| Part | Version | Remark |
|---|---|---|
| kubebuilder | v4.16.0 | Wrote the project of stage 2 |
| `k8s.io/*` libraries | v0.38.0 | |
| `sigs.k8s.io/controller-runtime` | v0.25.3 | Built for `k8s.io/*` v0.37.0. No release for v0.38.0 exists yet. The parts used here work with it, but nobody promises it. |
| `sigs.k8s.io/controller-tools` | v0.23.0 | Generates the copy functions, the CustomResourceDefinition (CRD) and the roles |

envtest has no scheduler, no kubelet and no controllers ([[06 - Testing and Debugging Controllers]]). In the stages, the test writes the status of a Deployment itself. In the last test, the real garbage collector, Deployment controller and ReplicaSet controller of v1.38.0 run as libraries, and a small program plays the node. **No container image was built and no cluster was used.** The image and the manifests are therefore described and checked, but not run.

## Stage 1: the problem and the API, on paper

### Is it a problem for an operator?

Take the team that sends invoices. Without an operator somebody opens an account at the gateway, copies a key into a Secret, writes a Deployment, and does it all again for the next team. Once a year the key must be replaced. That is the hard part: the new key must be valid before the first new Pod starts, and the old one must stay valid until the last old Pod has sent its last mail.

| Need | Can a chart or a GitOps tool do it? |
|---|---|
| A Deployment with the right settings | Yes |
| New Pods when the mail templates change | Partly |
| An account at a system outside the cluster | Not without a Job or a script, and nothing repairs it later |
| The old key ends only when nobody uses it any more | No. It needs somebody who watches the rollout. |
| The account ends with the object | No |

The last three rows are the reason for an operator ([[08 - Operators - Patterns, Pitfalls and Lifecycle]] has the full list of questions). If you only have the first two, stop here and use a chart.

### The object

Write the object before the types. Show it to somebody who will use it. This file is the design, and later a test creates it unchanged:

```yaml
apiVersion: mail.example.com/v1beta1
kind: Courier
metadata:
  name: invoices
  namespace: shop
spec:
  sender: invoices@shop.example.com
  image: registry.example.com/courier:2.3.0
  replicas: 2
  dailyLimit: 5000
  templates: invoice-templates
  keyVersion: 1
```

Each field answers one question of the user, and none describes a step of the operator:

| Field | Meaning | Decision |
|---|---|---|
| `sender` | The address in the From header | Fixed. Another sender is another account, so it is another Courier. |
| `image` | The worker program | Free. The team owns it. |
| `replicas` | Number of workers | 0 is allowed. It stops the sending and keeps the account. |
| `dailyLimit` | Mails per day | The gateway enforces it, the operator only passes it on |
| `templates` | Name of a ConfigMap | The user's own object. The operator reads it and never changes it. |
| `keyVersion` | The version of the key that the workers use | Raise it to replace the key |

The status answers three questions of a person who looks at the object: is there an account, is only the wanted key valid, and do the workers run?

```yaml
status:
  observedGeneration: 4
  keyVersion: 1
  conditions:
    - type: AccountReady
      status: "True"
      reason: Registered
    - type: KeyCurrent
      status: "False"
      reason: RollingOut
      message: Workers are moving to key version 2
    - type: Ready
      status: "True"
      reason: WorkersAvailable
```

Here the object is in the middle of a replacement. The workers are fine (`Ready` is `True`), but the old key is still valid. `status.keyVersion` is the version that is alone and valid at the end. During the replacement it stays at the old number.

### The mistake: an action instead of a state

The first idea for the key is usually a verb: an annotation `rotate-now: "true"`, a field `rotateKey: true`, or a separate kind `KeyRotation`. Then the questions start. Who resets the annotation, and what if the operator dies before it does? What happens when a GitOps tool applies the same `true` again tomorrow? Which of two rotation objects wins?

`keyVersion: 2` has none of these problems. It says what should be true at the end, it may be applied a thousand times, and "is it done?" is a comparison of two numbers. **The best day-2 action is no action but a new desired state.** Separate action objects are right for things that have no lasting state, such as "make a backup now". [[08 - Operators - Patterns, Pitfalls and Lifecycle]] compares the two.

There is nothing to compile in this stage. The test comes in stage 3.

## Stage 2: the project

### What kubebuilder writes

Kubebuilder writes the skeleton of a project that uses controller-runtime. Two commands were run in an empty folder:

```text
kubebuilder init --domain example.com --repo example.com/courier-operator
kubebuilder create api --group mail --version v1beta1 --kind Courier --resource --controller
```

The result was 51 files with about 3,800 lines, and its own test passed. You should know what each of them is for, because all of them are now yours:

| Files | Purpose | Here |
|---|---|---|
| `api/v1beta1/*_types.go`, `groupversion_info.go` | The Go types and their registration in a scheme | Kept |
| `api/v1beta1/zz_generated.deepcopy.go` | Generated copy functions | Kept, generated again |
| `cmd/main.go` | Flags, manager, start | Kept, rewritten into a function that a test can call |
| `internal/controller/courier_controller.go` | The empty reconciler | Kept |
| `internal/controller/*_test.go`, `suite_test.go` | A test with Ginkgo and Gomega | Replaced by plain Go tests |
| `config/crd/` | The generated CRD, and patches for kustomize | The CRD is kept |
| `config/rbac/` (12 files) | The operator's role, roles for people, roles for metrics, bindings | Written again in stages 10 and 12 |
| `config/manager/`, `config/default/` | The Deployment, and an overlay that joins everything | Written again in stage 12 |
| `config/network-policy/`, `config/prometheus/` | Who may read the metrics, and a ServiceMonitor | Removed. You need them if your cluster has Prometheus Operator or default-deny policies. |
| `config/samples/` | An example object | Replaced by `design/courier.yaml` |
| `Dockerfile`, `.dockerignore` | The image | Comes back in stage 12 |
| `Makefile` | About 20 targets, which download their tools | Reduced to two targets |
| `PROJECT` | The memory of kubebuilder: it needs this file to add another API or webhook later | Removed. Keep it if you want to use the tool again. |
| `test/e2e/`, `test/utils/` | A test in a kind cluster, with `kubectl` and a built image | Removed. You need such a test, see stage 13. |
| `.github/`, `.golangci.yml`, `.custom-gcl.yml` | CI workflows and the linter | Removed here, useful in a real project |
| `.devcontainer/`, `AGENTS.md`, `README.md`, `.gitignore`, `hack/boilerplate.go.txt` | Development container, a guide for coding assistants, texts, licence header | Removed |

I delete so much for a reason: a chapter must be able to show the whole project. In a real one, keep what you understand and use, and delete the rest on the first day. Files that nobody understands are worse than missing files.

The tree at the end of this stage. Later stages only show what changes:

```text
courier-operator/
  Makefile                                  generate, test
  api/v1beta1/
    groupversion_info.go                    group and version
    courier_types.go                        still an empty spec
    zz_generated.deepcopy.go                generated
  cmd/
    main.go                                 flags, manager
    main_test.go
  config/crd/mail.example.com_couriers.yaml generated
  design/courier.yaml, status.yaml          from stage 1
  internal/controller/
    courier_controller.go                   does nothing yet
  internal/testkit/
    env.go                                  starts the API server for tests
```

### A main that can be tested

The scaffold puts everything into `main()`. No test can call that. So `main` only reads flags, and `newManager` does the rest:

```go
func newManager(cfg *rest.Config, o options) (ctrl.Manager, error) {
	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1beta1.AddToScheme(scheme))

	mgr, err := ctrl.NewManager(cfg, ctrl.Options{
		Scheme: scheme,
		Metrics: metricsserver.Options{
			BindAddress:    o.metricsAddr,
			SecureServing:  true,
			FilterProvider: filters.WithAuthenticationAndAuthorization,
			TLSOpts:        []func(*tls.Config){http1},
		},
		HealthProbeBindAddress:        o.probeAddr,
		LeaderElection:                o.leaderElect,
		LeaderElectionID:              "courier-operator.mail.example.com",
		LeaderElectionNamespace:       o.leaseNamespace,
		LeaderElectionReleaseOnCancel: true, // safe only because main exits right after Start
	})
	if err != nil {
		return nil, err
	}
	if err := (&controller.CourierReconciler{Client: mgr.GetClient()}).SetupWithManager(mgr); err != nil {
		return nil, err
	}
	if err := mgr.AddHealthzCheck("ping", healthz.Ping); err != nil {
		return nil, err
	}
	return mgr, mgr.AddReadyzCheck("ping", healthz.Ping)
}
```

Three settings are decisions:

- **Leader election is on by default.** controller-runtime and the scaffold leave it off unless a flag is set. A Deployment starts the new Pod before it stops the old one, so two processes run during every update.
- **`LeaderElectionReleaseOnCancel`** hands over the Lease at a normal stop, so an update usually costs only a few seconds of waiting. It is safe only because the program ends right after `Start` returns ([[04 - Writing Controllers with controller-runtime]]).
- **Metrics need a login.** The endpoint asks the API server who the caller is and whether it may read `/metrics`.

### The test

The test starts the manager, waits until it is ready, leads and has a filled cache, and stops it again:

```text
--- PASS: TestStartAndStop (0.20s)
ok  	example.com/courier-operator/cmd	3.578s
```

This is a test for an empty program, and it already protects you from a wrong scheme, a CRD that does not fit the types, and a stop that hangs. All tests share one helper. The first line of the environment is a safety belt:

```go
	env := &envtest.Environment{
		CRDDirectoryPaths:     []string{crds},
		ErrorIfCRDPathMissing: true,
		UseExistingCluster:    ptr.To(false), // whatever the shell says
	}
	env.ControlPlane.GetAPIServer().Configure().
		Append("enable-admission-plugins", "OwnerReferencesPermissionEnforcement")
```

If the shell contains `USE_EXISTING_CLUSTER=true`, envtest would take the cluster of your kubeconfig. The test would then create and delete objects there. The explicit `false` wins over the variable. The admission plugin in the last line is off by default in kube-apiserver. Some clusters turn it on, so an operator for other people must work with it. In stage 10 it catches a missing right, and in release 1.2 a real bug of mine.

### The mistake: raising one library alone

The scaffold uses the `k8s.io` libraries at v0.37.0. You want v0.38.0 and raise the one that you know:

```text
$ go get k8s.io/client-go@v0.38.0
$ go vet ./...
# k8s.io/apiextensions-apiserver/pkg/client/applyconfiguration/apiextensions/v1
.../customresourcedefinition.go:65:61: cannot use internal.Parser().Type("io.k8s.apiextensions-apiserver...")
(value of struct type "sigs.k8s.io/structured-merge-diff/v6/typed".ParseableType) as
"sigs.k8s.io/structured-merge-diff/v7/typed".ParseableType value in argument to managedfields.ExtractInto
```

The error names a package that you have never imported. The cause is `k8s.io/apiextensions-apiserver`, which stayed at v0.37.0, while `client-go` moved to another major version of a shared library. **All `k8s.io` modules of a release belong together.** Raise them in one command. Then ask the same question for controller-runtime: its `go.mod` says for which version it was built.

## Stage 3: the types

### What I add

```text
~ api/v1beta1/courier_types.go
+ internal/controller/main_test.go, schema_test.go
```

The markers turn the table of stage 1 into rules that the API server enforces. Here are the three interesting fields:

```go
	// sender is the address in the From header. One address belongs to one Courier.
	// +required
	// +kubebuilder:validation:MaxLength=254
	// +kubebuilder:validation:Pattern=`^[a-z0-9._-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="the sender cannot change, create a new Courier"
	Sender string `json:"sender"`
```

```go
	// replicas is the number of workers. 0 stops the sending and keeps the account.
	// +optional
	// +kubebuilder:default=2
	// +kubebuilder:validation:Minimum=0
	// +kubebuilder:validation:Maximum=50
	Replicas *int32 `json:"replicas,omitempty"`
```

```go
	// keyVersion is the version of the API key that the workers use.
	// Raise it to replace the key. Older keys stop working once no worker uses them.
	// +optional
	// +kubebuilder:default=1
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:XValidation:rule="self >= oldSelf",message="keyVersion can only grow"
	KeyVersion int32 `json:"keyVersion,omitempty"`
```

Rules with `oldSelf` are transition rules in CEL (Common Expression Language). They compare the new value with the stored one, so they run only in an update. The details of schemas, defaults and rules are in [[01 - Custom Resources and CRDs]], those of the markers in [[03 - Code Generation and Typed Clients]].

One rule stands at the root of the object, because only there `metadata.name` is visible:

```go
// +kubebuilder:validation:XValidation:rule="self.metadata.name.size() <= 40",message="the name may have at most 40 characters"
```

The name goes into the names of the children and into a label, and a label value has at most 63 characters. Without the rule, a long name would be accepted, and the operator would fail later. **Every limit that you know belongs in the schema.** An error at `kubectl apply` reaches the person who made it. An error in a log does not.

### The test

`TestDesign` creates the file of stage 1, unchanged, with strict field validation. `TestRefused` tries seven wrong objects. These are the answers of the API server:

```text
spec.templates: Too short: must be at least 1 character
spec.sender: Invalid value: "invoices": spec.sender in body should match '^[a-z0-9._-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$'
spec.replicas: Invalid value: 51: spec.replicas in body should be less than or equal to 50
<nil>: Invalid value: the name may have at most 40 characters
spec.sender: Invalid value: "other@shop.example.com": the sender cannot change, create a new Courier
spec.keyVersion: Invalid value: 2: keyVersion can only grow
spec.keyVersion: Invalid value: 1: keyVersion can only grow
```

The last line comes from a patch that *removes* the field. The default puts 1 in its place, and 1 is smaller than the stored 3. A default runs before the rules. So nobody can go back to an old key by deleting a line.

### The mistake: a plain integer

`Replicas` is a pointer. With `Replicas int32` and `omitempty`, everything compiles, and YAML files behave as before. But a Go client that asks for no workers gets two:

```text
--- FAIL: TestZeroReplicas (2.01s)
    schema_test.go:49: asked for 0 replicas, stored 2
```

`omitempty` leaves out a zero. The API server sees no field and fills in the default. The same happens when your own operator sends the object back with an update. **Use a pointer for every optional field in which zero means something and is not the default.** `dailyLimit` and `keyVersion` may stay plain, because their minimum is 1, so a zero can only mean "not set".

## Stage 4: the first reconcile

### What I add

```text
~ cmd/main.go
~ internal/controller/courier_controller.go
+ internal/controller/workers.go
+ internal/controller/manager_test.go, workers_test.go
```

The reconciler reads the Courier and enforces one Deployment:

```go
// blocked is a problem that only a person can solve.
type blocked struct{ reason, message string }

func (b blocked) Error() string { return b.message }
```

```go
// ensureWorkers enforces the Deployment and returns it as the API server answered.
func (r *CourierReconciler) ensureWorkers(ctx context.Context, c *v1beta1.Courier) (*appsv1ac.DeploymentApplyConfiguration, error) {
	existing := &appsv1.Deployment{}
	err := r.Get(ctx, client.ObjectKey{Namespace: c.Namespace, Name: workersName(c)}, existing)
	if client.IgnoreNotFound(err) != nil {
		return nil, err
	}
	if err == nil && !metav1.IsControlledBy(existing, c) {
		return nil, blocked{"NameTaken", "Deployment " + existing.Name + " belongs to somebody else"}
	}
	workers := workersFor(c)
	if err := r.Apply(ctx, workers, fieldOwner, client.ForceOwnership); err != nil {
		return nil, fmt.Errorf("applying the workers: %w", err)
	}
	return workers, nil
}
```

Four decisions are in these lines:

- **The whole Deployment is applied in each pass**, with server-side apply. The operator does not compare fields. The API server does, and it writes nothing if nothing changes.
- **`workersFor` is a pure function.** It turns a Courier into the wish for a Deployment and talks to nobody. So you can read the whole wish in one place, and later compare two releases.
- **It looks before it applies.** An apply to a Deployment that somebody else created would silently take it over. The check stops that. It reads the cache, so for a moment it can be wrong. The owner reference is the second protection: an object can have only one controller, and the API server refuses a second one.
- **`blocked` is a separate type of error.** "The name is taken" is not a failure of the program. A retry after 5 ms, 10 ms and 20 ms does not help. A person must act, so it belongs in the status (stage 5).

The builder says which events wake the reconciler:

```go
// SetupWithManager connects the reconciler with its watches.
func (r *CourierReconciler) SetupWithManager(mgr ctrl.Manager, o controller.Options) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&v1beta1.Courier{}).
		Owns(&appsv1.Deployment{}).
		WithOptions(o).
		Complete(r)
}
```

`Owns` watches Deployments and maps each one to its owner. That is what repairs manual changes.

### The test

`TestRepair` plays a person with `kubectl edit`: it changes the image and adds an annotation. The operator must restore the image and leave the annotation alone, because it never applied one. `TestForeign` creates a Deployment with the same name first, and checks that the operator does not touch it.

```text
--- PASS: TestForeign (0.49s)
--- PASS: TestWorkers (0.73s)
--- PASS: TestRepair (0.79s)
```

### The mistake: apply without force

`client.ForceOwnership` looks brutal, so people leave it out. Then the repair no longer works:

```text
--- FAIL: TestRepair (12.04s)
    applying the workers: Apply failed with 1 conflict: conflict with "a-person" using apps/v1:
        .spec.template.spec.containers[name="courier"].image
    workers_test.go:41: the repair: not after 10s, last state: ... Image:registry.example.com/courier:debug ...
```

The person who edited the image now owns this field. For a human with `kubectl apply --server-side`, the conflict is a useful warning. A controller cannot read warnings, it can only try again, which it did 11 times in 10 seconds. The documentation strongly recommends that **controllers always force conflicts** on objects that they own and manage ([[06 - Declarative Management and Server-Side Apply]]). Being modest means applying fewer fields, not leaving out the force.

## Stage 5: status

### What I add

```text
~ internal/controller/courier_controller.go     reports at the end of a pass
+ internal/controller/status.go
+ internal/controller/status_test.go
~ cmd/main.go, and helpers in older tests
```

Each pass collects what it sees in one value, and the status is computed from this value and from nothing else:

```go
// observation is everything that one pass has learned.
// The status is computed from it and from nothing else.
type observation struct {
	workers *appsv1ac.DeploymentApplyConfiguration
	blocked *blocked
}
```

```go
// report writes the status if it differs.
func (r *CourierReconciler) report(ctx context.Context, c *v1beta1.Courier, seen observation) error {
	before := c.Status.DeepCopy()
	c.Status.ObservedGeneration = c.Generation
	meta.SetStatusCondition(&c.Status.Conditions, readyCondition(c, seen))
	if equality.Semantic.DeepEqual(before, &c.Status) {
		return nil
	}
	return r.Status().Update(ctx, c)
}
```

The comparison before the write matters. Each status write is an event for everybody who watches Couriers, and also for our own watch. Without protection, an operator that always writes wakes itself for ever. So there are two protections: the comparison, and a filter in the builder (`GenerationChangedPredicate` on `For`), which ignores events that leave the generation unchanged. `TestQuiet` checks the result: after the operator has settled, the `resourceVersion` of the Courier and of the Deployment must not move.

The end of the pass separates two kinds of problems:

```go
	var seen observation
	workers, err := r.ensureWorkers(ctx, courier)
	seen.workers = workers
	if seen.blocked, err = asBlocked(err); err != nil {
		return ctrl.Result{}, err // the status stays, with its old observedGeneration
	}
	if err := r.report(ctx, courier, seen); err != nil {
		return ctrl.Result{}, err
	}
	if seen.blocked != nil {
		return ctrl.Result{RequeueAfter: r.Retry}, nil
	}
	return ctrl.Result{}, nil
```

| Problem | Example | Reaction |
|---|---|---|
| Only a person can solve it | The name is taken | A condition with the reason. Look again after a fixed pause. |
| Unexpected | The API server does not answer | Return the error. The queue repeats with a growing pause. The status stays as it is. |

`observedGeneration` tells the reader what the status is about. The API server raises `metadata.generation` with each change of the spec. If the two numbers differ, the operator has not finished one pass for this spec yet, and all conditions talk about the past.

### The test

The test plays the Deployment controller. First it reports two available workers, then the user changes the image:

```go
	// A new image. The Deployment controller has not looked at it yet, so its status is old.
	edit(t, c, func(c *v1beta1.Courier) { c.Spec.Image = "registry.example.com/courier:2.4.0" })
	waitFor(t, c, "the new spec is seen", func() bool { return c.Status.ObservedGeneration == 2 })
	if !is(c, "Ready", "False", "WorkersNotReady") {
		t.Errorf("says ready before a single worker has the new image: %+v", c.Status.Conditions)
	}
	rollOut(t, d)
	waitFor(t, c, "ready again", func() bool { return is(c, "Ready", "True", "WorkersAvailable") })
```

### The mistake: the status of the child is old

A Deployment has the same problem as our own object. Right after the apply, its status still describes the *previous* template. If you only count available workers, you read good news about the wrong version:

```text
--- FAIL: TestReady (2.22s)
    status_test.go:25: says ready before a single worker has the new image:
        [{Type:Ready Status:True ObservedGeneration:2 ... Reason:WorkersAvailable Message:All workers are available}]
```

A pipeline that waits for `Ready` would go on now. The first line of this function is the cure:

```go
// rolledOut says whether all wanted workers run the present template.
func rolledOut(d *appsv1ac.DeploymentApplyConfiguration, want int32) bool {
	return d.Status != nil &&
		ptr.Deref(d.Status.ObservedGeneration, 0) >= ptr.Deref(d.Generation, 0) &&
		ptr.Deref(d.Status.UpdatedReplicas, 0) == want &&
		ptr.Deref(d.Status.AvailableReplicas, 0) == want
}
```

**Before you read the status of a child, check that it has observed the child's own generation.** The function works on the answer to the apply request, not on the cache. So the generation in it is never older than our own write.

## Stage 6: the system outside

This is the largest stage, and the heart of the operator.

### What I add

```text
+ gateway/gateway.go                  the client
+ gateway/fake/fake.go                a gateway in memory, with the same HTTP interface
+ gateway/gateway_test.go
+ internal/controller/keys.go         account and keys
+ internal/controller/finalizer.go
~ internal/controller/courier_controller.go, status.go, workers.go
~ cmd/main.go                         flags for the gateway
+ internal/controller/gateway_test.go, sweep_test.go
+ internal/testkit/faults.go          breaks one write
```

### The client knows three answers

The most dangerous bug with an outside system is to read "I cannot see it" as "it is not there". So the client allows only three results besides success:

```go
var (
	ErrNotFound    = errors.New("the gateway does not know this account")
	ErrSenderTaken = errors.New("the sender belongs to another account")
	// ErrUnavailable stands for every answer from which nothing can be concluded.
	ErrUnavailable = errors.New("no usable answer from the gateway")
)
```

A timeout, a wrong credential, a 500 and an answer that is no JSON are all `ErrUnavailable`. Only a 404 is `ErrNotFound`. The client cannot see who sent it: a proxy, or a server at a wrong `--gateway-url`, can answer 404 too (see stage 13). The contract test runs against the fake. If you have a test account at the real service, run the same test there from time to time. A fake that behaves differently is worse than none.

What does the operator use as the identity of an account? The UID of the Courier. A second Courier with the same name, created next year, must not inherit the old account.

### The order of a pass

```go
// enforce does one pass over all steps. Each step needs the ones before it.
func (r *CourierReconciler) enforce(ctx context.Context, c *v1beta1.Courier) (seen observation, err error) {
	defer func() {
		seen.unavailable = errors.Is(err, gateway.ErrUnavailable)
		seen.blocked, err = asBlocked(err)
	}()
	account, err := r.ensureAccount(ctx, c)
	if err != nil {
		return seen, err
	}
	seen.registered = true
	if err := noNewerKey(account, c.Spec.KeyVersion); err != nil {
		return seen, err
	}
	if err := r.ensureKey(ctx, c, account); err != nil {
		return seen, err
	}
	if seen.workers, err = r.ensureWorkers(ctx, c); err != nil {
		return seen, err
	}
	old := oldKeys(account, c.Spec.KeyVersion)
	if len(old) > 0 && !settled(seen.workers, *c.Spec.Replicas) {
		return seen, nil // a change of the Deployment's status brings us back
	}
	if err := r.retireKeys(ctx, c, old); err != nil {
		return seen, err
	}
	seen.oneKey = true
	return seen, nil
}
```

The order follows from one promise: **at any moment, each running worker has a key that the gateway accepts.**

```mermaid
flowchart TD
    A["1. Account exists with the wanted settings"] --> B["2. New key in a Secret"]
    B --> C["3. New key valid at the gateway"]
    C --> D["4. Deployment names the new Secret"]
    D --> E{"Is the last old worker gone?"}
    E -- "no" --> F["Report RollingOut, wait for an event"]
    E -- "yes" --> G["5. Delete the old Secret, then the old key"]
```

Each version of the key has its own Secret, `invoices-key-v1` and `invoices-key-v2`. So the change of the version changes the Pod template, and the Deployment controller does the rollout. During the rollout both keys are valid.

Two of the orders are easy to get wrong. The first is in `ensureKey`:

```go
// ensureKey makes the wanted key valid. The Secret is written first: after a crash,
// the next process finds the same token there and sends it again.
func (r *CourierReconciler) ensureKey(ctx context.Context, c *v1beta1.Courier, account *gateway.Account) error {
	version := c.Spec.KeyVersion
	secret := &corev1.Secret{}
	err := r.Get(ctx, client.ObjectKey{Namespace: c.Namespace, Name: keyName(c, version)}, secret)
	if client.IgnoreNotFound(err) != nil {
		return err
	}
	if err != nil {
		secret = &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Namespace: c.Namespace, Name: keyName(c, version)},
			Immutable:  ptr.To(true),
			Data:       map[string][]byte{"token": []byte(rand.Text())},
		}
		if err := controllerutil.SetControllerReference(c, secret, r.Scheme()); err != nil {
			return err
		}
		if err := r.Create(ctx, secret); err != nil {
			return err
		}
	}
	if !metav1.IsControlledBy(secret, c) {
		return blocked{"NameTaken", "Secret " + secret.Name + " belongs to somebody else"}
	}
	token := string(secret.Data["token"])
	if account.Keys[version] == gateway.Fingerprint(token) {
		return nil
	}
	return r.Gateway.PutKey(ctx, accountID(c), version, token)
}
```

If the operator sent the key to the gateway first and died, nobody would know this key any more. With the Secret first, the next process finds the same token and sends it again. **Store what you cannot compute again before you use it.**

The second is in `retireKeys`. The gateway's own list of keys is the list of what is left to do, so an entry disappears from it last:

```go
// retireKeys removes all keys but the wanted one. The gateway's list is the list of
// what is left to do, so an entry disappears from it last.
func (r *CourierReconciler) retireKeys(ctx context.Context, c *v1beta1.Courier, old []int32) error {
	for _, version := range old {
		secret := &corev1.Secret{}
		err := r.Get(ctx, client.ObjectKey{Namespace: c.Namespace, Name: keyName(c, version)}, secret)
		if err == nil && metav1.IsControlledBy(secret, c) { // after a crash, the name can belong to somebody else
			err = r.Delete(ctx, secret, client.Preconditions{UID: &secret.UID})
		}
		if client.IgnoreNotFound(err) != nil {
			return err
		}
		if err := r.Gateway.DeleteKey(ctx, accountID(c), version); err != nil {
			return err
		}
	}
	return nil
}
```

It looks before it deletes. If the process dies between the two steps, the name of the old Secret is free, and somebody else may take it before the next pass. The UID in the precondition closes the rest of the gap: the API server refuses the deletion if the name belongs to another object by then.

The last guard is `noNewerKey`, near the start of the pass. Leader election does not guarantee that only one process works ([[05 - Advanced Controller Design]]). A leader that was frozen, or one whose cache is late, can still see `keyVersion: 1` while the gateway already has key 2. To this process, key 2 would be the one to remove. But `keyVersion` can only grow, so a newer key proves that the Courier in its hand is old:

```go
// noNewerKey stops a pass that works with an old Courier. keyVersion only grows, so a newer
// key at the gateway means: the cache is late, this leader was frozen, or a backup was restored.
func noNewerKey(account *gateway.Account, wanted int32) error {
	for version := range account.Keys {
		if version > wanted {
			return blocked{"NewerKey", fmt.Sprintf("The gateway has a newer key than version %d. If this stays, raise keyVersion", wanted)}
		}
	}
	return nil
}
```

A process with an old Courier cannot even report this: its status write ends in a conflict, and the queue tries again with a fresher object. The message stays only if etcd was restored from an older backup. Then a person must raise the version. An earlier version of this operator had neither guard. `TestOldCourier` showed that the late process deleted the new key and its Secret, and `TestForeignSecret` that the Secret of a stranger was deleted.

The operator has no memory of its own for all this. There is no phase and no field "rotation in progress". Each pass looks at the gateway, the Secret and the Deployment, and does what is missing ([[05 - Advanced Controller Design]]).

### When is the last old worker gone?

A finished rollout is not enough. A Deployment counts its new Pods as available while the old ones still run through their grace period, and they send their last mails in it:

```go
// settled says whether, in addition, no worker with an older template is left, not even one that is
// just ending. A missing number of terminating workers means "not known" and not "none".
func settled(d *appsv1ac.DeploymentApplyConfiguration, want int32) bool {
	return rolledOut(d, want) &&
		ptr.Deref(d.Status.Replicas, 0) == want &&
		ptr.Deref(d.Status.TerminatingReplicas, -1) == 0
}
```

`terminatingReplicas` is a beta field of the Deployment status, on by default since v1.35 (feature gate `DeploymentReplicaSetTerminatingReplicas`). Read it with care. If it is missing, the number is *unknown*: the feature is off, or one ReplicaSet has not reported yet. The code turns a missing value into -1, so the old key stays. On a cluster without this feature, the operator would therefore never retire a key. That is the safe direction, and you must tell your users.

### What the status says during an outage

If the gateway is down, the operator knows nothing new about the account, but the workers still run:

```go
// unlessKnown keeps what an earlier pass found out about the same spec. Without that, the answer is Unknown.
func unlessKnown(c *v1beta1.Courier, cond, why metav1.Condition) metav1.Condition {
	if old := meta.FindStatusCondition(c.Status.Conditions, cond.Type); old != nil && old.ObservedGeneration == c.Generation {
		return *old
	}
	set(&cond, metav1.ConditionUnknown, why.Reason, why.Message)
	return cond
}
```

`AccountReady` becomes `Unknown`. `Ready` keeps its value as long as the spec has not changed since it was found out. After a change of the spec it is `Unknown` too. An outage of somebody else's service must not page the owner of a healthy Deployment.

### The finalizer

The garbage collector removes the Deployment and the Secrets, because they have owner references. It cannot see the gateway. The finalizer keeps the Courier until the account is gone:

```go
// finalize removes what the garbage collector cannot see.
func (r *CourierReconciler) finalize(ctx context.Context, c *v1beta1.Courier) error {
	if !controllerutil.ContainsFinalizer(c, Finalizer) {
		return nil
	}
	if err := r.Gateway.DeleteAccount(ctx, accountID(c)); err != nil {
		return err
	}
	return client.IgnoreNotFound(r.setFinalizer(ctx, c, controllerutil.RemoveFinalizer))
}
```

It is set *before* the first request to the gateway. Otherwise a Courier that is deleted at the wrong moment leaves an account behind.

### The test: break every write

The normal tests check the normal way. The interesting question is a different one: what if the process dies between two writes? I do not want to guess the bad places. So one test runs a whole life (create, roll out, replace the key, roll out, delete), lists its writes, and then repeats the life once for each write and each kind of failure:

```go
// TestEveryStep repeats a whole life and breaks another write each time.
func TestEveryStep(t *testing.T) {
	whole := &life{t: t, faults: &testkit.Faults{}}
	whole.run()
	t.Logf("writes of an undisturbed life: %q", whole.faults.Steps)
	for _, mode := range []testkit.Mode{testkit.Refuse, testkit.LoseAnswer, testkit.Crash} {
		for at := range whole.faults.Steps {
			t.Run(fmt.Sprintf("%s at %d (%s)", mode, at+1, whole.faults.Steps[at]), func(t *testing.T) {
				t.Parallel()
				(&life{t: t, faults: &testkit.Faults{Mode: mode, At: at + 1}}).run()
			})
		}
	}
}
```

```text
writes of an undisturbed life: ["patch finalizer" "PUT account" "create invoices-key-v1" "PUT key 1" "apply workers"
"write status" "apply workers" "write status" "apply workers" "create invoices-key-v2" "PUT key 2" "apply workers"
"write status" "apply workers" "write status" "apply workers" "delete invoices-key-v1" "DELETE key 1" "write status"
"DELETE account" "patch finalizer"]
--- PASS: TestEveryStep (0.86s)
```

These are 21 writes and three kinds of failure: the write is refused, the write succeeds but the answer is lost, and the process is dead after the write. That gives 63 broken lives. After each pass, the test checks the promise for each Secret that a worker uses at this moment:

```go
// check is the promise: every running worker can send mail, at any time.
func (l *life) check() {
	l.t.Helper()
	if l.g.Account(string(l.c.UID)) == nil {
		return // before the start or after the end
	}
	for _, name := range l.workers {
		secret := &corev1.Secret{}
		if err := direct.Get(l.t.Context(), client.ObjectKey{Namespace: l.c.Namespace, Name: name}, secret); err != nil {
			l.t.Errorf("a worker lost its key: %v", err)
			continue
		}
		var version int32
		fmt.Sscanf(name, l.c.Name+"-key-v%d", &version)
		if l.g.Account(string(l.c.UID)).Keys[version] != gateway.Fingerprint(string(secret.Data["token"])) {
			l.t.Errorf("the gateway refuses the workers with %s", name)
		}
	}
}
```

[[06 - Testing and Debugging Controllers]] explains the technique. It needs about 120 lines, takes 15 seconds for the whole package, and knows nothing about the steps of the operator, so it also covers the steps that you add next year.

### First mistake: the old key goes too early

Replace `settled` with `rolledOut`. All new workers are available, so why wait?

```text
--- FAIL: TestEveryStep (2.74s)
    sweep_test.go:55: a worker lost its key: secrets "invoices-key-v1" not found
```

Nothing had to crash for this. The very first, undisturbed life fails, and with it all others. In production you would see a few refused mails at each key replacement, a few seconds long, and never find them again.

### Second mistake: a deletion that must find something

`DeleteAccount` treats "not found" as success. Leave this out, and `TestAccount`, which creates and deletes a Courier, still passes. Three of the 63 broken lives do not end:

```text
    --- FAIL: TestEveryStep/crash_at_20_(DELETE_account) (1.23s)
        sweep_test.go:64: the operator does not recover
    --- FAIL: TestEveryStep/lose-answer_at_20_(DELETE_account) (1.24s)
        sweep_test.go:64: the operator does not recover
    --- FAIL: TestEveryStep/refuse_at_21_(patch_finalizer) (1.22s)
        sweep_test.go:64: the operator does not recover
```

The account is gone, the finalizer is still there, and each new attempt fails because there is nothing to delete. The Courier hangs in deletion until somebody removes the finalizer by hand.

## Stage 7: watches and an index

### What I add

```text
+ internal/controller/templates.go
~ internal/controller/courier_controller.go, workers.go, keys.go
+ internal/controller/templates_test.go
```

The templates of the mails are in a ConfigMap that belongs to the user. When their content changes, the workers must be replaced, because many programs read their files only at the start. So a hash of the content goes into an annotation of the Pod template. New content, new annotation, new Pods. Two things are missing: somebody must wake the operator, and it must find the right Couriers.

```go
// SetupWithManager connects the reconciler with its watches.
func (r *CourierReconciler) SetupWithManager(mgr ctrl.Manager, o controller.Options) error {
	err := mgr.GetFieldIndexer().IndexField(context.Background(), &v1beta1.Courier{}, byTemplates, func(o client.Object) []string {
		return []string{o.(*v1beta1.Courier).Spec.Templates}
	})
	if err != nil {
		return err
	}
	return ctrl.NewControllerManagedBy(mgr).
		For(&v1beta1.Courier{}, builder.WithPredicates(predicate.GenerationChangedPredicate{})).
		Owns(&appsv1.Deployment{}).
		WatchesMetadata(&corev1.ConfigMap{}, handler.EnqueueRequestsFromMapFunc(r.usersOf)).
		WithOptions(o).
		Complete(r)
}
```

- **The index** answers "which Couriers name this ConfigMap?" from the cache, without reading all Couriers.
- **`WatchesMetadata`** receives only the metadata of ConfigMaps. The operator does not keep the content of every ConfigMap of the cluster in memory. When it needs one, it reads it from the API server.
- **Secrets are not watched at all.** A watch would need `list` and `watch` for all Secrets of the cluster, so anybody with the operator's token could fetch them all at once. (Its `get` is not harmless either: it opens each Secret whose name is known, see [[03 - Authorization and RBAC]].) The price: if somebody deletes a key Secret by hand and nothing else happens, the operator notices it at the next look, after 10 to 11 minutes.
- **`GenerationChangedPredicate` is only on `For`.** This one word is the mistake of this stage, see below.

The map function is short, and it must never do more than read:

```go
// usersOf maps a ConfigMap to the Couriers that name it.
func (r *CourierReconciler) usersOf(ctx context.Context, cm client.Object) []ctrl.Request {
	var couriers v1beta1.CourierList
	if err := r.List(ctx, &couriers, client.InNamespace(cm.GetNamespace()), client.MatchingFields{byTemplates: cm.GetName()}); err != nil {
		logf.FromContext(ctx).Error(err, "Could not list the Couriers of a ConfigMap", "configMap", cm.GetName())
		return nil
	}
	requests := make([]ctrl.Request, len(couriers.Items))
	for i := range couriers.Items {
		requests[i].NamespacedName = client.ObjectKeyFromObject(&couriers.Items[i])
	}
	return requests
}
```

This is also the way back for a Courier whose ConfigMap does not exist yet. The pass ends with the reason `TemplatesMissing`. As soon as the ConfigMap appears, its event finds the Courier through the index.

### The test, and how it lied to me

An operator with timers has a problem in tests: **a timer hides a missing event.** If the operator looks at everything twice a second, a broken watch is never noticed. So this test turns the timers off (`patient` sets both pauses to one hour).

This was not enough. With the mistake below built in, my first version of the test still passed, now and then. A pass that was already on its way when the test changed the ConfigMap read the new content by luck. The test needs a moment at which nothing is on its way. A *fence* gives it: the test creates another Courier and waits until the operator has reported on it. With one worker and one queue, everything that was queued before is then done.

One fence was still not enough. A pass that began with an old cache ends with a conflict, and its retry comes after the fence. So the final version first waits for the cache, and then uses two fences:

```go
	// No pass may still be on its way when the content changes: it would find the new content by luck.
	waitFor(t, c, "the first report", func() bool { return c.Status.ObservedGeneration == 1 })
	testkit.Eventually(t, "the operator's cache is up to date", func() (bool, string) {
		courier, workers := &v1beta1.Courier{}, &appsv1.Deployment{}
		err := errors.Join(
			cached.Get(t.Context(), client.ObjectKeyFromObject(c), courier),
			cached.Get(t.Context(), client.ObjectKeyFromObject(d), workers))
		return courier.ResourceVersion == c.ResourceVersion && workers.ResourceVersion == d.ResourceVersion, fmt.Sprint(err)
	})
	fence(t, ns) // ends the passes that began with an old cache
	fence(t, ns) // ends their retries
```

After this, the broken operator failed in 10 of 10 runs. **Do not trust a test for a watch until you have seen it fail several times without the watch.**

### The mistake: one filter for all watches

The builder has a comfortable method `WithEventFilter`. It applies a predicate to *all* watches:

```text
-		For(&v1beta1.Courier{}, builder.WithPredicates(predicate.GenerationChangedPredicate{})).
+		For(&v1beta1.Courier{}).
+		WithEventFilter(predicate.GenerationChangedPredicate{}).
```

```text
--- FAIL: TestTemplates (12.54s)
    templates_test.go:44: new Pods for new content: not after 10s, last state: replicas 2, ...
```

A ConfigMap has no generation. The field is 0 before and after each change, so the filter drops every update. The same filter drops the status updates of the Deployment, because they do not change its generation either. **All other tests of the project stayed green**, since the timers did the work. In production, the operator would seem slow and nothing more.

## Stage 8: a webhook that is not needed

An address belongs to one Courier. Two Couriers with the same `sender` are an error. Can we refuse the second one at once?

### Which tool can do it?

| Rule | Tool | Why |
|---|---|---|
| A value has the right form | Schema | |
| Two fields fit together, or a field may not change | CEL rule in the CRD | It sees the object and its old version |
| No other object has the same value | Neither. CEL in a CRD sees only this one object. | A webhook could list the others |

So this is a rule for which CEL is not enough. Only then is a webhook worth a thought. I built one and tested it before I trusted it:

```go
// uniqueSender refuses a Courier if another one has the same sender.
type uniqueSender struct{ client.Reader }

func (u uniqueSender) ValidateCreate(ctx context.Context, c *v1beta1.Courier) (admission.Warnings, error) {
	var all v1beta1.CourierList
	if err := u.List(ctx, &all); err != nil {
		return nil, err
	}
	for _, other := range all.Items {
		if other.Spec.Sender == c.Spec.Sender {
			return nil, fmt.Errorf("sender %s belongs to %s/%s", c.Spec.Sender, other.Namespace, other.Name)
		}
	}
	return nil, nil
}
```

It even reads directly from the API server, without a cache. That is the best case. Then the test sends two Couriers with the same sender, first one after the other and then at the same moment, in 50 rounds:

```text
one after the other: admission webhook "unique-sender.mail.example.com" denied the request:
    sender one@shop.example.com belongs to default/first
two at the same moment: in 50 of 50 rounds both were admitted
```

Two more runs gave 50 of 50 and 49 of 50. The reason is the order in the API server: an object is stored *after* admission. While the webhook looks at the first Courier, the second one is not stored yet, and the other way round. Each check is correct, and together they are wrong.

**An admission webhook cannot guarantee that something exists only once.** The guarantee must come from the place where the thing is stored. Inside Kubernetes that is the name of an object. Here it is the gateway: it answers 409 for a sender that it knows. The operator has handled this since stage 6. The second Courier gets the condition `AccountReady` = `False` with the reason `SenderTaken`, and the test `TestSenderTaken` shows that it recovers when the first one is deleted.

So the webhook does not become part of the operator. It would have been a convenience, with an early message in the usual case. Its price is a certificate, a Service, and a component that can block every write to the kind when it is down ([[02 - Writing Admission Webhooks]]). For me that is too much for a nicer error. **The mistake of this stage would have been to ship it and to call it a guarantee.** The folder `experiment/` is deleted again.

A webhook comes back in stage 11, for another reason: a conversion between two versions with different fields cannot be done without one.

## Stage 9: events, metrics, logs

### What I add

```text
- experiment/
+ internal/controller/observe.go
~ internal/controller/status.go, keys.go
+ internal/controller/observe_test.go
```

Three readers want three different things:

| Reader | Asks | Gets |
|---|---|---|
| The owner of a Courier, now | What happened to my object? | Events, with `kubectl describe` |
| The person on call | How many Couriers are broken, and since when? | Metrics |
| The developer, afterwards | What did the program do, in which order? | Logs |

**Events come from the status.** The operator does not send an event at each interesting line of code. It compares the conditions before and after the write, and sends one event for each reason that is new:

```go
// announce sends an event for each reason that is new in this pass. It is called after the status is stored.
func (r *CourierReconciler) announce(c *v1beta1.Courier, before []metav1.Condition, problem bool) {
	said := map[string]bool{}
	for _, now := range c.Status.Conditions {
		was := meta.FindStatusCondition(before, now.Type)
		if was != nil && was.Reason == now.Reason || said[now.Reason] {
			continue
		}
		said[now.Reason] = true
		kind := corev1.EventTypeNormal
		if problem && now.Status != metav1.ConditionTrue {
			kind = corev1.EventTypeWarning
		}
		r.Recorder.Eventf(c, nil, kind, now.Reason, "Reconcile", "%s", now.Message)
	}
}
```

So a problem that lasts for a day gives one event and not 1,440, and an event is only sent for something that is really in the status.

**The metric is computed when it is asked for.** For each Courier and condition there is one series with the value 1. The operator does not keep these series. A collector reads the cache at each scrape:

```go
func (c collector) Collect(ch chan<- prometheus.Metric) {
	select {
	case <-c.leading:
	default:
		return // only the leader reports, or each Courier would count twice
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var all v1beta1.CourierList
	if err := c.couriers.List(ctx, &all); err != nil {
		ch <- prometheus.NewInvalidMetric(conditionDesc, err)
		return
	}
	for _, courier := range all.Items {
		for _, cond := range courier.Status.Conditions {
			ch <- prometheus.MustNewConstMetric(conditionDesc, prometheus.GaugeValue, 1,
				courier.Namespace, courier.Name, cond.Type, string(cond.Status))
		}
	}
}
```

controller-runtime already counts passes, errors, queue length and duration. I add only one counter of my own, `courier_gateway_requests_total`, by method and status code, in the HTTP transport of the client. There no request can be forgotten.

**Logs name the few writes that matter**: an account was written, a key was registered or retired. The key itself must never appear. `TestNothingLeaks` runs a life with the most talkative log level, collects the logs, the events, the Courier and the Deployment, and searches all of it for the token. It also checks that something was logged at all. A search in an empty text always succeeds.

### The mistake: a gauge that never forgets

The usual way is a gauge that is set in the reconciler: `gauge.WithLabelValues(..., "Ready", "True").Set(1)`. In the test the Courier starts as not ready and becomes ready:

```text
--- FAIL: TestMetrics (12.24s)
    observe_test.go:58: one series per condition: not after 10s, last state:
        [AccountReady=True KeyCurrent=True Ready=False Ready=True]
```

Now the Courier is ready *and* not ready. The old series still has the value 1, and nobody deletes it. An alert on `Ready=False` fires for ever, also after the Courier is deleted. You can delete the old series by hand in each place where the status changes. A collector does not need it.

## Stage 10: permissions from the real calls

### What I add

```text
~ internal/controller/*.go, cmd/main.go    markers for roles
+ config/rbac/role.yaml                    generated from the markers
~ cmd/main_test.go
+ cmd/rbac_test.go                         replaces TestStartAndStop
~ Makefile
```

Most operators collect their rights like this: something is refused, somebody adds a line, often with all verbs. Nothing ever removes a line. I want the opposite: **the list of rights is a result, and a test compares it with reality in both directions.**

The rights are written as markers beside the code, and controller-gen makes the role from them:

```go
// +kubebuilder:rbac:groups=mail.example.com,resources=couriers,verbs=list;watch;patch
// +kubebuilder:rbac:groups=mail.example.com,resources=couriers/status,verbs=update
// +kubebuilder:rbac:groups=mail.example.com,resources=couriers/finalizers,verbs=update
// +kubebuilder:rbac:groups=apps,resources=deployments,verbs=list;watch;create;patch
// +kubebuilder:rbac:groups="",resources=configmaps,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;create;delete
```

```go
// +kubebuilder:rbac:groups=authentication.k8s.io,resources=tokenreviews,verbs=create
// +kubebuilder:rbac:groups=authorization.k8s.io,resources=subjectaccessreviews,verbs=create
// +kubebuilder:rbac:groups=coordination.k8s.io,resources=leases,verbs=get;create;update,namespace=courier-system
// +kubebuilder:rbac:groups="",resources=events,verbs=create,namespace=courier-system
```

The markers with `namespace=` go into a Role in the operator's own namespace instead of the ClusterRole. Notice what is not there: no `update` on Couriers, no `list` of Secrets, no `delete` for Deployments, no `*`.

### The test

`TestRights` has four steps. It creates a user with exactly the shipped roles. It starts the operator as this user. It leads a Courier through its life, with a missing ConfigMap, a key replacement, a scrape of the metrics and the deletion. A wrapper around the connection to the API server writes down each request, in the words of RBAC. At the end it compares:

```go
	// 4. The comparison.
	t.Logf("used:\n  %s", strings.Join(sets.List(rec.used), "\n  "))
	if missing := rec.used.Difference(granted).Union(rec.refusals()); len(missing) > 0 {
		t.Errorf("rights that are missing: %q", sets.List(missing))
	}
	unseen := sets.New(
		"update couriers/finalizers mail.example.com", // asked for by an admission plugin, inside the API server
		"list configmaps", "list couriers mail.example.com", "list deployments apps", // needed if the API server cannot stream a list
	)
	if extra := granted.Difference(rec.used).Difference(unseen); len(extra) > 0 {
		t.Errorf("rights that nobody needs: %q", sets.List(extra))
	}
}
```

```text
used:
  create deployments apps
  create events
  create events events.k8s.io
  create leases coordination.k8s.io
  create secrets
  create subjectaccessreviews authorization.k8s.io
  create tokenreviews authentication.k8s.io
  delete secrets
  get configmaps
  get leases coordination.k8s.io
  get secrets
  patch couriers mail.example.com
  patch deployments apps
  update couriers/status mail.example.com
  update leases coordination.k8s.io
  watch configmaps
  watch couriers mail.example.com
  watch deployments apps
--- PASS: TestRights (3.23s)
```

I would not have guessed some of these lines:

| Right | Surprise |
|---|---|
| `create deployments` | The code never calls `Create`. But an apply to an object that does not exist creates it, and then the API server asks for both verbs, `patch` and `create`. |
| `create events` in the core group | The operator's own events go to `events.k8s.io`. The leader election still writes the old kind, into the namespace of the Lease. |
| No `get` for Couriers and Deployments | A client with a cache answers `Get` from the cache. Only `watch` reaches the server. |
| No `list` anywhere | With v1.38, the watch itself sends the existing objects first (streaming lists). The role keeps `list` for an API server that cannot do this. |
| No `patch` for events | The recorder patches an event only if exactly the same one repeats. Here each event follows a status write, so it always concerns a new version of the Courier. A program that repeats events needs `patch` too. |

The test has an exception list for such cases, `unseen`. Each entry has its reason beside it. The API server does not tell a client which rights an admission plugin checks, so these cannot be seen in the requests. That is the subject of the mistake.

> [!info] What the test cannot show
> A right counts as used only if the life in the test uses it. A path that the test never takes can still miss a right. I learned this in release 1.2, see below.

### The mistake: "this right is never used"

`couriers/finalizers` with `update` is in the role, and no request of the operator ever touches this resource. It looks like a leftover. Remove it:

```text
--- FAIL: TestRights (12.05s)
    rbac_test.go:160: Ready WorkersNotReady: not after 10s, ... refused: [create secrets: secrets "invoices-key-v1" is forbidden: cannot set blockOwnerDeletion
        if an ownerReference refers to a resource you can't set finalizers on: , <nil>]
```

The admission plugin `OwnerReferencesPermissionEnforcement` asks for it, because an owner reference with `blockOwnerDeletion: true` can hold up the deletion of the owner. The plugin is off by default. So an operator without this right works on the developer's machine and in many clusters, and fails at the first customer who has turned the plugin on. The test found it only because the test environment turns it on too (stage 2).

This is **release 1.0**.

## Stage 11: a second version

### What changes in the API

Some months later there are three wishes. `dailyLimit` is not enough, the gateway can now also limit the mails per hour. `templates` should say that it is a reference. And the API should be called `v1`.

| `v1beta1` | `v1` | Lossless? |
|---|---|---|
| `dailyLimit: 1000` | `limits.perDay: 1000` | Yes |
| (nothing) | `limits.perHour: 100` | **No place in the old version** |
| `templates: x` | `templatesRef.name: x` | Yes |

The rule that `perHour` may not exceed `perDay` is a CEL rule again. The other fields stay as they are.

### What I add

```text
+ api/v1/                                 the new types
+ internal/convert/convert.go, convert_test.go
+ internal/controller/store.go            which version is read and written
~ internal/controller/*.go                think in v1
+ internal/controller/versions_test.go
~ gateway/gateway.go                      perHour
~ cmd/main.go                             serves the webhook
+ config/crd/conversion.part              appended to the CRD
+ internal/testkit/conversion.go
```

The last but one line has a reason: controller-gen v0.23.0 has no marker for the `conversion` part of a CRD. Kubebuilder adds it with a kustomize patch. Here the Makefile appends nine lines of text.

### The conversion

The newest version is the hub. A field without a place in the old version waits in an annotation:

```go
// FromV1beta1 converts a spoke to the hub.
func FromV1beta1(_ context.Context, src *v1beta1.Courier, dst *v1.Courier) error {
	src = src.DeepCopy()
	dst.ObjectMeta = src.ObjectMeta
	dst.Spec = v1.CourierSpec{
		Sender:       src.Spec.Sender,
		Image:        src.Spec.Image,
		Replicas:     src.Spec.Replicas,
		Limits:       v1.Limits{PerDay: src.Spec.DailyLimit},
		TemplatesRef: v1.TemplatesReference{Name: src.Spec.Templates},
		KeyVersion:   src.Spec.KeyVersion,
	}
	dst.Status = v1.CourierStatus(src.Status)
	if n, err := strconv.ParseInt(take(&dst.ObjectMeta), 10, 32); err == nil && n > 0 {
		// An old client may have lowered the daily limit without knowing about the hourly one.
		dst.Spec.Limits.PerHour = ptr.To(min(int32(n), src.Spec.DailyLimit))
	}
	return nil
}
```

The `min` is a decision that no tool can make for you. An old client sees only `dailyLimit`. If it lowers the limit to 50 while the annotation says 100 per hour, the object would break the rule of `v1`, and the operator would send contradictory limits to the gateway. So the conversion repairs it. [[03 - Conversion Webhooks and Moving a Type Through Versions]] has the contract and the reasons.

### The operator thinks in v1 and stores v1beta1

The new code should not deal with two versions. But release 1.1 must also run in a cluster in which the CRD does *not* know `v1` yet, because the program is upgraded before the CRD. A program that watches `v1` there ends at once, with `no matches for mail.example.com/v1`.

So one small file knows the version for reading and writing, and everything else works with `v1` types in memory:

```go
// The operator thinks in v1. This file alone knows in which version it reads and writes:
// the one that every CRD since release 1.0 serves, and that etcd holds.

func (r *CourierReconciler) load(ctx context.Context, key client.ObjectKey) (*v1.Courier, error) {
	stored, c := &v1beta1.Courier{}, &v1.Courier{}
	if err := r.Get(ctx, key, stored); err != nil {
		return nil, err
	}
	return c, convert.FromV1beta1(ctx, stored, c)
}
```

```go
// controllerRef names the owner in the stored version. The garbage collector must be able to look it up.
func controllerRef(c *v1.Courier) metav1.OwnerReference {
	return *metav1.NewControllerRef(c, v1beta1.SchemeGroupVersion.WithKind("Courier"))
}
```

The last function is easy to overlook. An owner reference contains a version. If release 1.1 wrote `v1` there, and somebody went back to the CRD of 1.0, the garbage collector could not find the owner.

### The test

`TestRoundTrip` sends 5,000 random objects to the other version and back, and compares. `TestTwoVersions` lets a new client write `v1` and an old one change the same object in `v1beta1`, through the real webhook handler:

```go
	limits(1000, 100)

	old := &v1beta1.Courier{ObjectMeta: metav1.ObjectMeta{Name: c.Name, Namespace: ns}}
	reload(t, old)
	if old.Annotations[convert.PerHour] != "100" {
		t.Errorf("as v1beta1: annotations %v", old.Annotations)
	}
	edit(t, old, func(c *v1beta1.Courier) { c.Spec.DailyLimit = 50 })
	limits(50, 50)
```

```text
--- PASS: TestTwoVersions (0.67s)
--- PASS: TestRoundTrip (1.00s)
--- PASS: TestPerHour (0.00s)
```

### The mistake: a loss that nobody reports

Forget the annotation in `ToV1beta1`. It compiles. The API server accepts the answer of the webhook. The user writes `perHour: 738`, gets a friendly "configured", and the value is gone:

```text
--- FAIL: TestRoundTrip (0.00s)
    convert_test.go:53: object 1
        v1:         {... "limits":{"perDay":835,"perHour":738} ...}
        as v1beta1: {... "dailyLimit":835 ...}
        v1 again:   {... "limits":{"perDay":835} ...}
```

The random test needed two objects to find it. (They are counted from 0.) Write this test before the conversion.

## Stage 12: packaging

### What I add

```text
+ Dockerfile
+ config/deploy/operator.yaml       everything but the CRD and the role
+ config/deploy/certificate.yaml    for cert-manager
+ config/install_test.go
+ cmd/deploy_test.go
~ api/v1/courier_types.go           an annotation for the CRD
```

### The image

```dockerfile
FROM golang:1.27.4 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY api/ api/
COPY cmd/ cmd/
COPY gateway/ gateway/
COPY internal/ internal/
RUN CGO_ENABLED=0 go build -trimpath -o /courier-operator ./cmd

FROM gcr.io/distroless/static:nonroot
COPY --from=build /courier-operator /courier-operator
USER 65532:65532
ENTRYPOINT ["/courier-operator"]
```

I did not build this image. The first part compiles the program without C libraries, the second contains only the program and a user that is not root. In a real pipeline, name both base images by digest, build for each processor type of your nodes, and sign the result.

### The manifests

The file `operator.yaml` contains a Namespace, a ServiceAccount, two bindings, a Service, a PodDisruptionBudget and the Deployment. This is the first part of its Pod:

```yaml
      serviceAccountName: courier-operator
      terminationGracePeriodSeconds: 45
      securityContext:
        runAsNonRoot: true
        seccompProfile:
          type: RuntimeDefault
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: courier-operator
      containers:
        - name: operator
          image: registry.example.com/courier-operator:1.1.0
          args:
            - --gateway-url=https://gateway.example.com
            - --gateway-token-file=/var/run/courier-operator/gateway/token
          ports:
            - name: conversion
              containerPort: 9443
            - name: metrics
              containerPort: 8443
            - name: probes
              containerPort: 8081
          livenessProbe:
            httpGet:
              path: /healthz
              port: probes
          readinessProbe:
            httpGet:
              path: /readyz
              port: probes
            periodSeconds: 5
```

| Decision | Reason |
|---|---|
| Two replicas, a PodDisruptionBudget with `minAvailable: 1`, spread over nodes | From this release on, the program also answers conversions. If no Pod answers, requests in the version that is not stored fail: writes at once, reads after the next write ([[03 - Conversion Webhooks and Moving a Type Through Versions]]). One replica leads, both answer. |
| Readiness is the start of the webhook server | A Pod gets conversions only when it can answer them. During the update of the operator, the Service leads only to Pods that are ready. |
| `terminationGracePeriodSeconds: 45` | The manager waits up to 30 seconds for running passes, by default. The kubelet must not kill it before. |
| No CPU limit, a memory limit | A throttled operator is slow at the worst time. A leak must end somewhere. **Rule of thumb**: start with these values, then measure `container_memory_working_set_bytes` with your real number of objects. |
| The label `pod-security.kubernetes.io/enforce: restricted` on the namespace | The API server refuses a Pod that asks for more ([[06 - Pod Security - Security Contexts and Pod Security Standards]]) |
| The gateway credential is a file from a Secret that is not in the manifests | The person who installs creates it. It must never be in a repository. |

### The test

No API server compares a port in a Service with a flag of your program. These chains of names break most often:

```text
CRD -> Service -> port of the container -> --webhook-port
Certificate -> Secret -> volume -> --webhook-cert-dir
annotation of the CRD -> Certificate
```

`TestWiring` reads the manifests, parses the arguments with the program's own flag definitions, and follows the chains:

```go
	// API server -> Service -> container -> flag.
	hook := crd.Spec.Conversion.Webhook.ClientConfig.Service
	equal("the Service in the CRD", hook.Namespace+"/"+hook.Name, svc.Namespace+"/"+svc.Name)
	equal("the path in the CRD", ptr.Deref(hook.Path, ""), "/convert")
	i := slices.IndexFunc(svc.Spec.Ports, func(p corev1.ServicePort) bool { return p.Port == ptr.Deref(hook.Port, 443) })
	equal("the port of the webhook", containerPort(svc.Spec.Ports[i].TargetPort.StrVal), o.webhookPort)
	equal("the port of the probes", fmt.Sprintf(":%d", containerPort(program.ReadinessProbe.HTTPGet.Port.StrVal)), o.probeAddr)
	equal("the port of the metrics", fmt.Sprintf(":%d", containerPort("metrics")), o.metricsAddr)
```

A misspelled flag in the manifest fails here too, and not in the cluster. `TestInstall` applies all manifests to the real API server. An unknown field is refused, because server-side apply does not accept one. Then it asks for one Pod from the template, as a dry run. The namespace with the level `restricted` must accept it, and must refuse the same Pod with `allowPrivilegeEscalation: true`. The certificate is the one file that is not applied: the test cluster does not know the kinds of cert-manager.

```text
--- PASS: TestWiring (0.02s)
--- PASS: TestInstall (0.14s)
```

### A Helm chart in outline

A chart adds values, a release record and one command for the user. It changes nothing in the design. The mechanisms are in [[02 - Helm]].

| Part | In the chart | Watch out |
|---|---|---|
| CRD | Not in `templates/`. In `crds/`, or better delivered separately. | Helm does not upgrade files in `crds/`. A CRD in `templates/` is deleted by `helm uninstall`, **and with it every Courier in the cluster**. |
| Conversion part of the CRD | The namespace of the Service stands in it | `crds/` has no templates. So the namespace is fixed, or you deliver the CRD in another way. |
| Role and bindings | `templates/`, copied from the generated file | A test in CI compares the two |
| Deployment | Values for image, replicas, resources, gateway URL, name of the credential Secret | Every value is an API that you must keep |
| Certificate | A switch: cert-manager, or a Secret of the user | |

### Install, upgrade, uninstall

| | Order | Why |
|---|---|---|
| **Install** | 1. CRD. 2. Namespace, role, bindings. 3. Gateway credential, certificate. 4. Operator. 5. Couriers. | The program ends if the kind does not exist, and the Pod does not start without its Secrets |
| **Upgrade** 1.0 to 1.1 | 1. Role. 2. Certificate and Service. 3. **Program**, wait for the rollout. 4. **CRD**, wait until cert-manager has written the CA into it. 5. The first user of `v1`. | As soon as the CRD serves `v1`, the API server needs somebody who can convert |
| **Back** to 1.0 | 1. All clients back to `v1beta1`. 2. CRD. 3. Program. | The reverse. It works because `v1beta1` is still the stored version. |
| **Uninstall** | 1. All Couriers, wait until they are gone. 2. Operator. 3. CRD. 4. The rest. | Only the operator can remove the finalizers |

"Program before CRD" is an exception. Usually the CRD comes first, because the API server silently drops the fields that an old CRD does not know ([[08 - Operators - Patterns, Pitfalls and Lifecycle]]). Here the program must come first, because it contains the conversion webhook, and it may come first, because `store.go` writes nothing that the old CRD does not know.

Going back has a price: `limits.perHour` survives as an annotation, but release 1.0 ignores it. The gateway gets the settings without an hourly limit. And every Courier that somebody has written in `v1` keeps an entry in `managedFields` that names `v1`. Clean these entries before the CRD goes back, or server-side apply to these objects fails ([[03 - Conversion Webhooks and Moving a Type Through Versions]]).

### The mistake: the program goes first

`kubectl delete -f` with one file for everything, or a tool without an order, removes the operator before its objects. `TestWrongOrder` does this with the real program:

```text
  2.5s  removed the program, then the CRD
 12.5s  the CRD is still there: Terminating=True, InstanceDeletionInProgress: CustomResource deletion is in progress
 12.5s  the Courier is still there: deleted true, finalizers ["mail.example.com/account"]
 17.5s  started the program again: the CRD is gone, and the gateway has 0 keys
```

The CRD waits for the Courier, the Courier waits for its finalizer, and the finalizer waits for a program that no longer exists. In an earlier run I waited for more than a minute, with the same picture. It has no end.

Many guides now advise to remove the finalizer by hand. The Courier would then vanish, and the account with its valid key would stay at the gateway. **The better way out is the last line: start the operator again and let it finish.** It needs its ServiceAccount, its roles and its credential for this, so do not delete those first.

This is **release 1.1**.

## Release 1.2: the stored version moves

Release 1.1 serves `v1`, but etcd still holds `v1beta1`, and the owner references name it. Before `v1beta1` can end, both must move. This is a separate release, because it has its own way back.

### What changes

The file `store.go` reads and writes `v1` now, and the marker for the stored version moves to the `v1` type. The interesting part is the owner references.

The Deployment is applied in each pass. The entry in the list is identified by the UID of the owner, so the apply replaces the version in it. But **a key Secret is created once and never written again.** Its reference would name `v1beta1` for ever. When that version is no longer served, the garbage collector can no longer look up the owner. [[03 - Conversion Webhooks and Moving a Type Through Versions]] shows what may follow: children of a living owner are deleted, or children of a dead one stay. For this operator, a deleted key Secret means workers that cannot start.

So the pass checks the reference of the Secret and corrects it:

```go
// moveOwner corrects the version in the owner reference of a child that is never applied again.
func (r *CourierReconciler) moveOwner(ctx context.Context, c *v1.Courier, child client.Object) error {
	want := []metav1.OwnerReference{controllerRef(c)}
	if equality.Semantic.DeepEqual(child.GetOwnerReferences(), want) {
		return nil
	}
	before := child.DeepCopyObject().(client.Object)
	child.SetOwnerReferences(want)
	return r.Patch(ctx, child, client.MergeFrom(before))
}
```

Without this call, the test fails as expected:

```text
--- FAIL: TestOwnersMove (12.17s)
    owners_test.go:38: the Secret names v1: not after 10s, last state: [{mail.example.com/v1beta1 Courier invoices ...}]
```

### The bug that I did not plan

The role got the verb `patch` for Secrets, `TestRights` passed, and all tests of the release were green. Then the whole-life test ran with the real role and all three releases, one after the other, and stopped at the upgrade to 1.2:

```text
applying the workers: deployments.apps "invoices-courier" is forbidden:
    cannot set an ownerRef on a resource you can't delete: , <nil>
```

Whoever *changes* the owner references of an object needs the right to **delete** this object. The documentation of the admission plugin says so, and it makes sense: with a wrong owner, the garbage collector deletes the object. The rule does not apply when an object is created, so release 1.0 and 1.1 never needed it. My `TestRights` had not found it, because it gave only the *Secret* an old reference, not the Deployment. For Secrets the operator had the right to delete anyway.

I corrected three things: the role (`delete` for Deployments, in this release only), `TestRights`, which now starts with old references on both children, and the list `unseen`. With the plugin off, nobody would have noticed anything. With the plugin on, every pass of the operator would have failed after the upgrade, and the status would still have said `Ready`, because an unexpected error leaves the status as it is.

The same trap waits on the way back. Release 1.1 writes `v1beta1` into the reference again, and its own role has no `delete`. So I wrote `TestBack`, which goes from 1.2 to 1.1:

```text
 10.2s  release 1.1 with its own role: the owner is mail.example.com/v1
 10.6s  release 1.1 with the role of 1.2: the owner is mail.example.com/v1beta1
```

**When you go back, keep the newer role until the older program has settled.**

### The end of the old version

Four kinds of places can still name `v1beta1`. A small command, `cmd/migrate`, lists them. An administrator runs it, not the operator. With `--write` it also rewrites every Courier, so that it is stored in `v1`:

```go
// Run rewrites every Courier, so that it is stored in the storage version of today. The same write drops
// what managedFields says about ordinary writers of the old version. Then it corrects the CRD.
func Run(ctx context.Context, c client.Client, old string) error {
	var all v1.CourierList
	if err := c.List(ctx, &all); err != nil {
		return err
	}
	for i := range all.Items {
		courier := &all.Items[i]
		before := courier.DeepCopy()
		courier.ManagedFields = slices.DeleteFunc(courier.ManagedFields, func(m metav1.ManagedFieldsEntry) bool {
			return m.APIVersion == old && m.Operation == metav1.ManagedFieldsOperationUpdate
		})
		if len(courier.ManagedFields) == 0 {
			courier.ManagedFields = []metav1.ManagedFieldsEntry{{}} // an empty list would change nothing
		}
		if err := c.Patch(ctx, courier, client.MergeFromWithOptions(before, client.MergeFromWithOptimisticLock{})); client.IgnoreNotFound(err) != nil {
			return err
		}
	}
	crd := definition()
	if err := c.Get(ctx, client.ObjectKeyFromObject(crd), crd); err != nil {
		return err
	}
	if err := unstructured.SetNestedStringSlice(crd.Object, []string{v1.SchemeGroupVersion.Version}, "status", "storedVersions"); err != nil {
		return err
	}
	return c.Status().Update(ctx, crd)
}
```

One write does two jobs. The new storage version changes the stored bytes, and the entries of the old version leave `managedFields`. Entries of the operation `Apply` stay in the list on purpose: they belong to a person or a GitOps tool that must first apply the object in `v1` itself. Until then the command reports them.

The order of the release is then:

1. Role, then program 1.2, and wait for one pass over each Courier. Now all owner references name `v1`.
2. CRD of 1.2: `v1` is the stored version. From here on, the CRD of 1.0 is refused ([[03 - Conversion Webhooks and Moving a Type Through Versions]]).
3. `migrate --write`, and repeat it until it lists nothing.
4. In a later release: `served: false` for `v1beta1`. In one more release: remove it, and after that the conversion code.

## The whole life

Each stage has its own tests. None of them can say whether the releases fit together. The last test runs the real programs, built from the three folders, as separate processes. They log in with the token of their ServiceAccount and have only the rights of their role. The workers are simulated: each running Pod sends a mail every 10 milliseconds, with the key that was in its Secret when it started. After its deletion it goes on for more than a second. The gateway counts what it refuses.

```mermaid
sequenceDiagram
    participant T as Test
    participant O as Operator processes
    participant K as API server and real controllers
    participant G as Gateway
    T->>O: start 1.0
    T->>K: create the Courier of stage 1
    O->>G: account, key 1
    T->>K: scale the workers to 0 by hand
    O->>K: repair
    T->>K: keyVersion 2
    O->>G: key 2
    T-xO: SIGKILL
    Note over O: the standby takes over
    O->>G: delete key 1
    T->>O: 1.1 starts, 1.0 stops
    T->>K: CRD of 1.1, perHour in v1
    T->>O: 1.2 starts, 1.1 stops
    T->>K: CRD of 1.2, migrate, stop serving v1beta1
    T->>K: delete the Courier
    O->>G: delete the account
```

```text
  2.4s  release 1.0 runs
  3.0s  the Courier is ready
  3.1s  somebody scaled the workers to 0, and the operator repaired it
  5.7s  killed the leader: the gateway knows the keys [1 2], the status says 1
 23.4s  the standby has finished the replacement 18s later: keys [2], status 2
 25.6s  release 1.1 runs, with the CRD of 1.0
 25.8s  the CRD of 1.1 serves v1, and a limit per hour has reached the gateway
 29.6s  release 1.2 runs. migrate says:
          CRD: storedVersions has v1beta1
          Courier shop/invoices: manager "operator" (Update)
          Courier shop/invoices: manager "life.test" (Update)
          Courier shop/invoices: manager "operator" (Update)
          4 places still name mail.example.com/v1beta1
 30.0s  migrate --write says: ""
 30.0s  v1beta1 is no longer served
 35.1s  the workers have sent 6282 mails, the gateway has refused 0, the Deployment is still at generation 4
 36.6s  the Courier, its account and its children are gone
 36.7s  the CRD is gone
--- PASS: TestLife (36.79s)
```

Three runs one after the other gave 6,282, 5,991 and 6,236 accepted mails before the deletion, and no refused one. Read four things in this output:

- **The crash happened at the worst time.** Both keys were valid, the rollout had begun, and nobody was in charge for 18 seconds. The mails went on. That is what the order of the steps buys.
- **The generation is 4.** The creation was 1, the change by hand 2, the repair 3, the new key 4. Two upgrades of the operator did not change it. An upgrade that changes the Pod template restarts the workers of *all* Couriers at once ([[08 - Operators - Patterns, Pitfalls and Lifecycle]]), so this line is checked by the test.
- **After `v1beta1` was gone, the children stayed.** The test changes the Secret five more times, so that the real garbage collector looks at it again. All references name `v1` by then.
- **The count ends before the deletion.** After it, the account goes first and the workers a moment later. Their last mails are refused. This is a gap in the design, see stage 13.

This is the central test, and I would not start with it. It needs 37 seconds, five programs and three controllers. When it fails, you first have to find out where. The small tests tell you that at once. It is there for what they cannot see, and it found a real bug. (`TestWrongOrder` and `TestBack` use the same environment.)

## Stage 13: what is still missing

The operator is finished as a program. For production I would not install it yet. A review asks what happens in the cases that no stage has treated. **The answers are reasoning from the code, not test results.** Only the way back from 1.2 to 1.1 was tested:

| Question | Today | What I would do |
|---|---|---|
| Can I stop it for one Courier? | No. A manual change is undone within a second. | A pause annotation with a visible condition ([[08 - Operators - Patterns, Pitfalls and Lifecycle]]) |
| Are mails lost at the deletion? | Yes. The account ends before the workers. | On deletion, first scale to 0 and wait for `settled`, then delete the account |
| What if somebody deletes a key Secret? | The operator makes a new token, and the gateway accepts only this one. The running workers still have the old token. The Secret is immutable, and the documentation recommends to recreate the Pods after such a replacement. Until then all their mails are refused. | Notice that the gateway knows a key without a Secret, and raise the version internally, or put a hash of the token's fingerprint into the Pod template |
| What if two leaders work at the same time? | It is rare but possible: a leader that was frozen goes on where it stopped. Kubernetes refuses its old status, and `noNewerKey` protects the keys. The gateway has no such check. It accepts old limits until the next look of the real leader. If the Courier was deleted meanwhile, a late `PUT` creates the account again, and nobody removes it. | A version number that the gateway compares, if it offers one. Otherwise a regular job that lists the accounts whose UID no Courier has. |
| What if the gateway URL is wrong? | A 404 from a wrong server counts as "no account". A Courier that is deleted at this moment loses its finalizer, and its account stays. | Before the cleanup, ask for something that must exist, for example the operator's own identity at the gateway |
| Can a Secret be left over? | Yes, until the Courier is deleted. If the process dies after it has stored `key-v2` and before the gateway knows it, and the user goes on to version 3, no list names `key-v2` any more. In release 1.2, `cmd/migrate` then keeps reporting its old owner reference. | Give the Secrets a label, and let a person or a job look for old ones |
| What if a Courier is restored from a backup? | It has a new UID. The old account still owns the sender, so the condition says `SenderTaken`. | A field to adopt an existing account, used by a person on purpose |
| What if the gateway is down for a day? | The workers keep running. A manual change of the Deployment is not repaired in this time, because the pass ends at its first step. | Decide whether the repair may run without the gateway, with the last known settings |
| Who notices that the operator fails? | An unexpected error leaves `Ready` as it was | Alerts on `controller_runtime_reconcile_errors_total`, on `courier_status_condition` that is not `True` for some time, and on a missing leader |
| May any team use any image and any sender? | Yes, whoever may create a Courier | An admission policy for allowed registries, and a rule which namespace may use which domain ([[05 - Admission Control, Webhooks and CEL Policies]]) |
| Which rights has a team? | Only what an administrator grants | Roles for viewing and editing Couriers, joined to the built-in roles. The scaffold had them. |
| Do 2,000 Couriers work? | Unknown. One worker handles one after the other. | More workers, a limit for requests to the gateway, a load test ([[07 - Controller Performance and Scale]]) |
| Can `kubectl scale` or an autoscaler use it? | No | The `scale` subresource |
| Do the workers have resource requests, probes, a disruption budget? | No | Fields in the spec with defaults, or one field with a partial Pod template |
| Does it work in a real cluster? | Not tested: image, Service, certificates, real kubelet, real network | A test in a disposable cluster for each release. This is the job of the deleted `test/e2e/`. |
| How does a wrong release come back? | From 1.1: possible. From 1.2: only to 1.1, with the role of 1.2, and only while `v1beta1` is still served. | Write it in the release notes, and test it in the same way as the upgrade |

You do not need all of it. But each line should be a decision that somebody has written down, not a surprise in the first bad night.

## Worked examples

> [!info] How these were built
> Example 1 follows the list of writes that the sweep test printed, joined with the code. Example 2 is arithmetic from the default values in controller-runtime v0.25.3 and client-go v0.38.0, compared with the measured runs. Example 3 is read from the code and not run.

### Example 1: one key replacement, write by write

The Courier is settled with version 1. The user sets `keyVersion: 2`. The generation of the Courier rises, the event passes the filter, and the first pass starts.

| Pass | Woken by | Writes | Keys at the gateway | Status after it |
|---|---|---|---|---|
| 1 | New generation of the Courier | Create Secret `invoices-key-v2`. `PUT` key 2. Apply the Deployment with the new Secret. Write the status. | 1, 2 | `KeyCurrent` `False`, `Ready` `False`, `keyVersion: 1` |
| 2 | All new workers available, one old one still ending | Apply, no change. Write the status. | 1, 2 | `Ready` `True`, `KeyCurrent` still `False` |
| 3 | `terminatingReplicas` is 0 | Apply, no change. Delete Secret `invoices-key-v1`. `DELETE` key 1. Write the status. | 2 | `KeyCurrent` `True`, `keyVersion: 2` |

In a real rollout, more Deployment events arrive between pass 1 and 2. Each gives a pass that applies the same Deployment and writes nothing else.

Suppose the process dies in pass 3, after the Secret is deleted and before the `DELETE` of key 1. The next process reads the account and still sees version 1 in its list. It finds the Deployment settled, deletes a Secret that no longer exists (which counts as success), and then the key. If the order were the other way round, the old version would be missing from the list after the crash, and its Secret would stay until the Courier is deleted.

### Example 2: how long nobody works after a crash

The leader renews its Lease every 2 seconds. The Lease lasts 15 seconds. A standby looks at it after a random pause of 2 to 4.4 seconds (`RetryPeriod` with `JitterFactor` 1.2), and counts the 15 seconds from the moment at which *it* saw the last change.

| | Shortest | Longest |
|---|---|---|
| Last renewal before the crash | 2 s before | Just before |
| The standby sees it | At once | 4.4 s later |
| The Lease counts as expired | 15 - 2 = 13 s after the crash | 4.4 + 15 = 19.4 s |
| The standby looks again | At once | 4.4 s later |
| **Gap** | **13 s** | **23.8 s** |

The measured runs gave 15 to 18 seconds, including the work after the takeover. After a normal stop the gap is usually a few seconds at most, since the old leader releases the Lease and the standby only waits for its next look. Do not count on it: in one of six runs of `TestBack` the change of the leader took about 17 seconds longer, as after a crash. I did not find the cause.

### Example 3: a new template during an outage

The gateway is down, and a user corrects a typing error in the ConfigMap.

1. The API server sends the new metadata of the ConfigMap to the operator. The index finds `invoices`.
2. The pass asks the gateway for the account. The answer is 503, so `ErrUnavailable`.
3. The pass ends there. It has not looked at the ConfigMap. The status gets `AccountReady: Unknown`. `Ready` stays `True`, because the generation is the same.
4. The pass returns the error, so the queue tries again with a growing pause: 5 ms, 10 ms, 20 ms and so on.
5. The gateway is back. The next try goes through all steps, finds the new hash, and applies the Deployment. After a long outage this try can be far away, because the pause grows up to 1,000 seconds by default.

So the change is not lost, but late. No event is needed a second time: the pass reads the present content, not the content of the event.

## Good practice

- **Write the object before the types, and test exactly this file.** Rule of thumb: whoever cannot explain a field in one line has not finished the design. To test it, give the YAML to a user and ask what it will do.
- **Make a day-2 action a state if you can.** Rule of thumb. Test it by applying the same manifest twice.
- **Always force conflicts for the fields you manage, and apply no others.** Documented on the Server-Side Apply page for controllers. The test is a manual change of one managed and one foreign field.
- **Check the child's `observedGeneration` before you believe its status.** Rule of thumb, tested in stage 5.
- **Store a random value before you use it, and remove the entry in the to-do list last.** Rule of thumb. The sweep over all writes tests both.
- **Treat a missing number as unknown.** Rule of thumb, for `terminatingReplicas` and every other field behind a feature gate. To test it, remove the field from the status in a test, and see that nothing is deleted.
- **Turn the timers off in tests for watches.** Rule of thumb. Then break the watch on purpose, and let the test fail ten times.
- **Ask who can guarantee a rule before you write a webhook.** Rule of thumb. Send two requests at the same moment.
- **Generate the role, and compare it with the requests in both directions.** Rule of thumb. Include the state that the *previous* release left behind.
- **Turn on `OwnerReferencesPermissionEnforcement` in your test environment.** Rule of thumb: it is documented and off by default, and your users may have it on.
- **Let the program read and write the old version for one release.** Rule of thumb. The test is the new program with the old CRD.
- **Move the owner references before the old version ends.** Rule of thumb, with the reasons in [[03 - Conversion Webhooks and Moving a Type Through Versions]]. The list of `cmd/migrate` is the test.
- **Test the uninstall like a feature.** Rule of thumb. Do it in both orders once, so that you know how the wrong one looks.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Build error in a package that you never imported | `k8s.io` modules of different releases | Raise all of them together |
| A zero is stored as the default | Plain integer with `omitempty` | A pointer |
| `Apply failed with 1 conflict` in an endless loop | Apply without force | `client.ForceOwnership`, and apply fewer fields |
| `Ready` directly after a change, then not ready | Status of the child belongs to its old generation | Compare `observedGeneration` with the generation |
| A few refused requests at each key replacement | Old key removed while old Pods still end | Wait until `terminatingReplicas` is 0 |
| `KeyCurrent` stays `False` for ever, workers are fine | `terminatingReplicas` is missing, or a Pod hangs in termination | Look at the Deployment status and the old Pods |
| Deletion hangs, the log says "does not know this account" | "Not found" is treated as an error in the cleanup | Count it as success |
| A change of a ConfigMap works only after minutes | A filter drops the event, and a timer repairs it | Predicates only on `For` |
| `SenderTaken`, but no other Courier has this sender | An account of an old UID, for example after a restore | Find the account at the gateway and decide by hand |
| `NewerKey` stays in the status | The gateway has a key from the future of this Courier, for example after a restore of etcd | Raise `keyVersion` above the newest key at the gateway |
| An alert for an object that no longer exists | A gauge that is set and never deleted | A collector |
| `cannot set blockOwnerDeletion if an ownerReference refers to a resource you can't set finalizers on` | Missing `update` on the `finalizers` subresource of the owner | Add the right |
| `cannot set an ownerRef on a resource you can't delete` | An owner reference is changed without the right to delete the child | Add `delete` for this type |
| The new release ends at the start with `no matches for mail.example.com/v1` | The CRD does not serve the version that the program reads | CRD first, or a program that still reads the old version |
| CRD or Courier stays in deletion | The operator was removed first | Start it again with its roles and its credential |

## Debugging

Start from the object, and go outwards:

1. **`kubectl get courier invoices -o yaml`.** Is `status.observedGeneration` equal to `metadata.generation`? If not, no pass has succeeded for this spec. Go to step 3.
2. **The conditions.** `AccountReady`, `KeyCurrent` and `Ready` follow the order of the pass. The first one that is not `True` is the place to look. `kubectl describe` adds the events, one for each new reason.
3. **The log of the leader.** The Lease names it: `kubectl -n courier-system get lease courier-operator.mail.example.com -o yaml`. A standby logs nothing about Couriers. An unexpected error stands there with the name of the object, again and again with growing pauses.
4. **The metrics.** `courier_gateway_requests_total` with the code `none` or `5..` is an outage of the gateway, `401` is the operator's own credential.
5. **The Deployment.** `metadata.managedFields` shows who else writes to it. `status.terminatingReplicas` answers why an old key is still there.
6. **Before the end of a version:** `cmd/migrate` without `--write` lists what is left.

If the status looks healthy and the object does nothing, do not trust the status. An unexpected error does not change it, so compare it with the log.

### Where the docs and the code differ

| Topic | The docs say (page) | v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| Right to change `ownerReferences` | "only users with **delete** permission to the object can change it" (Admission Controllers, `OwnerReferencesPermissionEnforcement`) | The check is skipped when the object is created. Only `blockOwnerDeletion` is checked then (`plugin/pkg/admission/gc/gc_admission.go`). | An operator that only creates children seems to need no `delete`. The first release that changes an owner reference does. |

## Checklist

**Design**

- [ ] At least one need goes beyond a chart: an outside system, an order that depends on what is running, a cleanup
- [ ] The object was written and shown to a user before the first type
- [ ] No field is a verb
- [ ] Every known limit is in the schema, with a message that tells the user what to do

**Behaviour**

- [ ] The whole child is applied with force in each pass, by a pure function
- [ ] Objects with a foreign owner are reported and not touched, also when something is deleted
- [ ] A process with an old view of the object cannot remove something new
- [ ] The outside client separates "not there" from "no answer"
- [ ] The finalizer is stored before the first outside request
- [ ] Values that cannot be computed again are stored before their use
- [ ] The cleanup succeeds if there is nothing left to clean

**Tests**

- [ ] Every write is broken in three ways, and a promise is checked after each pass
- [ ] Tests for watches run without timers and have been seen failing
- [ ] The operator runs in a test with exactly its shipped role
- [ ] Every bug that you have fixed has a test that failed before

**Release**

- [ ] The new program was tested with the old CRD
- [ ] The Pod template of the children is the same before and after the upgrade, or the release notes say so
- [ ] No owner reference, no `managedFields` entry and no `storedVersions` entry names a version that ends
- [ ] The uninstall is written down and tested: objects, program, CRD
- [ ] The list of stage 13 has an answer in each line

## Try it yourself

Each exercise needs the project, and the last one a throwaway cluster that you can afford to break.

1. **Drain at the deletion.** Change the operator so that no mail is refused when a Courier is deleted. Observe how the list of writes in the sweep test grows, and which new broken lives fail at first.
2. **A pause switch.** Add an annotation that stops the operator for one Courier. Decide what a deletion does while it is set, and write the test for it first.
3. **The deleted Secret.** Write a test in which somebody deletes the present key Secret while two workers run. Let it fail, then find a solution that does not need a watch on Secrets.
4. **The wrong order.** Install the operator with real images in the throwaway cluster, delete its namespace while a Courier exists, and observe what hangs. Bring the cluster back to a clean state without removing a finalizer by hand.

## Sources

**Kubernetes documentation (kubernetes.io, source of 2026-12-27):**

- Admission Controllers (`OwnerReferencesPermissionEnforcement`): `/docs/reference/access-authn-authz/admission-controllers/`
- Server-Side Apply (using server-side apply in a controller): `/docs/reference/using-api/server-side-apply/`
- Deployments (terminating Pods): `/docs/concepts/workloads/controllers/deployment/`
- Secrets (immutable Secrets): `/docs/concepts/configuration/secret/`
- Extend the Kubernetes API with CustomResourceDefinitions: `/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/`
- Versions in CustomResourceDefinitions: `/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/`
- Labels and Selectors (length of a value): `/docs/concepts/overview/working-with-objects/labels/`
- Pod Security Admission: `/docs/concepts/security/pod-security-admission/`
- Kubernetes API Concepts (streaming lists): `/docs/reference/using-api/api-concepts/`

**The GitHub repository `kubernetes/kubernetes` at tag v1.38.0:**

- `plugin/pkg/admission/gc/gc_admission.go`
- `pkg/controller/deployment/util/deployment_util.go` (`GetTerminatingReplicaCountForReplicaSets`)
- `staging/src/k8s.io/apiextensions-apiserver/pkg/controller/finalizer/crd_finalizer.go`
- `staging/src/k8s.io/client-go/tools/leaderelection/leaderelection.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

**Other projects:**

- The GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3: `pkg/manager/internal.go`, `pkg/envtest/server.go`, `pkg/envtest/crd.go`, `pkg/webhook/conversion/`
- The GitHub repository `kubernetes-sigs/controller-tools` at tag v0.23.0: `pkg/crd/markers/`
- The GitHub repository `kubernetes-sigs/kubebuilder` at tag v4.16.0: the generated project, and `testdata/` for the cert-manager objects

## Self-check questions

1. Why is `keyVersion: 2` a better API than an annotation `rotate-now: "true"`?
2. The operator writes the Secret first and tells the gateway the key afterwards. What goes wrong in the other order, and when?
3. All new workers are available. Why may the old key still not be deleted, and what does a missing `terminatingReplicas` mean?
4. The webhook that checks for a unique sender reads without a cache and has no bug. Why can two Couriers with the same sender still be stored?
5. A colleague removes `couriers/finalizers` from the role, because no request ever uses it. What happens, and in which clusters?
6. Why does release 1.1 write `v1beta1` into owner references, although its code works with `v1`?
7. After the upgrade to 1.2 the owner references of the Deployments moved without any new code, those of the Secrets did not. Why?
8. Somebody has deleted the operator and then the CRD, and both the CRD and a Courier hang. What do you do, and why not remove the finalizer?

> [!success]- Answers
> 1. It is a state and not a command. It can be applied many times, nobody has to reset it, a crash loses nothing, and comparing it with the status tells whether the work is done.
> 2. If the process dies between the two steps, the gateway knows a key that nobody can read any more, since the token was random and only in memory. With the Secret first, the next process finds the token and sends it again.
> 3. Old Pods still run through their grace period and send mails with the old key. A missing number means that the count is unknown, because the feature is off or a ReplicaSet has not reported. The operator must then keep the key.
> 4. Objects are stored after admission. During both checks neither Courier is stored, so neither check can see the other one. Only the place that stores the value can refuse the second one.
> 5. In clusters with the admission plugin `OwnerReferencesPermissionEnforcement`, creating a child with `blockOwnerDeletion: true` is refused. In all other clusters nothing happens. The API server checks this right itself, so it does not appear among the requests.
> 6. The CRD may still be the one of release 1.0, which knows only `v1beta1`, and somebody may go back to it. The garbage collector must be able to look up the owner in the version that the reference names.
> 7. The Deployment is applied in each pass, and the apply replaces the entry with the same UID. A key Secret is created once and never applied again, so the pass has to correct its reference explicitly.
> 8. Start the operator again, with its ServiceAccount, roles and gateway credential. It deletes the account and removes the finalizer, and then the CRD goes too. Without the finalizer the Courier would vanish, but its account and its valid key would stay at the gateway.

**Next:** [[Kubernetes/10 Extending Kubernetes/02 API Server Extensions/_landing]]
