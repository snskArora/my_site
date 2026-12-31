#kubernetes #extending

# Testing and Debugging Controllers

> [!abstract] What you will learn
> - Which kind of test finds which kind of controller bug, measured on one controller with eleven bugs, one at a time.
> - Why a test of the happy path passes with every bug in the controller's code.
> - What the fake client and envtest do not do, shown by asking both the same questions.
> - How to break every single step of a reconcile, in three ways, with less than a hundred lines of code.
> - How to test that something does *not* happen, how to test hours in milliseconds, and how to run many managers in one envtest.
> - How to test an upgrade against objects that an old release left behind.
> - How to read the logs, metrics, events, goroutine dump and profiles of a sick controller, line by line.
> - What to run in CI, in which order, and how long it takes.

## Summary

Controllers fail in a special way. The code is short, and each line looks right. The bug is in the time *between* two lines: another writer was there, the process stopped, the cache was behind, an answer was lost. Normal tests call the code once, in peace, and see nothing.

This file takes one small controller with eight planted bugs and hunts them. Three more bugs appear on the way: one that nobody planted, and two that only an upgrade shows. Five statements carry the file:

1. **The happy path proves little.** The test that creates an object, runs the reconcile and checks the result passed with *each* of the ten bugs in the controller's code, on the fake client and on a real API server.
2. **Test the invariant, not the steps.** "One route, one Job, nothing left after deletion" must hold after any failure at any point. A loop can try all points.
3. **Each level is blind in its own way.** The fake client has no schema and no delay. envtest has no garbage collector. Neither has a kubelet.
4. **A test for "nothing happens" needs a signal, not a pause.** Otherwise it passes because it looked too early.
5. **In production, start with rates.** A healthy, idle controller does nothing. Most bugs show as something that never stops, or as something that never ends.

The basics of envtest are in [[04 - Writing Controllers with controller-runtime]], and those of client-go's fake clientset in [[02 - Programming Against the API - client-go and Friends]]. Design against these failures is in [[05 - Advanced Controller Design]]. Tuning and benchmarks are in [[07 - Controller Performance and Scale]].

### What was run

Everything in this file was compiled and run. The output is real. It is shortened where a line shows `...`, and file paths and repeated fields are cut.

| Item | Version or value |
|---|---|
| API server and etcd | kube-apiserver v1.38.0 and its etcd, started by envtest on 127.0.0.1 |
| Controller, envtest tests | `k8s.io/*` v0.38.0, controller-runtime v0.25.3 |
| Tests with the fake client | `k8s.io/*` v0.37.0, controller-runtime v0.25.3 (the reason is explained below) |
| Go | 1.27.4 |
| Machine | Laptop, AMD Ryzen 7 7445HS, 12 threads, 14 GiB of memory, shared with other work |

controller-runtime v0.25.3 names `k8s.io/*` v0.37.0 in its `go.mod`. The project does not promise that other versions work. For production, keep the versions that it names.

**Not run:** a full cluster. What is said about that level comes from the documentation and from reading code.

## The patient

A **Preview** is a short-lived copy of an application, for example for one pull request. The controller

- creates a Deployment with the given image,
- starts one Job that fills a database with sample data ("seed job"),
- registers a host name in a load balancer that has its own API, outside Kubernetes ("the router"),
- deletes the Preview when its time is over.

```yaml
apiVersion: ci.example.com/v1
kind: Preview
metadata:
  name: pr-17
  namespace: shop
spec:
  image: registry.example.com/web:1.4.2
  ttl: 24h
```

The outside world is an interface. This is the first decision that makes a controller testable:

```go
// Router is what the controller needs from the load balancer.
type Router interface {
	// Register creates the route id, or changes its host.
	Register(ctx context.Context, id, host string) error
	Unregister(ctx context.Context, id string) error
}
```

So is the clock. The reconciler never calls `time.Now`:

```go
type Reconciler struct {
	client.Client
	Router   router.Router
	Clock    clock.PassiveClock
	Recorder events.EventRecorder

	registered map[types.UID]string // hosts this process has registered
}

func (r *Reconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	p := &civ1.Preview{}
	if err := r.Get(ctx, req.NamespacedName, p); err != nil {
		return ctrl.Result{}, err
	}
	if !p.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, r.finalize(ctx, p)
	}

	now := r.Clock.Now()
	left, ends := remaining(p, now)
	if ends && left <= 0 {
		err := r.Delete(ctx, p, client.Preconditions{UID: &p.UID, ResourceVersion: &p.ResourceVersion}) // not if the TTL was changed meanwhile
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if err := r.setFinalizer(ctx, p, controllerutil.AddFinalizer); err != nil {
		return ctrl.Result{}, err
	}

	before := p.Status.DeepCopy()
	if err := r.ensureRoute(ctx, p); err != nil {
		r.Recorder.Eventf(p, nil, corev1.EventTypeWarning, "RouteFailed", "Register", "Router: %v", err)
		return ctrl.Result{}, fmt.Errorf("registering route: %w", err)
	}
	if err := r.ensureSeedJob(ctx, p); err != nil {
		return ctrl.Result{}, fmt.Errorf("creating seed job: %w", err)
	}
	dep, err := r.ensureDeployment(ctx, p)
	if err != nil {
		return ctrl.Result{}, fmt.Errorf("writing deployment: %w", err)
	}

	p.Status.Host = hostFor(p)
	p.Status.ObservedGeneration = p.Generation
	meta.SetStatusCondition(&p.Status.Conditions, readyCondition(p, dep, now))
	if !equality.Semantic.DeepEqual(before, &p.Status) {
		if err := r.Status().Update(ctx, p); err != nil {
			return ctrl.Result{}, err
		}
	}
	if !ends {
		return ctrl.Result{}, nil
	}
	return ctrl.Result{RequeueAfter: left}, nil
}
```

> [!tip] Stop here and look for bugs
> The code above and below contains all eight. It passes a review easily: errors are wrapped, status is written only when it differs, the finalizer comes before the outside resource. Note what you find, and compare at the end.

```go
func (r *Reconciler) finalize(ctx context.Context, p *civ1.Preview) error {
	if !controllerutil.ContainsFinalizer(p, Finalizer) {
		return nil
	}
	err := r.Router.Unregister(ctx, routeID(p))
	if err != nil {
		r.Recorder.Eventf(p, nil, corev1.EventTypeWarning, "RouteFailed", "Unregister", "Router: %v", err)
		return fmt.Errorf("removing route: %w", err)
	}
	r.forget(p.UID)
	return client.IgnoreNotFound(r.setFinalizer(ctx, p, controllerutil.RemoveFinalizer))
}

// setFinalizer writes only if change did something.
func (r *Reconciler) setFinalizer(ctx context.Context, p *civ1.Preview, change func(client.Object, string) bool) error {
	base := p.DeepCopy()
	if !change(p, Finalizer) {
		return nil
	}
	patch := client.MergeFrom(base)
	return r.Patch(ctx, p, patch)
}

func (r *Reconciler) ensureRoute(ctx context.Context, p *civ1.Preview) error {
	id := routeID(p)
	p.Status.RouteID = id
	if r.known(p.UID) == hostFor(p) {
		return nil
	}
	if err := r.Router.Register(ctx, id, hostFor(p)); err != nil {
		return err
	}
	r.remember(p.UID, hostFor(p))
	return nil
}

func (r *Reconciler) ensureSeedJob(ctx context.Context, p *civ1.Preview) error {
	labels := map[string]string{previewOf: p.Name}
	var jobs batchv1.JobList
	if err := r.List(ctx, &jobs, client.InNamespace(p.Namespace), client.MatchingLabels(labels)); err != nil {
		return err
	}
	if len(jobs.Items) > 0 {
		return nil
	}
	job := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{
		Namespace:    p.Namespace,
		GenerateName: p.Name + "-seed-",
		Labels:       labels,
	}}
	job.Spec.Template.Spec = corev1.PodSpec{
		RestartPolicy: corev1.RestartPolicyNever,
		Containers:    []corev1.Container{{Name: "seed", Image: p.Spec.Image, Args: []string{"seed"}}},
	}
	if err := controllerutil.SetControllerReference(p, job, r.Scheme()); err != nil {
		return err
	}
	return r.Create(ctx, job)
}
```

```go
func (r *Reconciler) ensureDeployment(ctx context.Context, p *civ1.Preview) (*appsv1.Deployment, error) {
	labels := map[string]string{previewOf: p.Name}
	dep := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Namespace: p.Namespace, Name: p.Name}}
	_, err := controllerutil.CreateOrUpdate(ctx, r.Client, dep, func() error {
		if dep.CreationTimestamp.IsZero() {
			dep.Spec.Selector = &metav1.LabelSelector{MatchLabels: labels}
			dep.Spec.Template.Labels = labels
			dep.Spec.Template.Spec.Containers = []corev1.Container{{Name: "app"}}
		}
		dep.Spec.Template.Spec.Containers[0].Image = p.Spec.Image
		return controllerutil.SetOwnerReference(p, dep, r.Scheme())
	})
	return dep, err
}

func (r *Reconciler) known(uid types.UID) string {
	return r.registered[uid]
}

func (r *Reconciler) remember(uid types.UID, host string) {
	if r.registered == nil {
		r.registered = map[types.UID]string{}
	}
	r.registered[uid] = host
}

func (r *Reconciler) forget(uid types.UID) {
	delete(r.registered, uid)
}
```

The decisions that need no API are plain functions:

```go
// routeID names the route of a Preview.
func routeID(p *civ1.Preview) string {
	if p.Status.RouteID != "" {
		return p.Status.RouteID
	}
	return string(uuid.NewUUID())
}

// remaining returns false for a Preview without a TTL.
func remaining(p *civ1.Preview, now time.Time) (time.Duration, bool) {
	return expiryOf(p).Sub(now), p.Spec.TTL.Duration > 0
}

// readyCondition is a pure function: same input, same answer.
func readyCondition(p *civ1.Preview, dep *appsv1.Deployment, now time.Time) metav1.Condition {
	c := metav1.Condition{
		Type:               "Ready",
		Status:             metav1.ConditionFalse,
		Reason:             "Progressing",
		ObservedGeneration: p.Generation,
		Message:            "No end date",
	}
	if left, ends := remaining(p, now); ends {
		c.Message = fmt.Sprintf("Expires in %s", left)
	}
	if dep.Status.ObservedGeneration >= dep.Generation && dep.Status.AvailableReplicas > 0 {
		c.Status, c.Reason = metav1.ConditionTrue, "Available"
	}
	return c
}
```

The controller watches Previews and owns two types:

```go
func (r *Reconciler) SetupWithManager(mgr ctrl.Manager, o controller.Options) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&civ1.Preview{}).
		Owns(&appsv1.Deployment{}).
		Owns(&batchv1.Job{}).
		WithOptions(o).
		Complete(r)
}
```

### One bug at a time

With all bugs in place, they hide each other. In this example, the test for the wrong owner reference *passed* when all eight bugs were present. The hot loop reconciled the object hundreds of times per second, so nobody noticed that an event was missing. After a fix, run all tests again: the next bug may only now be visible.

For the measurements, the repository holds the *correct* controller, and each bug is a small diff. A script applies one of them backwards to a copy, and hands the copy to Go with the build flag `-overlay`, which replaces files at compile time without touching the source tree:

```bash
python3 hack/with_bugs.py finalizer -- go test ./...
```

This technique is called **mutation testing**. It answers a question that coverage cannot answer: *would my tests notice?* Coverage says only that a line was executed. You can do it by hand in a minute: break one line on purpose, and see whether a test fails.

## The levels

| Level | What is real | What it cannot see |
|---|---|---|
| **Pure function** | Your decisions | Everything around them |
| **Fake client**, `Reconcile` called by hand | Your whole reconcile, with an imitation of the API in memory | Schema, defaults, admission, permissions, `generation`, watches, delay |
| **envtest**, `Reconcile` called by hand | The API server: schema, defaults, conflicts, admission | Watches, predicates, handlers, cache delay, several workers |
| **envtest with a running manager** | All of the above, and the cache with its delay | Built-in controllers, garbage collector, kubelet, scheduler, network |
| **Full cluster** | Everything | Rare timing. It is also slow, and you cannot stop it at a chosen point. |

### The same behaviour at each level

The behaviour is "a Preview whose Deployment becomes available is reported as ready".

| Level | One test | Start-up cost of the package |
|---|---|---|
| Pure function | 0.0002 ms | None |
| Fake client | 13 ms | None |
| envtest, by hand | about 280 ms | 1.1 to 2.3 s for etcd and the API server |
| envtest with a manager | about 280 ms | The same |
| Full cluster | Not measured | Creating the cluster, building and loading the image, pulling images, starting Pods |

The first is a benchmark, the others are means of 30 runs (200 for the fake client). So a real API server costs a factor of about twenty over the fake one for each test, but it is still far below a second. **The start is what costs, so start it once per package**, in `TestMain`.

> [!info] The first object of a new CRD takes two seconds longer
> The first envtest test of a run took about 2 s more than the others. The API server does this on purpose. If a CRD was established less than two seconds ago, a create request for its objects sleeps for two seconds, so that in a cluster with several API servers the others have time to learn about the type (`staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/customresource_handler.go`). It happens once per CRD and environment, and is one more reason to share the environment.

### Which level finds which bug

Each row is one bug. All tests ran against each of them. A name is the test that failed, and a dash means that everything passed.

| Bug | Pure function | Fake client | envtest, by hand | envtest with a manager |
|---|---|---|---|---|
| Hot loop | `ConditionIgnoresTheClock` | `Quiet` | `Quiet` | `TestQuiet` |
| Missing `NotFound` case | - | `Missing`, `Sweep` | `Missing`, `Sweep` | - |
| Lost update | - | `OtherWriter` | `OtherWriter` | - |
| Finalizer that never ends | - | `Sweep` | `Sweep` | - |
| Stale-cache duplicate | - | `StaleJobs` | `StaleJobs` | Only with a slowed watch |
| Wrong owner reference | - | `Owned` | `Owned` | `TestReady`, `TestCollectable` |
| Data race | - | `Parallel`, only with `-race` | -, even with `-race` | `TestBurst`, only with `-race` |
| Restart in the middle | - | `Sweep` | `Sweep` | `TestRestart` |
| Forgotten route ID (not planted) | - | `Sweep` | `Sweep` | - |
| Lost routes after an upgrade | - | - | - | Only the upgrade test |
| Default that deletes old objects | - | - | - | Only the upgrade test |

How to read this:

- **The level matters less than the question.** Most bugs were found on the fake client, by a test that *creates the bad moment on purpose*. The real API server did not find more by being real.
- **A running manager finds what is wired wrongly**: watches, owners, permissions. It is poor at rare timing. The stale-cache duplicate did not appear in 20 runs with 21 objects each.
- **Nothing replaces the two rows at the bottom.** They need old data.
- The table does not say that envtest is optional. The bugs in it were chosen for their timing. The next section shows the class that the fake client cannot find at all.

## The fake client

`sigs.k8s.io/controller-runtime/pkg/client/fake` keeps objects in memory and implements the same `client.Client` interface as the real one. It is a different thing from client-go's fake clientset, and in v0.25.3 it does more: it returns `Conflict` for an old `resourceVersion`, it generates names, and it keeps an object with finalizers until they are gone.

### First problem: it does not compile

With `k8s.io/*` v0.38.0, the package does not build:

```text
# sigs.k8s.io/controller-runtime/pkg/client/fake
... cannot use multiTypeConverter{…} (value of struct type multiTypeConverter) as managedfields.TypeConverter value in argument to testing.NewFieldManagedObjectTracker ...
		have ObjectToTyped("k8s.io/apimachinery/pkg/runtime".Object, ..."sigs.k8s.io/structured-merge-diff/v6/typed".ValidationOptions) ...
		want ObjectToTyped("k8s.io/apimachinery/pkg/runtime".Object, ..."sigs.k8s.io/structured-merge-diff/v7/typed".ValidationOptions) ...
```

The library for server-side apply moved from major version 6 to 7 between the two releases. For Go, types from `v6` and `v7` are unrelated. The other packages of controller-runtime do not touch these types, so they compile.

You have two choices:

| Choice | When |
|---|---|
| Use the versions that controller-runtime names, everywhere | The normal case. There is then no problem, and nothing below is needed. A client built with v0.37 works against a 1.38 server, within the usual limits. |
| Keep the newer version for the controller, and put the tests with the fake client into **a module of their own** | You need something from v0.38 before controller-runtime has a release for it |

The second choice is used here. A `go.mod` in a subfolder makes this folder a separate module, which `go build ./...` in the parent skips. Writing the older versions under `require` is not enough. The parent module requires v0.38.0, and Go always takes the highest version that anybody asks for. Only `replace` lowers it:

```text
replace (
	example.com/preview => ../
	k8s.io/api => k8s.io/api v0.37.0
	k8s.io/apimachinery => k8s.io/apimachinery v0.37.0
	k8s.io/client-go => k8s.io/client-go v0.37.0
	k8s.io/kube-openapi => k8s.io/kube-openapi v0.0.0-20260721132016-d427ff9ee9ad
)
```

The last line is needed too, because `kube-openapi` also changed to the new major version. Take its value from the `go.mod` of client-go v0.37.0.

**The price:** these tests compile your controller against other libraries than the ones you ship. They test your logic, not your build. So the main module needs its own tests, here with envtest. And do not add a `go.work` file over both modules: a workspace selects one version for all its modules, so one of the two would be built with the wrong one.

To avoid writing every test twice, the behaviours live in a normal package that both modules import. A `World` holds a client, a namespace, a router in memory, a clock and an event recorder:

```go
// World is one reconciler with everything around it.
type World struct {
	T      *testing.T
	C      client.WithWatch // the plain client, for the test itself
	NS     string
	Router *router.Memory
	Clock  *clocktesting.FakePassiveClock
	Events *events.FakeRecorder
}

// Happy: create, reconcile once, let the Deployment become available, reconcile again.
func Happy(t *testing.T, w *World) {
	p, r := w.Create("happy"), w.Reconciler(w.C)
	if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
		t.Fatal(err)
	}
	MakeAvailable(t, w.C, client.ObjectKeyFromObject(p))
	if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
		t.Fatal(err)
	}
	w.Get(p, p.Name)
	if !meta.IsStatusConditionTrue(p.Status.Conditions, "Ready") {
		t.Errorf("not ready: %+v", p.Status.Conditions)
	}
	if n := len(w.jobs(p)); n != 1 {
		t.Errorf("%d seed jobs, want 1", n)
	}
	if n := len(w.Router.Routes()); n != 1 {
		t.Errorf("%d routes, want 1", n)
	}
}
```

The two callers differ only in the client:

```go
// TestSuite calls Reconcile by hand, with a client that reads from the API server.
func TestSuite(t *testing.T) {
	t.Parallel()
	suite.All(t, func(t *testing.T) *suite.World { return suite.NewWorld(t, direct, newNamespace(t)) })
}
```

### Second problem: it is not an API server

The same function put the same questions to both clients:

| Question | Fake client | API server v1.38.0 |
|---|---|---|
| `uid` set after create | **no** | yes |
| `creationTimestamp` set after create | **no** | yes |
| `generation` after create, then after a change of `spec` | **0, 0** | 1, 2 |
| Update without a change gives a new `resourceVersion` | **yes** | no |
| Update with an old `resourceVersion` | `Conflict` | `Conflict` |
| Image without a tag, against the pattern in the CRD | **accepted** | `Invalid` |
| Object name with an upper-case letter | **accepted** | `Invalid` |
| Owner reference without a `kind` | **accepted** | `Invalid` |
| Owner reference with a `uid` that does not exist | accepted | accepted |
| Deployment without `replicas` is stored with | **nil** | 1 |
| Change of a Deployment's immutable selector | **accepted** | `Invalid` |
| Status after a normal update that tried to change it | Unchanged | Unchanged |
| List by a field without an index | Error | `BadRequest` |

What this does to a test of our controller:

- **No `uid`.** The route ID is the UID. Without one, all Previews share the ID `""`.
- **No `creationTimestamp`.** The TTL counts from the creation. With the time zero, every Preview with a TTL has expired already, and the first reconcile deletes it.
- **`generation` stays 0.** A test for `observedGeneration` compares 0 with 0 and always passes.
- **A no-op update looks like a change.** Do not judge "did it write?" by the `resourceVersion` here. Count the calls.
- **Status is separate only for built-in types and for the types you name** with `WithStatusSubresource`. For your own types, forgetting this makes `Status().Update` fail with `NotFound`.

The first two can be repaired with an interceptor, a hook around the client that is explained in the next section:

```go
// newClient returns a fake client that at least fills uid and creationTimestamp.
func newClient(t testing.TB) client.WithWatch {
	scheme := runtime.NewScheme()
	for _, add := range []func(*runtime.Scheme) error{clientgoscheme.AddToScheme, civ1.AddToScheme} {
		if err := add(scheme); err != nil {
			t.Fatal(err)
		}
	}
	return fake.NewClientBuilder().
		WithScheme(scheme).
		WithStatusSubresource(&civ1.Preview{}, &appsv1.Deployment{}).
		WithInterceptorFuncs(interceptor.Funcs{
			Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				obj.SetUID(uuid.NewUUID())
				obj.SetCreationTimestamp(metav1.NewTime(time.Now().Truncate(time.Second)))
				return c.Create(ctx, obj, opts...)
			},
		}).
		Build()
}
```

> [!warning] An object read by hand has no `kind`
> A typed object from the fake client or from the API server has an empty `Kind` and `APIVersion`. An object from the *manager's cache* has both (`pkg/cache/internal/cache_reader.go`). Code that builds an owner reference from `p.Kind` therefore works in production and fails in a test that calls `Reconcile` by hand, or the other way round in a tool without a cache. Use `controllerutil.SetControllerReference`, which asks the scheme.

**Rule of thumb:** use the fake client for "what does my code do if X happens", because you can make X happen. Use the API server for "is what I send correct". To test whether a fake-client test is worth anything, run the same test on envtest once, as above.

## Hunting the bugs

### 1. The hot loop

The bug is one word in a message: *in* instead of *at*.

```diff
@@ -42,6 +42,6 @@
 		Message:            "No end date",
 	}
-	if left, ends := remaining(p, now); ends {
-		c.Message = fmt.Sprintf("Expires in %s", left)
+	if _, ends := remaining(p, now); ends {
+		c.Message = fmt.Sprintf("Expires at %s", expiryOf(p).UTC().Format(time.RFC3339))
 	}
 	if dep.Status.ObservedGeneration >= dep.Generation && dep.Status.AvailableReplicas > 0 {
```

"Expires in 59m59.9s" is different at each reconcile. A different status is a write, the write is an event, and the event is the next reconcile.

**The cheapest test** gives the function the same input at two times:

```go
func TestConditionIgnoresTheClock(t *testing.T) {
	early := readyCondition(preview(), &appsv1.Deployment{}, born)
	late := readyCondition(preview(), &appsv1.Deployment{}, born.Add(time.Minute))
	if early != late {
		t.Errorf("time alone changes the status:\n  %s\n  %s", early.Message, late.Message)
	}
}
```

```text
--- FAIL: TestConditionIgnoresTheClock (0.00s)
    state_test.go:50: time alone changes the status:
          Expires in 1h0m0s
          Expires in 59m0s
```

**The general test** does not know the reason. It says: a second pass with nothing to do must not write.

```go
// Quiet: with nothing to do, a later pass writes nothing.
func Quiet(t *testing.T, w *World) {
	f := &testkit.Faults{}
	p, r := w.Create("quiet"), w.Reconciler(f.Wrap(w.C))
	if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
		t.Fatal(err)
	}
	f.Steps = nil
	w.Clock.SetTime(w.Clock.Now().Add(time.Minute))
	if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
		t.Fatal(err)
	}
	if len(f.Steps) != 0 {
		t.Errorf("an idle pass wrote: %q", f.Steps)
	}
}
```

```text
    --- FAIL: TestSuite/Quiet (0.04s)
        suite.go:142: an idle pass wrote: ["update Preview/status"]
```

Notice the line that moves the clock by one minute. With a frozen clock, the message would be the same twice, and the test would pass. **A controlled clock hides bugs unless you move it.** The same goes for a real clock and `metav1.Time`, which has a resolution of one second.

`Quiet` is the most valuable single test in this file. It finds timestamps, unsorted lists, fields that fight with a default, and error texts with a request number. Write it first.

**The test in a running manager** is harder, because "no write" has to be proven against time. It is in the section on absence below. It failed as well: `resourceVersion 240, then 254`.

### 2. The missing `NotFound` case

```diff
@@ -61,5 +61,5 @@
 	p := &civ1.Preview{}
 	if err := r.Get(ctx, req.NamespacedName, p); err != nil {
-		return ctrl.Result{}, err
+		return ctrl.Result{}, client.IgnoreNotFound(err)
 	}
 	if !p.DeletionTimestamp.IsZero() {
```

```go
// Missing: the object is gone before its request is served.
func Missing(t *testing.T, w *World) {
	req := ctrl.Request{NamespacedName: client.ObjectKey{Namespace: w.NS, Name: "gone"}}
	if _, err := w.Reconciler(w.C).Reconcile(t.Context(), req); err != nil {
		t.Errorf("a deleted object is not an error, got: %v", err)
	}
}
```

```text
    --- FAIL: TestSuite/Missing (0.01s)
        suite.go:125: a deleted object is not an error, got: previews.ci.example.com "gone" not found
```

No manager test failed. In a running controller, *every* deletion runs into this case: the last write removes the finalizer, the object disappears, the delete event queues its name once more, and `Get` finds nothing. The controller returns an error, so the queue tries again, for ever, with a delay that grows to 1,000 s. The state of the cluster is right, and only the log and the error rate show it. A test that looks only at objects cannot see this.

### 3. The lost update

```diff
@@ -123,5 +123,5 @@
 		return nil
 	}
-	patch := client.MergeFrom(base)
+	patch := client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})
 	return r.Patch(ctx, p, patch)
 }
```

A JSON merge patch replaces a list as a whole. If another controller has added its finalizer since our read, our patch removes it ([[04 - Writing Controllers with controller-runtime]] shows the mechanism). With the optimistic lock, the patch carries the `resourceVersion`, and the server answers `Conflict`.

You cannot wait for this to happen by accident. The test *places* the other writer in the gap, with an **interceptor**: `interceptor.NewClient` wraps a client, and your function runs instead of a method and decides whether to call the original.

```go
// OtherWriter: another controller adds its finalizer between our read and our write.
func OtherWriter(t *testing.T, w *World) {
	const other = "backup.example.com/snapshot"
	p := w.Create("shared")
	var once sync.Once
	c := interceptor.NewClient(w.C, interceptor.Funcs{
		Patch: func(ctx context.Context, c client.WithWatch, obj client.Object, patch client.Patch, opts ...client.PatchOption) error {
			once.Do(func() {
				live := &civ1.Preview{}
				w.Get(live, p.Name)
				live.Finalizers = append(live.Finalizers, other)
				if err := c.Update(ctx, live); err != nil {
					t.Fatal(err)
				}
			})
			return c.Patch(ctx, obj, patch, opts...)
		},
	})
	r := w.Reconciler(c)
	if _, err := r.Reconcile(t.Context(), request(p)); err != nil && !apierrors.IsConflict(err) {
		t.Fatal(err)
	}
	if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
		t.Fatal(err)
	}
	w.Get(p, p.Name)
	for _, want := range []string{other, controller.Finalizer} {
		if !slices.Contains(p.Finalizers, want) {
			t.Errorf("finalizer %s is lost, left: %q", want, p.Finalizers)
		}
	}
}
```

```text
    --- FAIL: TestSuite/OtherWriter (0.06s)
        suite.go:174: finalizer backup.example.com/snapshot is lost, left: ["ci.example.com/route"]
```

A conflict on the first pass is allowed: it is the correct answer. Only the end result counts. A test that demands "no error" here would forbid the right behaviour.

### 4. The finalizer that never ends

```diff
@@ -108,5 +109,5 @@
 	}
 	err := r.Router.Unregister(ctx, routeID(p))
-	if err != nil {
+	if err != nil && !errors.Is(err, router.ErrNoRoute) {
 		r.Recorder.Eventf(p, nil, corev1.EventTypeWarning, "RouteFailed", "Unregister", "Router: %v", err)
 		return fmt.Errorf("removing route: %w", err)
```

Deletion works in every normal test. It fails if the route is gone but the finalizer is still there. That happens if the process stops between the two steps, if the write of the finalizer is refused, or if somebody removes the route by hand. Then `Unregister` says "no such route", and the object stays in `Terminating` until a person removes the finalizer.

This is a bug between two steps. There is no need to guess between which two: try all of them.

#### The sweep

A reconcile changes the world in steps: five to create a Preview, two to delete it. The helper `Faults` counts them and breaks the one with the number `At`. There are three ways to break a step, and they find different bugs:

| Mode | The step | The process | In real life |
|---|---|---|---|
| `refuse` | Does not happen | Lives on, keeps its memory | Conflict, quota, webhook, refused connection |
| `lose-answer` | **Happens**, but the caller gets an error | Lives on | A timeout, a connection cut after the request was sent |
| `crash` | Happens | Dies, its memory is lost | Kill, node failure, a lost Lease |

"Crash *before* step n" is the same as "crash after step n-1", so it needs no mode of its own.

```go
// Faults counts the steps that change the world, and breaks step number At.
type Faults struct {
	Mode Mode
	At   int

	Steps []string
	Dead  bool
}

func (f *Faults) Step(name string, op func() error) error {
	if f.Dead {
		return ErrInjected
	}
	f.Steps = append(f.Steps, name)
	if len(f.Steps) != f.At {
		return op()
	}
	if f.Mode == Refuse {
		return ErrInjected
	}
	f.Dead = f.Mode == Crash
	if err := op(); err != nil {
		return err
	}
	return ErrInjected
}
```

`Wrap` puts the steps around the client's write methods, again with an interceptor. After a crash, `Get` fails too, since a dead process reads nothing. `List` is not wrapped, because the fixed controller does not use it. If yours does, add it:

```go
// Wrap returns a client whose writes are steps.
func (f *Faults) Wrap(c client.WithWatch) client.WithWatch {
	return interceptor.NewClient(c, interceptor.Funcs{
		Get: func(ctx context.Context, c client.WithWatch, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
			if f.Dead {
				return ErrInjected
			}
			return c.Get(ctx, key, obj, opts...)
		},
		Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
			return f.Step("create "+kind(c, obj), func() error { return c.Create(ctx, obj, opts...) })
		},
		Update: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.UpdateOption) error {
			return f.Step("update "+kind(c, obj), func() error { return c.Update(ctx, obj, opts...) })
		},
		Patch: func(ctx context.Context, c client.WithWatch, obj client.Object, patch client.Patch, opts ...client.PatchOption) error {
			return f.Step("patch "+kind(c, obj), func() error { return c.Patch(ctx, obj, patch, opts...) })
		},
		Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
			return f.Step("delete "+kind(c, obj), func() error { return c.Delete(ctx, obj, opts...) })
		},
		SubResourceUpdate: func(ctx context.Context, c client.Client, sub string, obj client.Object, opts ...client.SubResourceUpdateOption) error {
			return f.Step("update "+kind(c, obj)+"/"+sub, func() error { return c.SubResource(sub).Update(ctx, obj, opts...) })
		},
	})
}
```

The test then lives a whole life again and again. In life number n, step n breaks. It ends when a life has fewer than n steps, so new steps in the controller are covered without a change to the test:

```go
// Sweep lives the whole life of a Preview again and again, and breaks another step each time.
func Sweep(t *testing.T, newWorld func(t *testing.T) *World) {
	for _, mode := range []testkit.Mode{testkit.Refuse, testkit.LoseAnswer, testkit.Crash} {
		for at := 1; ; at++ {
			f := &testkit.Faults{Mode: mode, At: at}
			err := life(newWorld(t), fmt.Sprintf("%s-%d", mode, at), f)
			if len(f.Steps) < at {
				t.Logf("%s: broke each of %d steps: %q", mode, len(f.Steps), f.Steps)
				break
			}
			if err != nil {
				t.Errorf("%s at step %d (%s): %v", mode, at, f.Steps[at-1], err)
			}
		}
	}
}

func life(w *World, name string, f *testkit.Faults) error {
	p := w.Create(name)
	outside := &faultyRouter{w.Router, f}
	start := func() *controller.Reconciler {
		r := w.Reconciler(f.Wrap(w.C))
		r.Router = outside
		return r
	}
	r := start()
	settle := func() error {
		var err error
		for range 10 {
			steps := len(f.Steps)
			_, err = r.Reconcile(w.T.Context(), request(p))
			if f.Dead { // a new process: same world, empty memory
				f.Dead = false
				r = start()
				continue
			}
			if err == nil && len(f.Steps) == steps {
				return nil
			}
		}
		return fmt.Errorf("no rest after 10 passes, last error: %w", err)
	}

	if err := settle(); err != nil {
		return fmt.Errorf("creating: %w", err)
	}
	w.Get(p, name)
	routes := w.Router.Routes()
	if len(routes) != 1 {
		return fmt.Errorf("%d routes, want 1", len(routes))
	}
	if _, ok := routes[p.Status.RouteID]; !ok {
		return fmt.Errorf("status.routeID is %q, which is no route", p.Status.RouteID)
	}
	if n := len(w.jobs(p)); n != 1 {
		return fmt.Errorf("%d seed jobs, want 1", n)
	}

	if err := w.C.Delete(w.T.Context(), p); err != nil {
		return err
	}
	if err := settle(); err != nil {
		return fmt.Errorf("deleting: %w", err)
	}
	if err := w.C.Get(w.T.Context(), client.ObjectKeyFromObject(p), p); !apierrors.IsNotFound(err) {
		return errors.New("the preview is still there")
	}
	if n := len(w.Router.Routes()); n != 0 {
		return fmt.Errorf("%d routes left behind", n)
	}
	return nil
}
```

`settle` calls `Reconcile` until a pass has no error and writes nothing. After ten passes it gives up. After a crash it makes a new reconciler on the same world. The checks are the invariants, and nothing else.

```text
    --- FAIL: TestSuite/Sweep (1.09s)
        suite.go:291: refuse at step 7 (patch Preview): deleting: no rest after 10 passes, last error: removing route: no such route
        suite.go:291: lose-answer at step 6 (unregister route): deleting: no rest after 10 passes, last error: removing route: no such route
        suite.go:291: crash at step 6 (unregister route): deleting: no rest after 10 passes, last error: removing route: no such route
```

The message names the step, the way it broke and the consequence. After the fix:

```text
        suite.go:287: crash: broke each of 7 steps: ["patch Preview" "register route" "create Job" "create Deployment" "update Preview/status" "unregister route" "patch Preview"]
```

That is 21 broken lives, in about a quarter of a second on the fake client and five seconds on envtest.

#### The bug that nobody planted

The first run of the sweep against the version that was *meant to be correct* failed:

```text
        suite.go:291: refuse at step 3 (create Job): status.routeID is "", which is no route
        suite.go:291: refuse at step 4 (create Deployment): status.routeID is "", which is no route
        suite.go:291: refuse at step 5 (update Preview/status): status.routeID is "", which is no route
```

The reconciler remembers in a map which hosts it has registered, to save calls. The second pass, after a failure, found the entry and returned early, *before* it set the route ID in the status. Nothing fails, and the field stays empty until the process restarts. That is why the mode `crash` did not find it, and the two modes in which the memory survives did.

```diff
@@ -129,4 +129,5 @@
 func (r *Reconciler) ensureRoute(ctx context.Context, p *civ1.Preview) error {
 	id := routeID(p)
+	p.Status.RouteID = id
 	if r.known(p.UID) == hostFor(p) {
 		return nil
@@ -135,5 +136,4 @@
 		return err
 	}
-	p.Status.RouteID = id
 	r.remember(p.UID, hostFor(p))
 	return nil
```

This is the usual shape of real controller bugs: a shortcut, and a failure in an unrelated step after it.

### 5. The duplicate from a stale cache

The buggy version lists Jobs with a label, and creates one with a random name if there is none. The cache may not yet show the Job that the last pass created.

```diff
@@ -140,17 +141,16 @@
 
 func (r *Reconciler) ensureSeedJob(ctx context.Context, p *civ1.Preview) error {
-	labels := map[string]string{previewOf: p.Name}
-	var jobs batchv1.JobList
-	if err := r.List(ctx, &jobs, client.InNamespace(p.Namespace), client.MatchingLabels(labels)); err != nil {
-		return err
-	}
-	if len(jobs.Items) > 0 {
-		return nil
-	}
 	job := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{
-		Namespace:    p.Namespace,
-		GenerateName: p.Name + "-seed-",
-		Labels:       labels,
+		Namespace: p.Namespace,
+		Name:      p.Name + "-seed",
+		Labels:    map[string]string{previewOf: p.Name},
 	}}
+	err := r.Get(ctx, client.ObjectKeyFromObject(job), job)
+	if err == nil && !metav1.IsControlledBy(job, p) {
+		return fmt.Errorf("job %s belongs to another object", job.Name)
+	}
+	if !apierrors.IsNotFound(err) {
+		return err
+	}
 	job.Spec.Template.Spec = corev1.PodSpec{
 		RestartPolicy: corev1.RestartPolicyNever,
@@ -160,5 +160,5 @@
 		return err
 	}
-	return r.Create(ctx, job)
+	return client.IgnoreAlreadyExists(r.Create(ctx, job))
 }
 
```

With a fixed name, the API server is the judge: a second create gives `AlreadyExists`. The check of the owner matters if a Preview is deleted and created again with the same name while the old Job still exists.

On the fake client, reads are never stale, so the test has to *play* the lag:

```go
// StaleJobs: the second pass runs before the cache has seen the Job of the first.
func StaleJobs(t *testing.T, w *World) {
	jobs := schema.GroupResource{Group: "batch", Resource: "jobs"}
	behind := interceptor.NewClient(w.C, interceptor.Funcs{
		Get: func(ctx context.Context, c client.WithWatch, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
			if _, ok := obj.(*batchv1.Job); ok {
				return apierrors.NewNotFound(jobs, key.Name)
			}
			return c.Get(ctx, key, obj, opts...)
		},
		List: func(ctx context.Context, c client.WithWatch, list client.ObjectList, opts ...client.ListOption) error {
			if _, ok := list.(*batchv1.JobList); ok {
				return nil
			}
			return c.List(ctx, list, opts...)
		},
	})
	p, r := w.Create("stale"), w.Reconciler(behind)
	for range 2 {
		if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(w.jobs(p)); n != 1 {
		t.Errorf("%d seed jobs, want 1", n)
	}
}
```

```text
    --- FAIL: TestSuite/StaleJobs (0.04s)
        suite.go:203: 2 seed jobs, want 1
```

**In a running manager** the lag is real, but it is short. A test with 21 objects and 8 workers did not hit it in 20 runs. A watch can be slowed down without touching the controller: the cache calls a **transform function** for each object before it stores it. If this function sleeps, the informer of this one type falls behind.

```go
func TestBurst(t *testing.T) {
	slowJobs := func(o *cache.Options) {
		o.ByObject = map[client.Object]cache.ByObject{&batchv1.Job{}: {
			Transform: func(obj any) (any, error) { time.Sleep(50 * time.Millisecond); return obj, nil },
		}}
	}
	for name, change := range map[string]func(*cache.Options){"NaturalLag": nil, "SlowJobWatch": slowJobs} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			ns := newNamespace(t)
			startManager(t, ns, options{router: &router.Memory{}, workers: 8, cache: change})
			const n = 20
			for i := range n {
				createPreview(t, ns, fmt.Sprintf("web-%d", i))
			}
			for i := range n {
				waitForStatus(t, &civ1.Preview{ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: fmt.Sprintf("web-%d", i)}})
			}
			fence(t, ns)
			var jobs batchv1.JobList
			if err := direct.List(t.Context(), &jobs, client.InNamespace(ns)); err != nil {
				t.Fatal(err)
			}
			if got := len(jobs.Items); got != n+1 { // one for the fence
				t.Errorf("%d seed jobs for %d previews", got, n+1)
			}
		})
	}
}
```

```text
    --- FAIL: TestBurst/SlowJobWatch (2.32s)
        manager_test.go:79: 57 seed jobs for 21 previews
```

50 ms per Job is no exotic value. A busy API server or a large object gives the same.

### 6. The wrong owner reference

```diff
@@ -173,5 +173,5 @@
 		}
 		dep.Spec.Template.Spec.Containers[0].Image = p.Spec.Image
-		return controllerutil.SetOwnerReference(p, dep, r.Scheme())
+		return controllerutil.SetControllerReference(p, dep, r.Scheme())
 	})
 	return dep, err
```

Both functions write an owner reference, and garbage collection works with both. But `Owns` follows only the reference with `controller: true`. So the controller never hears from its Deployment.

On the fake client the test can only compare fields (`metav1.IsControlledBy`). It has to know what it is looking for. In a running manager the test asks for the *effect*:

```go
func TestReady(t *testing.T) {
	t.Parallel()
	ns := newNamespace(t)
	startManager(t, ns, options{router: &router.Memory{}})
	p := createPreview(t, ns, "web")
	waitForStatus(t, p)
	fence(t, ns) // no reconcile of our own is left that could notice the change by luck

	suite.MakeAvailable(t, direct, client.ObjectKeyFromObject(p))
	testkit.Eventually(t, "preview is ready", func() (bool, string) {
		reload(t, p)
		return meta.IsStatusConditionTrue(p.Status.Conditions, "Ready"), fmt.Sprintf("%+v", p.Status.Conditions)
	})
}
```

```text
--- FAIL: TestReady (12.07s)
    manager_test.go:32: preview is ready: not after 10s, last state: [{Type:Ready Status:False ObservedGeneration:1 LastTransitionTime:2026-12-29 21:45:36 +0530 IST Reason:Progressing Message:Expires at 2026-12-29T17:15:36Z}]
```

`MakeAvailable` plays the Deployment controller and writes the Deployment's status, because nobody else does. The last state in the message says at once that the reconcile ran, but not after the change.

**The garbage collector is missing too**, and the API server accepts any owner:

```text
after 3s: the ConfigMap is still there, namespace Terminating, finalizers ["kubernetes"]
oracle: the garbage collector would delete it: no Preview web with uid df0b8fa3-d662-45a7-a4a1-6572dd285c20 here
```

In a cluster, this ConfigMap with a wrong `uid` would be deleted soon after its creation ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]). In envtest it stays. So the tests carry a small **oracle**: a function that checks what the missing component would check. Call it for each kind of child:

```go
// Collectable checks what the garbage collector would check: that the controller
// of child exists in the same namespace, with the same kind, name and uid.
func Collectable(ctx context.Context, c client.Reader, child client.Object) error {
	ref := metav1.GetControllerOf(child)
	if ref == nil {
		return errors.New("no controller: the child would outlive its owner's work")
	}
	owner := &metav1.PartialObjectMetadata{TypeMeta: metav1.TypeMeta{APIVersion: ref.APIVersion, Kind: ref.Kind}}
	err := c.Get(ctx, client.ObjectKey{Namespace: child.GetNamespace(), Name: ref.Name}, owner)
	if apierrors.IsNotFound(err) || err == nil && owner.UID != ref.UID {
		return fmt.Errorf("the garbage collector would delete it: no %s %s with uid %s here", ref.Kind, ref.Name, ref.UID)
	}
	return err
}
```

### 7. The data race

```diff
@@ -177,8 +179,12 @@
 
 func (r *Reconciler) known(uid types.UID) string {
+	r.mu.Lock()
+	defer r.mu.Unlock()
 	return r.registered[uid]
 }
 
 func (r *Reconciler) remember(uid types.UID, host string) {
+	r.mu.Lock()
+	defer r.mu.Unlock()
 	if r.registered == nil {
 		r.registered = map[types.UID]string{}
@@ -188,4 +194,6 @@
 
 func (r *Reconciler) forget(uid types.UID) {
+	r.mu.Lock()
+	defer r.mu.Unlock()
 	delete(r.registered, uid)
 }
```

Two workers use a Go map at the same time. The reconcile of *one* object is never parallel, but the reconciler struct is shared by all of them.

```go
// Parallel: several workers share one reconciler. Useful only with -race.
func Parallel(t *testing.T, w *World) {
	r := w.Reconciler(w.C)
	var wg sync.WaitGroup
	for i := range 8 {
		p := w.Create(fmt.Sprintf("parallel-%d", i))
		wg.Go(func() {
			if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
}
```

Without `-race` this test passed at every level. On the fake client, with it:

```text
WARNING: DATA RACE
Read at 0x00c000220840 by goroutine 61:
  ...
  example.com/preview/controller.(*Reconciler).known()
      controller/reconciler.go:179
  example.com/preview/controller.(*Reconciler).ensureRoute()
      controller/reconciler.go:130
...
Previous write at 0x00c000220840 by goroutine 60:
  ...
  example.com/preview/controller.(*Reconciler).remember()
      controller/reconciler.go:184
```

Read it from the middle: two stacks, one address. The first frame of *your* code in each stack names the two lines that need the same lock.

The **race detector** reports two accesses that really happened during the run and had no order between them. So it needs a test in which two reconciles overlap, and `MaxConcurrentReconciles` above 1 in at least one manager test. How reliable is it? Each test ran in new processes, with the bug and `-race`:

| Test | Race found |
|---|---|
| `Parallel` with the fake client | 20 of 20 |
| `TestBurst`: manager with 8 workers on envtest | 10 of 10 |
| `Parallel` on envtest, `Reconcile` called by hand | **0 of 10** |

The last row is the same test as the first, only with a real API server. The probable reason (not proven here) is that all goroutines share one HTTP connection. Its internal locks put their steps in an order, and what is ordered is no race for the detector. So "no race reported" is weak evidence: run the detector at every level. And do not judge by `-count=20`. The detector reports the same pair of stacks only once per process, so after the first failure the other 19 runs of the fake-client test passed.

The race is just as real in production. There, Go may also stop the whole process with `fatal error: concurrent map writes`, which cannot be recovered.

Its cost was small here: 2.6 s instead of 0.6 s for the fake suite, and no visible difference for envtest, where most time is spent waiting. The Makefile that kubebuilder v4.16.0 generates runs `go test` *without* `-race`. Add it.

### 8. The restart in the middle

```diff
@@ -17,10 +16,10 @@
 }
 
-// routeID names the route of a Preview.
+// routeID is the same in every process. Release 1.0 drew random ids and kept them in the status.
 func routeID(p *civ1.Preview) string {
 	if p.Status.RouteID != "" {
 		return p.Status.RouteID
 	}
-	return string(uuid.NewUUID())
+	return string(p.UID)
 }
 
```

The buggy version draws a random ID, registers the route and stores the ID in the status some steps later. If the process stops in between, the ID is lost. The next process draws another one, and the first route stays for ever.

```text
        suite.go:291: lose-answer at step 2 (register route): 2 routes, want 1
        suite.go:291: crash at step 2 (register route): 2 routes, want 1
        suite.go:291: crash at step 3 (create Job): 2 routes, want 1
        suite.go:291: crash at step 4 (create Deployment): 2 routes, want 1
```

The fix is an ID that every process computes in the same way. `Register` with the same ID is then harmless.

The same bug in a running manager needs a manager that dies at the right moment. The outside system is the best place to pull the trigger. Here the router ends the manager's context as soon as the route exists:

```go
// killer stops the controller right after the route exists.
type killer struct {
	*router.Memory
	kill func()
}

func TestRestart(t *testing.T) {
	t.Parallel()
	ns, routes := newNamespace(t), &router.Memory{}
	ctx, kill := context.WithCancel(t.Context())
	first := startManager(t, ns, options{context: ctx, router: &killer{routes, kill}})
	p := createPreview(t, ns, "web")
	<-ctx.Done()
	first.Stop()
	if reload(t, p); p.Status.RouteID != "" {
		t.Fatal("the first process got too far, this is not the case to test")
	}

	startManager(t, ns, options{router: routes})
	waitForStatus(t, p)
	if n := len(routes.Routes()); n != 1 {
		t.Errorf("%d routes after a restart, want 1", n)
	}
}
```

Two details make this test honest. It waits for the first manager to stop, since two active ones would be another test. And it checks that the first process did not get too far. Without this check, a faster machine could quietly turn the test into one that proves nothing.

`TestDeletedWhileDown` is its sister: stop the manager, delete the object, start a new manager, and expect the clean-up. The new process has no delete event to react to. It finds the object in its first list.

## The bugs in the upgrade

The random route IDs are fixed now, all tests pass, and the release is ready. It has two more bugs. No test above can find them, because every test starts with an empty cluster. Users do not.

**An upgrade test** needs things from the past, kept as files:

- the CRD of the old release,
- objects as the old controller left them, *with status and finalizers*,
- the matching outside state.

```yaml
apiVersion: ci.example.com/v1
kind: Preview
metadata:
  name: plain
  namespace: default
  finalizers: [ci.example.com/route]
spec:
  image: registry.example.com/web:1.3.0
status:
  host: plain.default.preview.example.com
  routeID: 6f1f0c1e-2f0a-4c43-9a55-6f0a3a1f7c11
```

The order is the order of a real upgrade. Install the old CRD, create the old objects, install the new CRD, then run the new controller:

```go
func TestObjectsOfRelease10(t *testing.T) {
	log.SetLogger(logr.Discard())
	scheme := runtime.NewScheme()
	for _, add := range []func(*runtime.Scheme) error{clientgoscheme.AddToScheme, civ1.AddToScheme} {
		if err := add(scheme); err != nil {
			t.Fatal(err)
		}
	}
	env := &envtest.Environment{UseExistingCluster: ptr.To(false)}
	cfg, err := env.Start()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = env.Stop() })
	c, err := client.New(cfg, client.Options{Scheme: scheme})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// 1. The old release: its CRD, and objects as its controller left them.
	install(t, env, "testdata/crd-1.0.yaml")
	routes := &router.Memory{}
	names := []string{}
	files, _ := filepath.Glob("testdata/objects-1.0/*.yaml")
	for _, f := range files {
		names = append(names, loadOld(t, c, f, routes))
	}
	if len(names) == 0 {
		t.Fatal("no fixtures")
	}

	// 2. The new CRD, then the new controller, two days later.
	install(t, env, cmp.Or(os.Getenv("NEW_CRD"), "../config/crd/ci.example.com_previews.yaml"))
	testkit.Eventually(t, "the new schema is in use", func() (bool, string) {
		empty := &civ1.Preview{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "schema-probe"}}
		err := c.Create(ctx, empty, client.DryRunAll) // refused by the new rule for spec.image
		return apierrors.IsInvalid(err), fmt.Sprint(err)
	})
	r := &controller.Reconciler{
		Client: c, Router: routes, Recorder: events.NewFakeRecorder(100),
		Clock: clocktesting.NewFakePassiveClock(time.Now().Add(48 * time.Hour)),
	}
	reconcile := func(name string) error {
		req := ctrl.Request{NamespacedName: client.ObjectKey{Namespace: "default", Name: name}}
		_, err := r.Reconcile(ctx, req)
		return err
	}
	for _, name := range names {
		t.Run(name, func(t *testing.T) {
			if err := reconcile(name); err != nil {
				t.Fatalf("first pass of the new release: %v", err)
			}
			p := &civ1.Preview{}
			if err := c.Get(ctx, client.ObjectKey{Namespace: "default", Name: name}, p); err != nil {
				t.Fatal(err)
			}
			if !p.DeletionTimestamp.IsZero() {
				t.Errorf("the upgrade deleted a preview nobody asked to delete (ttl is now %s)", p.Spec.TTL.Duration)
			}
			if err := client.IgnoreNotFound(c.Delete(ctx, p)); err != nil {
				t.Fatal(err)
			}
			if err := reconcile(name); err != nil {
				t.Fatalf("deleting: %v", err)
			}
			if err := c.Get(ctx, client.ObjectKeyFromObject(p), p); !apierrors.IsNotFound(err) {
				t.Errorf("still there, finalizers %q", p.Finalizers)
			}
		})
	}
	if left := routes.Routes(); len(left) != 0 {
		t.Errorf("routes left behind: %v", left)
	}
}
```

Three details:

- **The old objects are loaded as `unstructured`.** The Go type of the new release would drop or add fields.
- **Status is written separately**, as the API server ignores it on create.
- **After a change of a CRD, the new schema is not in use at once.** `envtest.InstallCRDs` waits until the type is served, and it was served before. The test therefore sends a dry-run request that only the new schema refuses, and waits for the refusal. Without this step it could test the old schema by accident.

### 9. The fix that forgets old data

The simplest fix for the restart bug is `return string(p.UID)`. It passes all other tests. But objects of release 1.0 have a random ID in their status, and the new release looks for the route under the UID:

```text
--- FAIL: TestObjectsOfRelease10 (3.60s)
    upgrade_test.go:106: routes left behind: map[6f1f0c1e-2f0a-4c43-9a55-6f0a3a1f7c11:plain.default.preview.example.com 7a2b9d3c-2f0a-4c43-9a55-6f0a3a1f7c11:no-tag.default.preview.example.com]
```

```diff
@@ -18,4 +18,7 @@
 // routeID is the same in every process. Release 1.0 drew random ids and kept them in the status.
 func routeID(p *civ1.Preview) string {
+	if p.Status.RouteID != "" {
+		return p.Status.RouteID
+	}
 	return string(p.UID)
 }
```

**Rule of thumb:** a change to how a name or an ID is computed is a change of stored data. Search for every place where the old value was written.

### 10. The default that deletes

Release 1.0 had no `ttl`. The obvious marker for the new field is a default of `24h`. Defaults are also filled in when an old object is *read* from etcd ([[01 - Custom Resources and CRDs]]). So every Preview of the old release suddenly has a TTL of one day, counted from its creation, months ago:

```text
    --- FAIL: TestObjectsOfRelease10/plain (0.01s)
        upgrade_test.go:92: the upgrade deleted a preview nobody asked to delete (ttl is now 24h0m0s)
```

The controlled clock makes this visible: the test sets it two days ahead, since the objects themselves are only seconds old.

The fix is to have no default in the CRD, and to give "absent" the old meaning, which is "no end". If new objects should get a default, a mutating admission policy or webhook that acts only on `CREATE` can set it.

> [!warning] A new default is a change to every existing object
> The schema cannot tell an object that was written before the field existed from one whose author left the field out. Before you add a default to an existing type, ask what the controller will do to the oldest object in the largest cluster.

**What passed:** the object `no-tag` has an image that the new pattern forbids. The controller could still write its status and remove its finalizer, because the API server tolerates invalid values that a request does not change (ratcheting, [[01 - Custom Resources and CRDs]]). It is worth a test, because an object that cannot be written cannot be deleted either.

Add one fixture for each release that you still support. Never edit an old one.

## A round trip under fuzzing

If a type has two versions, converting there and back must lose nothing. The old version of Preview counts in minutes:

```go
type PreviewSpec struct {
	Image      string `json:"image"`
	TTLMinutes int32  `json:"ttlMinutes,omitempty"`
}
```

A test with chosen values checks the cases you thought of. **Fuzzing** lets the machine choose. Go's fuzz engine varies bytes and watches which code they reach, and `randfill` from the Kubernetes project turns the bytes into a value for *every field* of a struct:

```go
// The fuzz engine chooses bytes, randfill turns them into a value for every field of
// the spec. A field added to v1 and forgotten in the conversion fails this test.
func FuzzRoundTrip(f *testing.F) {
	f.Add([]byte("seed"))
	f.Fuzz(func(t *testing.T, data []byte) {
		in := &civ1.Preview{}
		randfill.NewFromGoFuzz(data).Fill(&in.Spec)
		if out := FromV1(in).ToV1(); !equality.Semantic.DeepEqual(in, out) {
			t.Errorf("lost on the way:\n in  %+v\n out %+v", in.Spec, out.Spec)
		}
	})
}
```

```text
--- FAIL: FuzzRoundTrip (0.00s)
    --- FAIL: FuzzRoundTrip/seed#0 (0.00s)
        convert_test.go:20: lost on the way:
             in  {Image:晝ɴ2Ā湠Ķɷ絍pÝ友9堈Ř棉\恵ɀ TTL:{Duration:-597534h26m53.668433319s}}
             out {Image:晝ɴ2Ā湠Ķɷ絍pÝ友9堈Ř棉\恵ɀ TTL:{Duration:-597534h26m0s}}
```

The seconds are gone. An annotation carries what the old version cannot hold:

```diff
@@ -30,4 +30,7 @@
 	out.Spec.Image = in.Spec.Image
 	out.Spec.TTLMinutes = minutes(in.Spec.TTL.Duration)
+	if time.Duration(out.Spec.TTLMinutes)*time.Minute != in.Spec.TTL.Duration {
+		metav1.SetMetaDataAnnotation(&out.ObjectMeta, exactTTL, in.Spec.TTL.Duration.String())
+	}
 	return out
 }
```

On the way back, the annotation counts only if it still matches `ttlMinutes`. Otherwise an old client that changes the minutes would be ignored.

```text
fuzz: elapsed: 20s, execs: 395996 (30353/sec), new interesting: 6 (total: 35)
PASS
```

- **The real gain is in the future.** Somebody adds a field to `v1` and forgets the conversion. This test then fails without being touched.
- `go test` without `-fuzz` runs only the seeds and the files in `testdata/fuzz/`. That took milliseconds and was enough here. `-fuzz FuzzRoundTrip -fuzztime 20s` searches. Without `-fuzztime` it ends only when it finds a failure, so set the time.
- When the engine finds a failing input, it stores it under `testdata/fuzz/`. Commit this file: it is a regression test from then on.
- Fuzz the other direction too, from the old version to the new and back.

The conversion itself is the subject of [[03 - Conversion Webhooks and Moving a Type Through Versions]].

## Techniques

### Injecting errors

There are four places to put a failure, from the inside to the outside:

| Place | Tool | Good for |
|---|---|---|
| The outside system | A fake behind your own interface, with a hook | Outages, slow answers, wrong answers |
| The client | `interceptor.NewClient` | Conflicts, lost answers, stale reads, another writer |
| The cache | A `Transform` that sleeps | A slow watch |
| The connection | `rest.Config.Wrap` with an `http.RoundTripper` | Status codes, counting or recording requests |

`interceptor.NewClient` needs a `client.WithWatch`, which `client.NewWithWatch` and the fake client return. To give a *manager* such a client, set `ctrl.Options.NewClient`.

An error test should check more than "an error came back":

```go
// RouterDown: an outside failure is reported, stays out of the status, and heals.
func RouterDown(t *testing.T, w *World) {
	n := 0
	w.Router.Before = func(context.Context, string, string) error {
		if n++; n <= 3 {
			return fmt.Errorf("connection refused (request %d)", n)
		}
		return nil
	}
	f := &testkit.Faults{}
	p, r := w.Create("down"), w.Reconciler(f.Wrap(w.C))
	for i := range 3 {
		if _, err := r.Reconcile(t.Context(), request(p)); err == nil {
			t.Fatalf("pass %d: the failure was swallowed", i+1)
		}
	}
	if want := []string{"patch Preview"}; !slices.Equal(f.Steps, want) {
		t.Errorf("writes during the outage: %q, want %q", f.Steps, want)
	}
	if e := <-w.Events.Events; e != "Warning RouteFailed Router: connection refused (request 1)" {
		t.Errorf("unexpected event %q", e)
	}
	if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
		t.Errorf("after the outage: %v", err)
	}
}
```

It checks that the error reaches the queue, that people can see it as an event, that no status is written for each attempt (the error text contains a changing number on purpose), and that the controller recovers without help.

### Controlling time

There are two clocks, and you need both under control.

**Your own clock** is a `clock.PassiveClock` from `k8s.io/utils/clock`. Tests use `clocktesting.NewFakePassiveClock`:

```go
// Expiry: the controlled clock replaces an hour of waiting.
func Expiry(t *testing.T, w *World) {
	p, r := w.Create("expiry"), w.Reconciler(w.C)
	w.Clock.SetTime(p.CreationTimestamp.Add(time.Hour - time.Second))
	res, err := r.Reconcile(t.Context(), request(p))
	if err != nil || res.RequeueAfter != time.Second {
		t.Fatalf("one second before the end: got %v, %v", res, err)
	}
	w.Clock.SetTime(p.CreationTimestamp.Add(time.Hour))
	if _, err := r.Reconcile(t.Context(), request(p)); err != nil {
		t.Fatal(err)
	}
	w.Get(p, p.Name)
	if p.DeletionTimestamp.IsZero() {
		t.Error("the preview has expired and is not deleted")
	}
}
```

This covers the decision. It does not cover that anybody *calls* the reconciler after 24 hours. `RequeueAfter` could be missing.

**The library's timers** can be controlled with `testing/synctest` from Go's standard library. Inside `synctest.Test`, the goroutines of the test form a *bubble* with its own time. The clock jumps forward as soon as all of them are blocked. So the real queue and the real worker run a day in under a second:

```go
// run starts the real queue and worker around r, with one request and no other event.
func run(t *testing.T, ctx context.Context, r reconcile.Reconciler, req reconcile.Request) {
	c, err := controller.NewUnmanaged("preview", controller.Options{Reconciler: r, SkipNameValidation: new(true)})
	if err != nil {
		t.Fatal(err)
	}
	err = c.Watch(source.Func(func(_ context.Context, q workqueue.TypedRateLimitingInterface[reconcile.Request]) error {
		q.Add(req)
		return nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = c.Start(ctx) }()
}

func TestExpiresByItself(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		c := newClient(t)
		p := &civ1.Preview{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop"},
			Spec:       civ1.PreviewSpec{Image: "web:1", TTL: metav1.Duration{Duration: 24 * time.Hour}},
		}
		if err := c.Create(ctx, p); err != nil {
			t.Fatal(err)
		}
		key := client.ObjectKeyFromObject(p)
		r := &preview.Reconciler{Client: c, Router: &router.Memory{}, Clock: clock.RealClock{}, Recorder: events.NewFakeRecorder(10)}
		run(t, ctx, r, reconcile.Request{NamespacedName: key})

		time.Sleep(24*time.Hour - time.Second)
		synctest.Wait()
		if err := c.Get(ctx, key, p); err != nil || !p.DeletionTimestamp.IsZero() {
			t.Fatalf("one second before the end: %v, deletion %v", err, p.DeletionTimestamp)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if err := c.Get(ctx, key, p); err == nil && p.DeletionTimestamp.IsZero() || err != nil && !apierrors.IsNotFound(err) {
			t.Fatalf("after the end: %v, deletion %v", err, p.DeletionTimestamp)
		}
	})
}
```

`controller.NewUnmanaged` builds a controller without a manager. The only event is the first one, so the second reconcile can only come from `RequeueAfter`. The test took 0.8 s with the race detector.

The same method shows the backoff of the queue without waiting:

```text
    time_test.go:82: 21 attempts in an hour, at [0s 5ms 15ms 35ms 75ms 155ms 315ms 635ms 1.275s 2.555s 5.115s 10.235s 20.475s 40.955s 1m21.915s 2m43.835s 5m27.675s 10m55.355s 21m50.715s 38m30.715s 55m10.715s]
```

> [!info] Limits of synctest
> Only these count as blocked: waiting on channels of the bubble, `time.Sleep`, `sync.Cond.Wait`, and `sync.WaitGroup.Wait` for a group of the bubble. Waiting for a mutex, for the network or for a system call does not. So it works with the fake client, and not with envtest.

### Waiting for something

Everything in a running manager is asynchronous. A fixed `time.Sleep` is wrong twice: too short on a busy machine, too long everywhere else. Poll instead, and report the *last state* when the time is over:

```go
// Eventually polls until check says ok. On a timeout it reports the last state seen.
func Eventually(t testing.TB, what string, check func() (ok bool, state string)) {
	t.Helper()
	const limit = 10 * time.Second
	deadline := time.Now().Add(limit)
	for {
		ok, state := check()
		if ok {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: not after %s, last state: %s", what, limit, state)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
```

- **Make the limit generous.** It costs time only when the test fails. 10 seconds here, 30 in CI.
- **Make the message useful.** "timed out" sends you to the debugger. The last state often ends the search.
- **Read from the API server, not from the manager's cache.** The cache may be behind, or be the thing with the bug.
- **Wait for the effect, not for an intermediate state.** The controller can pass through a state faster than you poll.
- **Do not demand a log without errors.** The *correct* controller logged a few conflicts in nearly every manager test: the second pass reads a cached object that lacks the status of the first. The retry repairs it. This is normal.

Gomega's `Eventually` and `Consistently`, which kubebuilder generates, do the same with more comfort.

### Proving that nothing happens

"The controller does not write" has no moment at which it becomes true. The usual solution watches for some seconds (`Consistently`). It is slow if the time is long, and blind if it is short.

A better one uses the order of the queue. With **one worker**, requests of the same priority are served in the order in which they came. So create a second object, a **fence**, and wait until it is served. Everything that was queued before it has been served too:

```go
// fence returns when the controller has served everything that was queued before the call.
// It holds for one worker and for events of Previews, which all come through one watch.
func fence(t testing.TB, ns string) {
	t.Helper()
	waitForStatus(t, createPreview(t, ns, fmt.Sprintf("fence-%d", fences.Add(1))))
}
```

```go
func TestQuiet(t *testing.T) {
	t.Parallel()
	ns := newNamespace(t)
	startManager(t, ns, options{router: &router.Memory{}})
	p := createPreview(t, ns, "web")
	waitForStatus(t, p)
	fence(t, ns)

	reload(t, p)
	before := p.ResourceVersion
	fence(t, ns)
	reload(t, p)
	if p.ResourceVersion != before {
		t.Errorf("nobody touched the preview, but it was written: resourceVersion %s, then %s", before, p.ResourceVersion)
	}
}
```

```text
--- FAIL: TestQuiet (2.09s)
    manager_test.go:51: nobody touched the preview, but it was written: resourceVersion 240, then 254
```

No pause, and no luck. The limits are in the comment of the function. Events of other types come through other watches, and nothing orders one watch against another. With several workers, the fence can overtake. Then it is only a good moment to look. And "served" can mean "failed": a request that ended with a conflict waits for its backoff, and the fence does not wait for that retry.

The same helper protects tests against *passing* by luck. `TestReady` changes the Deployment only after a fence. Otherwise a reconcile that was still queued could notice the change, although no event had come for it. In 12 runs without the fence this did not happen once. It costs one line to make it very unlikely. It is not ruled out: a late event of the Job, or a retry after a conflict, can still come after the fence.

> [!tip] The direction of the error matters
> If a test for absence looks too early, it misses a bug and stays green. If a test for presence looks too early, it goes red without a bug. The second is annoying. The first is dangerous, and nobody notices.

### Many managers in one envtest

The envtest suite runs its tests in parallel against one API server. The rules:

| Rule | Reason |
|---|---|
| One namespace for each test, with a generated name | Tests cannot see each other's objects. Names are never used twice. |
| The manager's cache is limited to this namespace (`cache.Options.DefaultNamespaces`) | Otherwise each controller reconciles the objects of all tests |
| `SkipNameValidation: true` | controller-runtime refuses a second controller with the same name in one process |
| Metrics address `"0"` | Otherwise all managers want port 8080 |
| Stop each manager in `t.Cleanup` and *wait* for the end of `Start` | A manager that lives on writes to a log of a finished test, which panics |
| Cluster-scoped objects get names per test, or their own package | They are shared. The upgrade test changes the CRD, so it has its own environment. |

```go
func startManager(t testing.TB, ns string, o options) *Running {
	t.Helper()
	if o.config == nil {
		o.config = cfg
	}
	if o.clock == nil {
		o.clock = clock.RealClock{}
	}
	if o.context == nil {
		o.context = context.Background()
	}
	co := cache.Options{DefaultNamespaces: map[string]cache.Config{ns: {}}}
	if o.cache != nil {
		o.cache(&co)
	}
	mgr, err := ctrl.NewManager(o.config, ctrl.Options{
		Scheme:  scheme,
		Cache:   co,
		Metrics: server.Options{BindAddress: "0"},
		Logger:  testr.NewWithInterface(t, testr.Options{}), // shown only if this test fails
	})
	if err != nil {
		t.Fatal(err)
	}
	r := &preview.Reconciler{Client: mgr.GetClient(), Router: o.router, Clock: o.clock, Recorder: mgr.GetEventRecorder("preview-controller")}
	err = r.SetupWithManager(mgr, controller.Options{
		MaxConcurrentReconciles: max(o.workers, 1),
		SkipNameValidation:      ptr.To(true), // many managers in one test process
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(o.context)
	done := make(chan error, 1)
	go func() { done <- mgr.Start(ctx) }()
	stop := sync.OnceFunc(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("manager: %v", err)
		}
	})
	t.Cleanup(stop)
	return &Running{Stop: stop}
}
```

The logger is worth a copy. With `testr`, each manager logs into *its* test, and Go prints the lines only if this test fails. A failed test then shows the log of its own controller, and not a mixture of all.

In parallel, all envtest tests together took 8.4 s. One after the other, they took 14.1 s.

**Namespaces never go away here**, as the output above showed: `Terminating`, with the finalizer `kubernetes`, which only the namespace controller removes. So do not delete them, and never wait for it. Everything disappears when etcd stops.

Two safety rules for the environment itself:

- Set `UseExistingCluster: ptr.To(false)` in the code. If the field is nil, the environment variable `USE_EXISTING_CLUSTER=true` sends the tests to the cluster of your current kubeconfig.
- Stop the environment also when tests fail. `os.Exit` skips deferred calls, so `TestMain` should call one function that has the `defer`, and pass its result to `os.Exit`.

### Testing permissions

envtest gives you an administrator. A missing rule in the role then shows up at the first customer. The test needs four steps: create the ClusterRole *from the file that is shipped*, bind it to a user, add this user with `env.AddUser`, and run the manager as this user. A small transport writes down every refusal:

```go
func (f *forbidden) wrap(next http.RoundTripper) http.RoundTripper {
	return roundTripper(func(r *http.Request) (*http.Response, error) {
		resp, err := next.RoundTrip(r)
		if err == nil && resp.StatusCode == http.StatusForbidden {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.seen = append(f.seen, r.Method+" "+r.URL.Path)
		}
		return resp, err
	})
}
```

```text
--- FAIL: TestRole (3.04s)
    server_test.go:92: refused: POST /apis/events.k8s.io/v1/namespaces/NAMESPACE/events
```

This is the output after removing the rule for events. Without the recorder, nobody would notice: the client logs `Server rejected event (will not retry!)` and the controller goes on.

- **The test must use every permission.** Its router fails once, only so that the controller sends an event.
- **Wait until the binding works** before you start the manager. The authorizer learns about new roles through a watch.
- **Turn on admission plugins that customers may have.** With `OwnerReferencesPermissionEnforcement`, a role without `previews/finalizers` fails like this: `cannot set blockOwnerDeletion if an ownerReference refers to a resource you can't set finalizers on`. In code: `env.ControlPlane.GetAPIServer().Configure().Append("enable-admission-plugins", ...)`.

### Webhooks

envtest can register your webhook configurations with a local address and certificate (`WebhookInstallOptions`), and the API server really calls them. Three points decide whether such a test means something: wait until the webhook is active, test the shipped YAML, and test the update path of an object that is being deleted. [[02 - Writing Admission Webhooks]] has a complete suite. Conversion webhooks are in [[03 - Conversion Webhooks and Moving a Type Through Versions]].

### What is left for a full cluster

Only a cluster shows whether

- children disappear with their owner, and namespaces can be deleted,
- Pods start: image, command, security context, probes, resource limits,
- the ServiceAccount, its token and the real binding work,
- a webhook is reachable through its Service, with its real certificate,
- a second replica takes over when the first one dies ([[02 - Leader Election and Leases]]),
- the installation and the upgrade work with the real manifests.

These need few tests, one for each item, not one for each feature. Move everything else down a level. The project that kubebuilder generates has a folder `test/e2e` for them.

## What to run in CI

| Order | Step | Time here | Finds |
|---|---|---|---|
| 1 | `go vet`, generated files up to date ([[03 - Code Generation and Typed Clients]]) | Seconds | Forgotten `make generate manifests` |
| 2 | Pure functions, `-race` | 1.1 s | Wrong decisions |
| 3 | Fake client with sweep and time tests, `-race` | 3.6 s | Failure at any step, conflicts, stale reads |
| 4 | envtest suite, `-race` | 11.6 s | Schema, wiring, restart, permissions |
| 5 | Upgrade test | 5.3 s | Old data |
| 6 | Full cluster | Not measured, expect minutes | Installation, the missing components |
| Nightly | Fuzzing, 20 s or more for each target | 20 s | Rare inputs |
| Nightly | Steps 2 to 5 repeated, for example `-count=20` | Minutes | Flaky tests |
| Before a release | All tests against each bug (mutation) | Less than ten minutes for ten bugs | Tests that no longer test |

Times are for one run with a warm build cache. The *first* build of the fake-client tests with `-race` took more than a minute. In CI, **cache the Go build and module folders**, and the envtest binaries. This saves more than any change to the tests.

- **Order by the time to the first useful failure.** Nobody should wait for a cluster to learn about a wrong condition.
- **Use `-count=1`** for tests with envtest. Otherwise `go test` may show a stored result.
- **Run steps 4 and 5 against the oldest and the newest Kubernetes version you support.** It is only another `KUBEBUILDER_ASSETS` folder.
- **A flaky test is a bug report.** Either the test assumes an order that nobody promises, or the controller does. Find out which before you add a retry.
- **Turn each production incident into a test** at the lowest level that can show it.

## Worked examples

> [!info] How these were built
> The steps in examples 1 and 2 are read from the code of this file and of controller-runtime v0.25.3. The numbers in example 3 are measured, and the arithmetic with them is this file's own.

### Example 1: one life of the sweep

Mode `crash`, step 2, with the bug of the random route ID.

| # | Who | What happens | Routes | Status in etcd |
|---|---|---|---|---|
| 1 | Test | Creates the Preview `crash-2` | 0 | Empty |
| 2 | Pass 1, step 1 | Patches the finalizer | 0 | Empty |
| 3 | Pass 1 | Draws the random ID A and keeps it in memory | 0 | Empty |
| 4 | Pass 1, step 2 | `Register(A)` works. `Faults` marks the process as dead and returns an error. | 1 (A) | Empty |
| 5 | Pass 1 | Returns the error. The status with A is never written. | 1 | Empty |
| 6 | Test | Sees `Dead`, builds a new reconciler with empty memory | 1 | Empty |
| 7 | Pass 2 | Reads the Preview: finalizer present, no route ID. Draws B. `Register(B)`. | **2 (A, B)** | Empty |
| 8 | Pass 2 | Creates Job and Deployment, writes the status | 2 | B |
| 9 | Pass 3 | No error and no write: settled | 2 | B |
| 10 | Test | `2 routes, want 1` | | |

With the UID as ID, step 7 registers the same ID again, and the count stays 1. If the test had only looked at the status, both versions would look perfect.

### Example 2: why the fence proves something

`TestQuiet` with the correct controller and one worker:

1. The Preview `web` gets its status. The API server sends this change to the watch as event E1.
2. The test sees the status and creates `fence-1`. This happened later, so its event E2 has a higher `resourceVersion`. Both are Previews, so both come through *one* watch, in this order.
3. E1 puts `web` into the queue, E2 puts `fence-1` behind it. Both have priority 0.
4. The single worker serves `web`: nothing to write. Then it serves `fence-1` and writes its status.
5. The test sees the status of `fence-1`. So the reconcile that E1 caused has ended.

With the hot loop, step 4 writes `web` once more. The `resourceVersion` changes between the two fences, and the test fails without any waiting time to choose.

### Example 3: what a wrong lock costs

There is a tempting fix for the data race: lock the mutex for the whole function `ensureRoute`, including the call to the router. All tests pass, also with `-race`. In the laboratory, the router needs 100 ms for each call, there are 40 Previews and 8 workers.

| | Lock around the call | Lock around the map only |
|---|---|---|
| Calls at the same time | 1 | 8 |
| Expected time for 40 calls | 40 × 0.1 s = 4.0 s | 40 / 8 × 0.1 s = 0.5 s |
| Measured until all were ready | 6.1 s | 2.7 s |
| The same without the 2 s pause for a new CRD | about 4.1 s | about 0.7 s |
| Expected waiting for the lock | At most 7 × 4.0 s = 28 s, for the seven workers that do not hold it | About 0 |
| Waiting for a mutex, from the profile | 27.5 s | 0.01 s |

Eight workers did the work of one. The profiles that show this are in the section on debugging.

## Good practice

- **Prefer a real API server when in doubt.** Documented in the package comment of controller-runtime's fake client: "it's almost always better not to use this package and instead use envtest". *This file* uses both, because errors and stale reads are easier to stage without a server.
- **Write `Quiet` and the sweep first.** Rule of thumb: together they found five of the ten bugs in the code. Test it: break one line of your controller, and see who notices.
- **Hide the outside world and the clock behind an interface on day one.** Rule of thumb: adding it later means touching every test.
- **Assert the end state after failures, and allow errors on the way.** Rule of thumb: conflicts are part of correct behaviour.
- **Run with the race detector, and with more than one worker in at least one test.** Documented for the detector: it finds only races that happen while the code runs (Go documentation, Data Race Detector).
- **Keep fixtures of old releases for ever.** Rule of thumb: delete one only when you drop the upgrade path from that release.
- **Set `ReconciliationTimeout`, and pass the context to every outside call.** Rule of thumb: without it, one silent peer holds a worker for good, as shown below.
- **Make profiles available before you need them**, on a loopback address. Documented in the comment of `PprofBindAddress`: the data can be sensitive, so protect it.
- **Alert on rates.** Rule of thumb: errors per second that never return to zero, reconciles per second on a quiet cluster, and the longest running reconcile.

## Failure modes

These are failures of *tests*. Failures of the controller are in the table at the end of the next section.

| Symptom | Cause | Fix |
|---|---|---|
| All tests pass, production fails | Only happy paths are tested | Sweep, interceptors, mutation of your own code |
| A fake-client test deletes the object at once | `creationTimestamp` is zero | Set it in an interceptor or in the fixture |
| `Status().Update` gives `NotFound` with the fake client | The type is missing in `WithStatusSubresource` | Add it |
| The fake client does not compile | Library versions do not match | Use the versions that controller-runtime names, or a module of its own with `replace` |
| Test for garbage collection never passes | No garbage collector in envtest | Check the reference with an oracle |
| Test hangs on the deletion of a namespace | No namespace controller | New namespace for each test, never wait |
| `Deployment` never becomes available | No Deployment controller, no kubelet | Write its status in the test |
| Test passes on the laptop and fails in CI | Fixed sleep, or a limit that is too short | Poll with a generous limit |
| Test fails only together with others | Shared cluster-scoped object, or a cache over all namespaces | Names per test, `DefaultNamespaces` |
| `controller with name preview already exists` | Second controller in one process | `SkipNameValidation` in tests |
| Panic `Log in goroutine after Test... has completed` | The manager outlives its test | Wait for `Start` to return in `t.Cleanup` |
| Upgrade test passes, although the new schema is wrong | The old schema was still in use | Wait until the server refuses what only the new schema refuses |
| Processes `etcd` and `kube-apiserver` stay behind | `os.Exit`, a killed test, or a Go `fatal error` before `env.Stop` | Put the `defer` into a function that `TestMain` calls. Print the error of `Stop`. After an aborted run, look for leftovers. During the work on this file one pair was left. Its API server was still running more than a minute after `SIGTERM`, with its etcd already gone, and needed `SIGKILL`. |

## Debugging

A small program ran the controller against envtest with one problem at a time, and saved what an operator could fetch from a real Pod. All of it is available from a normal manager:

| Artefact | Source | Turn it on |
|---|---|---|
| Log | Standard error | Always there. Level 5 shows each reconcile. |
| Metrics | `/metrics` | On by default ([[04 - Writing Controllers with controller-runtime]] has the list) |
| Events | API server | Your recorder |
| Goroutines, CPU, heap | `/debug/pprof/` | `PprofBindAddress: "127.0.0.1:8081"` in the manager's options, off by default |
| Block and mutex profile | The same | Also `runtime.SetBlockProfileRate` and `runtime.SetMutexProfileFraction` in `main`. Without them, both are empty. |

```bash
kubectl -n preview-system port-forward deployment/preview-controller 8081
curl -o cpu.pprof 'http://127.0.0.1:8081/debug/pprof/profile?seconds=10'
curl -o goroutines.txt 'http://127.0.0.1:8081/debug/pprof/goroutine?debug=2'
go tool pprof -top cpu.pprof
```

A port-forward ends inside the Pod, so it reaches a server that listens only on the loopback address. Do not bind the profiling server to all addresses.

### Start with two questions

1. **Is it doing too much, or too little?** Compare `controller_runtime_reconcile_total` at two times.
2. **One object or all?** The log has `namespace` and `name` in each error line.

| | One object | All objects |
|---|---|---|
| **Too much** | Hot loop, endless error | Fight with another controller, a map function that returns everything |
| **Too little** | Stuck worker, missing event, terminal error | Not the leader, missing permission, all workers stuck, wrong predicate |

### Metrics: the hot loop

One Preview, 10 seconds between the two readings:

```text
controller_runtime_reconcile_total{controller="preview",result="error"} 1
controller_runtime_reconcile_total{controller="preview",result="requeue_after"} 4887
rest_client_requests_total{code="200",host="127.0.0.1:40035",method="PUT"} 4887
workqueue_adds_total{controller="preview",name="preview"} 4889
workqueue_depth{controller="preview",name="preview",priority="0"} 0
controller_runtime_reconcile_time_seconds_sum{controller="preview"} 9.448827015000017
controller_runtime_reconcile_time_seconds_count{controller="preview"} 4888
```

Line by line:

- **`requeue_after` 4887.** It was 2 at the first reading, so 4,885 reconciles in 10 seconds for *one* object. The result is a success. No error rate will ever warn you. The label is not `success`, because this controller returns `RequeueAfter`.
- **`PUT` with code 200, also 4887.** One successful write for each reconcile. This is the signature of a loop that feeds itself. If `PUT` were flat, the events would come from somebody else.
- **`adds_total` equal to the reconciles.** Each pass causes exactly one new request.
- **`depth` 0.** The queue is empty nearly always, so an alert on queue length stays silent too.
- **`time_seconds_sum` / `count`** = 9.45 s / 4,888 = 1.9 ms each. The sum grows by almost one second per second: one worker is busy all the time.

The correct controller, in the same ten seconds: one more reconcile, no write.

**Which field?** Ask the object, twice, and compare:

```bash
kubectl get preview pr-17 -o yaml --show-managed-fields > a.yaml
kubectl get preview pr-17 -o yaml --show-managed-fields > b.yaml
diff a.yaml b.yaml
```

The difference is the changing field, and `managedFields` names the writer and the path. Two names that take turns mean a fight.

### CPU profile: what a hot loop looks like

From the same ten seconds, limited to the controller with `-focus 'internal/controller'` and shortened:

```text
Duration: 10s, Total samples = 3.02s (30.20%)
      flat  flat%   sum%        cum   cum%
     0.02s  0.66%  0.66%      1.07s 35.43%  example.com/preview/controller.(*Reconciler).Reconcile
         0     0%  0.66%      0.77s 25.50%  sigs.k8s.io/controller-runtime/pkg/client.(*subResourceClient).Update
...
         0     0%  0.66%      0.31s 10.26%  k8s.io/client-go/rest.Result.Into
...
         0     0%  0.66%      0.20s  6.62%  example.com/preview/controller.(*Reconciler).ensureDeployment
```

- **`Total samples` 30%**: the process used 0.3 of one CPU core. For one object at rest, it should be about zero.
- **`flat`** is time in the function itself, **`cum`** includes everything it calls. Your functions have a tiny `flat`. Sort by `cum` (`-cum`).
- **`subResourceClient.Update` has 0.77 s of the 1.07 s** in `Reconcile`. The controller spends its time writing status. This line alone names the bug.
- `Result.Into` is the decoding of the answers. JSON at the top of a controller's profile is normal. The question is always who calls it so often.

A CPU profile shows only work. A controller that *waits* has an empty one.

### Logs: the finalizer that never ends

The route was removed by hand, then the Preview was deleted. The lines with level `error`, reduced to three fields:

```text
21:25:55 | web-0 | removing route: no such route
21:25:55 | web-0 | removing route: no such route
21:25:55 | web-0 | removing route: no such route
21:25:55 | web-0 | removing route: no such route
21:25:55 | web-0 | removing route: no such route
21:25:55 | web-0 | removing route: no such route
21:25:56 | web-0 | removing route: no such route
21:25:56 | web-0 | removing route: no such route
21:25:57 | web-0 | removing route: no such route
21:25:58 | web-0 | removing route: no such route
21:26:00 | web-0 | removing route: no such route
```

- **The same name, the same text**: it is not a passing problem.
- **The gaps double**: this is the backoff of the queue, from 5 ms on. After an hour there are only four lines per hour. A bug of last week is hard to see in today's log. Look at the first lines after a restart, when the backoff starts again.
- **The prefix `removing route`** was added with `fmt.Errorf("...: %w", err)`. Without it, the line would say only `no such route`, and you would have to guess the step.

The other endless error looks different in one detail:

```text
Preview.ci.example.com "web-0" not found
```

> [!tip] The text of a `NotFound` error tells you who answered
> The manager's cache writes the *kind*: `Preview.ci.example.com "web-0" not found`. The API server writes the *resource*: `previews.ci.example.com "gone" not found`. So this line comes from a cached read. If the object exists in the cluster, the cache is behind or filtered.

### Events: useful, but not for counting

The event of the same failure, as stored after 11 failed attempts:

```yaml
action: Unregister
eventTime: "2026-12-29T15:55:55.724786Z"
note: 'Router: no such route'
reason: RouteFailed
regarding:
  kind: Preview
  name: web-0
  namespace: default
reportingController: preview-controller
series:
  count: 2
  lastObservedTime: "2026-12-29T15:55:55.730184Z"
type: Warning
```

`count: 2` after 11 failures is not a mistake of the test. The recorder writes the first event and the second one, which starts the *series*. From then on it counts in memory. It writes the number again only every 30 minutes, or when the series has been quiet for 6 minutes (`staging/src/k8s.io/client-go/tools/events/event_broadcaster.go`). So do not conclude from an old `lastObservedTime` that the problem is over. Use the metrics for rates, and the event for the reason. See [[03 - Events, Audit Logs and Tracing]].

### Goroutine dump: the stuck worker

The router accepts a connection for one Preview and never answers. The other Previews work, since there is a second worker. The metrics after 13 seconds:

```text
controller_runtime_active_workers{controller="preview"} 1
controller_runtime_max_concurrent_reconciles{controller="preview"} 2
workqueue_depth{controller="preview",name="preview",priority="0"} 1
workqueue_longest_running_processor_seconds{controller="preview",name="preview"} 12.991417988
controller_runtime_reconcile_time_seconds_count{controller="preview"} 8
```

- **`longest_running_processor_seconds` 13 s, and rising by one each second.** This is the alarm. A healthy worker resets it all the time.
- **`depth` 1, while a worker is free.** This looks impossible. The waiting key is the *same* key: an event for it arrived, and one key is never served twice at a time. The gauge counts it as ready.
- **`reconcile_time_seconds_count` 8.** The histogram counts only reconciles that have *ended*. The average time looks excellent. A hanging reconcile is invisible in every latency graph.

Where does it hang? The dump with `debug=2` has all stacks, here 88. Search for the name of your own package:

```text
goroutine 253 [select]:
net/http.(*persistConn).roundTrip(...)
net/http.(*Transport).roundTrip(...)
...
net/http.(*Client).Do(...)
example.com/preview/router.(*HTTP).call(...)
	router/http.go:28
example.com/preview/router.(*HTTP).Register(...)
	router/http.go:16
example.com/preview/controller.(*Reconciler).ensureRoute(...)
	controller/reconciler.go:135
example.com/preview/controller.(*Reconciler).Reconcile(...)
	controller/reconciler.go:80
sigs.k8s.io/controller-runtime/pkg/internal/controller.(*Controller[...]).Reconcile(...)
```

- **Read from the bottom up**: the library called `Reconcile`, which called `ensureRoute`, which waits for an HTTP answer.
- **`[select]`** is the state: it waits for one of several channels. If a goroutine has waited for at least a minute, Go adds the time, for example `[select, 12 minutes]`. Search for `minutes` first.
- **How many goroutines have `Reconcile` in their stack?** As many as there are busy workers. If all of them stand on the same line, you have found the bottleneck.
- An idle worker stands in the queue's `GetWithPriority`. The many `runnableGroup`, `processorListener` and `StreamWatcher` goroutines are the normal furniture of a manager.
- `debug=1` groups equal stacks with a number in front. Use it for leaks: a number that grows between two dumps is the leak.

No profiling port? Go prints all stacks and ends the process on the signal `SIGQUIT`. The text is then in the log of the previous container.

**The fix** is `ReconciliationTimeout: 2 * time.Second`. It works because the HTTP request was made with `ctx`:

```text
21:26:41 | web-0 | registering route: Put "http://127.0.0.1:42525/routes/...": reconciliation timeout
```

`controller_runtime_reconcile_timeouts_total` then rises (6 in this run), and the worker is free between two attempts. The hidden problem has become a visible one.

### The block and mutex profiles: all busy, nothing done

This is example 3, the lock around the outside call. The CPU is idle, all 8 workers are active, and the queue is long. The **mutex profile** shows how long goroutines waited for a lock, and blames the one that held it:

```text
Showing nodes accounting for 27.48s, 100% of 27.48s total
      flat  flat%   sum%        cum   cum%
         0     0%     0%     27.48s   100%  example.com/preview/controller.(*Reconciler).Reconcile
...
    27.48s   100%   100%     27.48s   100%  sync.(*Mutex).Unlock
         0     0%   100%     27.48s   100%  example.com/preview/controller.(*Reconciler).ensureRoute
```

- **27.48 s of waiting in a run of a few seconds.** The time is summed over all waiting goroutines, so it can be longer than the run.
- **`Unlock`, not `Lock`.** The profile records the wait when the holder lets go. The caller of `Unlock` is the one that held the lock for too long.

The **block profile** shows every kind of waiting, and blames the one that waits. Without a filter it misleads:

```text
Showing nodes accounting for 240.03s, 83.91% of 286.07s total
      flat  flat%   sum%        cum   cum%
   204.95s 71.64% 71.64%    204.95s 71.64%  runtime.selectgo
...
    35.09s 12.27% 83.91%     35.09s 12.27%  sync.(*Cond).Wait
```

These are idle goroutines that wait for work, as they should. The correct controller had 160 s of them. Filter by your own code, with `-focus ensureRoute`:

```text
         0     0%     0%        32s 11.19%  example.com/preview/controller.(*Reconciler).ensureRoute
...
    27.97s  9.78%  9.78%     27.97s  9.78%  sync.(*Mutex).Lock (inline)
         0     0%  9.78%      4.03s  1.41%  example.com/preview/router.(*HTTP).Register
```

Of 32 s in `ensureRoute`, 28 s are waiting for the lock and 4 s for the router. 4 s is the real work: 40 calls of 0.1 s. Everything else is the queue in front of it.

Both rates cost a little time for each blocking operation. Turn them on for an investigation, for example behind a flag.

### Heap profile: the cache you did not order

Somebody adds one line, a `Get` of a single ConfigMap with defaults. The cluster has 1,500 other ConfigMaps of about 28 kB each:

```text
Showing nodes accounting for 48.94MB, 90.77% of 53.92MB total
      flat  flat%   sum%        cum   cum%
   44.66MB 82.83% 82.83%    44.66MB 82.83%  k8s.io/api/core/v1.(*ConfigMap).Unmarshal
```

- **`inuse_space`** is what was alive at the last completed garbage collection, by the place that *allocated* it. It does not name who holds it.
- **`(*ConfigMap).Unmarshal`** means decoded ConfigMaps. The controller reads one. So the cache holds the rest: the first cached `Get` started an informer for the whole type.
- With `DisableFor` for ConfigMaps, the heap was 9 MB instead of 54 MB, and the process 52 MB instead of 101 MB.

**Rule of thumb:** if a type at the top of a heap profile is one you did not expect, search for a cached read of it. If it is a map or slice in your own package, look for a missing delete. For a leak, compare two profiles with `go tool pprof -base old.pprof new.pprof`. How to size caches is in [[07 - Controller Performance and Scale]].

### From the symptom to the cause

| Symptom | Look at | Likely cause | Test that would have found it |
|---|---|---|---|
| High reconcile rate, no errors, as many `PUT` or `PATCH` | The object twice, `managedFields` | Status that changes each time | `Quiet` |
| The same, but the object's writer changes | `managedFields` | Two controllers fight for a field | A test with the other writer |
| High reconcile rate, no writes | Watches and map functions | Events from a busy object that you do not need | Fence and a count of reconciles |
| Error rate that never reaches zero, object exists | Log: one name, doubling gaps | An error that nobody can solve by waiting | Sweep |
| The same, object does not exist | `not found` with the kind in the text | Missing `NotFound` case | `Missing` |
| Object stays in `Terminating` | Log, events, finalizers | Clean-up fails if there is nothing to clean, or the controller is down | Sweep, stop and delete |
| Two children instead of one | Creation times: milliseconds apart | Stale cache and a random name | `StaleJobs` |
| Two outside resources, one unknown to the status | Creation time near a restart of the Pod | ID not derived from the object | Sweep, `TestRestart` |
| Child deleted right after its creation | Owner reference: `uid`, namespace | Wrong owner, deleted by the garbage collector | Oracle |
| Child changes, parent does not react | `controller: true`, predicates | Wrong owner reference or a predicate on `Owns` | `TestReady` |
| A finalizer or label of somebody else disappears | Audit log, `managedFields` | Merge patch without a lock | `OtherWriter` |
| Process ends with `concurrent map writes` | Two stacks in the log | Data race | Several workers with `-race` |
| Longest running processor rises | Goroutine dump | Outside call without a time limit | A router that hangs |
| All workers active, CPU idle, queue long | Goroutine dump, mutex profile | Lock around a slow call, or a slow outside system | A load test ([[07 - Controller Performance and Scale]]) |
| Memory grows with the cluster, not with your objects | Heap profile | Cached read of a large type | Heap check with many foreign objects |
| Memory grows with time | Two heap profiles, goroutine count | Map without a delete, leaked goroutine | Create and delete in a loop |
| Works for months, breaks at the upgrade | Age of the affected objects | New default, changed name or ID | Upgrade test |
| Works for the administrator only | 403 in `rest_client_requests_total` | Missing rule in the role | `TestRole` |

### Reproducing it

A bug that you can only see in production is not understood yet. Go from the artefact to a test in three steps:

1. **Name the bad moment** in one sentence: "after the route was registered and before the status was written, the process stopped".
2. **Pick the tool that stages it**: a crash at a step, an interceptor for another writer, a sleeping transform for a slow watch, a router that hangs, a moved clock, an old fixture.
3. **See the test fail**, then fix. A test that was never red proves nothing.

### Where the docs and the code differ

"Docs" are the comments and books of the projects. "Code" is controller-runtime v0.25.3.

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Errors from the fake client | `pkg/client/fake/doc.go`: "does not have a way to inject specific errors" | `ClientBuilder.WithInterceptorFuncs` exists | Inject errors with an interceptor |
| `resourceVersion` in the fake client | The same comment: operations that rely on it "will fail, or give false positives" | An old version gives `Conflict`, for updates and for patches with the optimistic lock. An update without a change still raises the version. | Conflict tests work. "Unchanged version" tests do not. |

## Checklist

- [ ] The outside world and the clock are behind interfaces.
- [ ] Decisions are pure functions with their own tests.
- [ ] A second pass writes nothing, also when the clock has moved.
- [ ] Every step of create and delete is broken once, in all three modes.
- [ ] A test puts another writer between read and write.
- [ ] A test plays a stale cache.
- [ ] At least one test runs the whole manager, with several workers and `-race`.
- [ ] A restart and a deletion while the controller is down are tested.
- [ ] Each kind of child passes the owner check.
- [ ] The shipped role is tested, with every permission used.
- [ ] Fixtures of each supported old release exist and are run against the new CRD.
- [ ] No test uses a fixed sleep to wait for a result, or to prove absence.
- [ ] `UseExistingCluster` is set to false in the code.
- [ ] You have broken the controller on purpose, and a test noticed.
- [ ] Profiling can be reached in production, on a loopback address only.
- [ ] Alerts exist for reconcile rate, error rate and the longest running reconcile.

## Try it yourself

The first three need only Go and the envtest binaries. The last needs a throwaway cluster that you can afford to break.

1. **Measure your own tests.** Take a controller that you maintain. Break ten lines, one at a time, and note which tests fail. Observe which kind of line is never noticed.
2. **Extend the sweep.** Add a second outside call to the Preview controller, for example a DNS record. Observe which steps the sweep finds without a change, and which invariant you have to add.
3. **Break two steps.** Change `Faults` so that two different steps fail in one life. Observe how the number of lives grows, and whether it finds anything new.
4. **Find it blind.** Ask a colleague to build one bug of this file into a controller, and to run it in a cluster. Find it with metrics, logs and profiles only, before you read the code.

## Sources

Official Kubernetes documentation (kubernetes.io):

- Finalizers: /docs/concepts/overview/working-with-objects/finalizers/
- Owners and Dependents: /docs/concepts/overview/working-with-objects/owners-dependents/
- Garbage Collection: /docs/concepts/architecture/garbage-collection/
- Extend the Kubernetes API with CustomResourceDefinitions (defaulting, ratcheting): /docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/
- Use Port Forwarding to Access Applications in a Cluster: /docs/tasks/access-application-cluster/port-forward-access-application-cluster/

Source code:

- The GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3: `go.mod`, `pkg/client/fake/` (`doc.go`, `client.go`, `versioned_tracker.go`, `typeconverter.go`), `pkg/client/interceptor/intercept.go`, `pkg/envtest/server.go`, `pkg/envtest/crd.go`, `pkg/internal/testing/controlplane/apiserver.go`, `pkg/cache/internal/cache_reader.go`, `pkg/controller/priorityqueue/`, `pkg/internal/controller/controller.go`, `pkg/manager/manager.go`, `pkg/manager/internal.go`
- The GitHub repository `kubernetes-sigs/kubebuilder` at tag v4.16.0: `docs/book/src/reference/envtest.md`, `testdata/project-v4/Makefile`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/customresource_handler.go`, `staging/src/k8s.io/client-go/tools/events/event_broadcaster.go`

Go documentation: packages `testing`, `testing/synctest`, `runtime/pprof`, `net/http/pprof`, `os/signal`, and the articles "Data Race Detector" and "Go Fuzzing" (go.dev/doc).

## Self-check questions

1. Your test creates an object, reconciles it and checks the result. Name three bugs of this file that it cannot find, and say why.
2. Why does the test `Quiet` move the clock?
3. The sweep has the modes `refuse`, `lose-answer` and `crash`. Which bug is found by the first two and not by the third, and why?
4. A test with the fake client checks that `status.observedGeneration` equals `metadata.generation`. What does it prove?
5. Your envtest creates a child with a wrong owner `uid`. Does anything fail? What happens in a cluster?
6. Why does a fence need one worker?
7. `workqueue_depth` is 1, one worker of two is idle, and the average reconcile time is 3 ms. What is going on, and what do you fetch next?
8. You add a field with a default to a CRD that has been in use for a year. Which test do you need, and what must it start with?

> [!success]- Answers
> 1. For example the lost update (nobody else writes during the test), the finalizer that never ends (no step fails), the stale-cache duplicate (reads are up to date), or the data race (only one goroutine). The test shows the code only in peace.
> 2. A status that contains the time or a remaining duration changes only if time passes. With a frozen clock the second pass computes the same text, and the hot loop is hidden.
> 3. The forgotten route ID. The bug sits in the memory of the process: the second pass believes that everything is done. A crash clears this memory, so the new process does it right.
> 4. Nothing. The fake client leaves `generation` at 0, so it compares 0 with 0.
> 5. No. The API server does not check that the owner exists, and envtest has no garbage collector. In a cluster, the garbage collector does not find the owner and deletes the child. Check the reference yourself.
> 6. With one worker, a request is served only after the previous one has ended. With two, the fence can be finished while an older request is still running.
> 7. One reconcile hangs, and an event for the same key is waiting. The average counts only finished reconciles. Look at `workqueue_longest_running_processor_seconds`, then fetch a goroutine dump and search for your package.
> 8. An upgrade test. It starts with the old CRD and with objects as the old release left them, then installs the new CRD and runs the new controller, with a clock that is far ahead.

**Next:** [[07 - Controller Performance and Scale]]
