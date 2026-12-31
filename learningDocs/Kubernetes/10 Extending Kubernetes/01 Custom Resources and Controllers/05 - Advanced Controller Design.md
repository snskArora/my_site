#kubernetes #extending #internals

# Advanced Controller Design

> [!abstract] What you will learn
> - How to order many child resources without a hidden state machine, and how to prove that the controller survives its own death between any two writes.
> - How a cache that is a moment behind creates duplicates, and what five protections against it really cover.
> - How to map one event to many objects, how to watch kinds that you learn about only at run time, and one way to lose a change for ever.
> - How to create something exactly once in an outside system that loses answers, limits requests and is changed behind your back.
> - How two controllers share one object, and how to hand a field from one to the other without damage.
> - How several replicas or several clusters are served by one design, and how long nobody works after a crash.
> - How to read a Secret for a user without lending out your own rights.
> - When you need one controller, several, a webhook, a policy, or just a Job.

## Summary

[[04 - Writing Controllers with controller-runtime]] ends with a reconciler that manages one Deployment and one outside record. This chapter is about what goes wrong after that. Each section starts with a design that looks right, shows the test in which it fails, and then the design that passes the same test.

The ideas behind all sections are few:

1. **Memory is a cache, status is a report.** Neither may be the only place where a fact is stored. Decide from what you observe, or store the fact with a conditional write *before* you act on it.
2. **Every write can be the last one.** The process can die after any write, and also between a write and its answer. A design is finished when each of these points has been tested.
3. **Only the receiver can refuse a second creation.** Two controllers, a retry and a stale cache are the same problem seen from the API server or from a provider. A key that both attempts share solves all three.
4. **A lock reduces overlap, it does not exclude it.** Leases, shards and leader election save work. Safety comes from names, versions and keys.
5. **A controller lends its rights to everybody who can write its objects.** So check the writer, and act with the smallest identity that can do the work.

| Problem | First answer to try |
|---|---|
| Children must exist in an order | A graph of steps, each judged by observation |
| Too many children | Computed names |
| An event concerns many objects | An index, and a map function that only reads the cache |
| Outside system | Search by owner, then create with an idempotency key |
| Two writers, one object | Server-side apply, each with its own fields and its own manager name |
| One replica cannot keep up | More workers first, then shards |
| Several clusters | Put the cluster into the request |
| Data that the user may not see | Act as the tenant, and check the writer at admission |

### What was run

The code of this chapter is one Go module. Everything shown here was compiled with Go 1.27.4 and passed `go vet` and its tests with the race detector on 2026-12-29. The tests ran against a real kube-apiserver v1.38.0 and etcd, started by envtest on one Linux machine. All blocks of output are from these runs. Some are shortened, which `...` or the text shows.

| Library | Version | Remark |
|---|---|---|
| `k8s.io/api`, `apimachinery`, `client-go` | v0.38.0 | |
| `sigs.k8s.io/controller-runtime` | v0.25.3 | Built for `k8s.io/*` v0.37.0. There is no release for 1.38 yet. The packages used here compile and work with v0.38.0. |
| `sigs.k8s.io/multicluster-runtime` | v0.25.3 (2026-12-08) | |
| `sigs.k8s.io/controller-tools` | v0.23.0 | Generated the copy functions and the CRD |

envtest has no scheduler, no kubelet, no garbage collector and no built-in controllers. Where a test needs a finished Job or an available Deployment, the test writes that status itself. No cluster, no cloud and no load test was involved, so read all times as orders of magnitude.

The example kind is `Storefront` in the group `shop.example.com`, version `v1`. Its spec has an image, a number of workers, names of ConfigMaps, a list of dependencies, a database size and the name of a Secret.

## Many children, one order

A Storefront needs four children. The database password must exist before a migration Job can run. The Job must finish before the Deployment gets the new image. A Service depends on nothing.

```mermaid
flowchart LR
    C["Credentials: Secret"] --> M["Migrated: Job, one for each image"]
    M --> A["Available: Deployment"]
    S["Address: Service"]
```

### The design that fails: a phase

The obvious solution stores where you are, and continues from there:

```go
	case "CredentialsCreated":
		job := migrationJob(&sf, client.ObjectKey{Namespace: sf.Namespace, Name: MigrationName(&sf)})
		if err := r.Create(ctx, &job); err != nil {
			return ctrl.Result{}, err
		}
		next = "Migrating"
```

After the `switch`, the reconciler writes `next` into `status.phase`. There are two writes for each step, the child and the phase. The test kills the process at every write, once before the server has stored it and once after, and then starts a new one. This is the output:

```text
dies at write 1, stored=true  -> secrets "web-db" already exists
dies at write 2, stored=false -> secrets "web-db" already exists
dies at write 3, stored=true  -> jobs.batch "web-migrate-331074fd" already exists
dies at write 4, stored=false -> jobs.batch "web-migrate-331074fd" already exists
dies at write 6, stored=true  -> deployments.apps "web" already exists
dies at write 7, stored=false -> deployments.apps "web" already exists
```

In 6 of 14 cases the object is stuck for good. The child exists, the phase does not say so, and every retry tries to create it again. You can ignore `AlreadyExists`, and this test passes. The next one still fails: after the phase reached `Running`, the test deleted the Deployment.

```text
phase=Running, Deployments=0
```

Nothing brings it back, because the phase says that nothing is left to do. A new image has no effect either. **The phase is a second copy of the truth, and it drifts away from the first.** The API conventions of Kubernetes call the `phase` pattern deprecated and name the same reason: it is a state machine, which contradicts the principle that a controller acts on what it observes.

### The design that works: a graph of steps

Each step enforces one child and reports what it sees. A step runs only if all steps before it are ready *now*.

```go
// Observed is what one step saw after it enforced its child.
type Observed struct {
	Ready   bool
	Message string
}
```

```go
// Step is one child resource and the steps that must be ready before it.
type Step struct {
	Name   string
	After  []string
	Ensure func(ctx context.Context) (Observed, error)
}
```

```go
// Run visits every step once, in an order in which each step comes after its
// dependencies. A failure stops only the steps that depend on it.
func Run(ctx context.Context, steps []Step) ([]Result, error) {
	order, err := sorted(steps)
	if err != nil {
		return nil, err
	}
	done := map[string]Result{}
	results := make([]Result, 0, len(order))
	for _, s := range order {
		r := Result{Name: s.Name}
		for _, dep := range s.After {
			if !done[dep].Ready {
				r.BlockedBy = dep
				break
			}
		}
		if r.BlockedBy == "" {
			r.Observed, r.Err = s.Ensure(ctx)
			if r.Err != nil {
				r.Ready = false
			}
		}
		done[s.Name] = r
		results = append(results, r)
	}
	return results, nil
}
```

`sorted` puts the steps into an order that respects `After`, and returns an error for a cycle. Three properties matter:

- **All steps are visited in every pass**, also the ones that were ready yesterday. That is what repairs a deleted Service.
- **A failure stops only what depends on it.** With a plain list of `if err != nil { return err }`, a missing quota for the Secret would also stop the repair of the Service.
- **There is no state between passes.** `done` lives for one call.

The steps of the Storefront:

```go
func (r *Reconciler) steps(sf *shopv1.Storefront) []Step {
	return []Step{
		{Name: "Credentials", Ensure: func(ctx context.Context) (Observed, error) { return r.ensureSecret(ctx, sf) }},
		{Name: "Address", Ensure: func(ctx context.Context) (Observed, error) { return r.ensureService(ctx, sf) }},
		{Name: "Migrated", After: []string{"Credentials"}, Ensure: func(ctx context.Context) (Observed, error) { return r.ensureMigration(ctx, sf) }},
		{Name: "Available", After: []string{"Migrated"}, Ensure: func(ctx context.Context) (Observed, error) { return r.ensureDeployment(ctx, sf) }},
	}
}
```

> [!warning] "Not ready" must not mean "take down"
> A dependency can become unready after its dependents exist: the database restarts, a certificate is renewed. In this design a blocked step does nothing at all. Its child stays as it is. A controller that deletes the dependents of an unready child turns a short problem at the bottom into an outage of everything above it.

### Evidence that disappears

"Decide from what you observe" has a trap: the thing you observe may be cleaned up. A finished Job is deleted by `ttlSecondsAfterFinished` or by a person ([[07 - Jobs and CronJobs]]). If "migrated" means "the Job is complete", the migration then runs a second time.

So look for evidence that lasts as long as the fact matters. Here the order itself provides it. The Deployment gets an image only after the migration for this image, so a Deployment with this image proves the migration:

```go
func (r *Reconciler) ensureMigration(ctx context.Context, sf *shopv1.Storefront) (Observed, error) {
	// Evidence that outlives the Job: this image is already in the Deployment.
	var dep appsv1.Deployment
	err := r.Get(ctx, client.ObjectKeyFromObject(sf), &dep)
	if client.IgnoreNotFound(err) != nil {
		return Observed{}, err
	}
	if err == nil && dep.Spec.Template.Spec.Containers[0].Image == sf.Spec.Image {
		return Observed{Ready: true}, nil
	}

	key := client.ObjectKey{Namespace: sf.Namespace, Name: MigrationName(sf)}
	var job batchv1.Job
	err = r.Get(ctx, key, &job)
	switch {
	case apierrors.IsNotFound(err):
		job = migrationJob(sf, key)
		return Observed{Message: "Migration started"}, r.create(ctx, sf, &job)
	case err != nil:
		return Observed{}, err
	case jobHas(&job, batchv1.JobComplete):
		return Observed{Ready: true}, nil
	case jobHas(&job, batchv1.JobFailed):
		return Observed{Message: "Migration failed, see Job " + job.Name}, nil
	}
	return Observed{Message: "Migration is running"}, nil
}
```

The Job's name contains a hash of the image. This gives one Job for each version, and a second creation of the same one is refused. While version 2 migrates, the Deployment keeps version 1:

```text
during the migration: image=registry.example.com/web:1, Available=Waits for Migrated
```

Three limits. The proof is only as durable as the Deployment. It breaks if somebody else sets the image by hand, or deletes the Deployment after the Job has been cleaned up. It also has a gap at the start: a Job with a very short `ttlSecondsAfterFinished` can be gone before the controller has updated the Deployment, or before its cache shows the update. In these cases the migration runs again, so it must be able to run twice. (A Job can start its program twice anyway.) The third limit is the way back. A way back from version 2 to version 1 starts the Job for version 1 only if the old Job is gone, which is an accident and not a design. If going back needs its own migration, model it as its own step. If no natural evidence exists, write the fact into an object that lives as long as the data, for example a table in the migrated database.

### A value that cannot be computed again

A random password is state that exists once. If the Secret is deleted, a new random value looks like a repair, but the database still has the old one. The step therefore asks for evidence again:

```go
func (r *Reconciler) ensureSecret(ctx context.Context, sf *shopv1.Storefront) (Observed, error) {
	key := client.ObjectKey{Namespace: sf.Namespace, Name: sf.Name + "-db"}
	err := r.Get(ctx, key, &corev1.Secret{})
	if err == nil {
		return Observed{Ready: true}, nil
	}
	if !apierrors.IsNotFound(err) {
		return Observed{}, err
	}
	// The Deployment is created only after the Secret. If it exists, a Secret existed.
	var dep appsv1.Deployment
	if err := r.Get(ctx, client.ObjectKeyFromObject(sf), &dep); err == nil {
		return Observed{Message: "Secret " + key.Name + " is lost, restore it"}, nil
	} else if !apierrors.IsNotFound(err) {
		return Observed{}, err
	}
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: key.Namespace, Name: key.Name},
		StringData: map[string]string{"password": rand.Text()},
	}
	return Observed{Ready: true}, r.create(ctx, sf, secret)
}
```

This evidence has the same limits. If the Deployment is gone too, or does not exist yet because the migration is still running with the first password, the step creates a new password. If the Job writes the password into the database, look for the Job as well. And read this evidence with `GetAPIReader()`: a decision that cannot be repaired should not depend on a cache.

In the test, the Secret and the Service are deleted together. The Service comes back. The Secret does not, and the status says why:

```text
Ready=False Credentials: Secret web-db is lost, restore it
```

### Adopt only what is yours

A child that already exists may be your own work from before a crash, or an object of somebody else with the same name. `AlreadyExists` alone does not tell you which. The helper checks the owner reference, which contains the UID of the Storefront:

```go
// create writes a child that must exist once. AlreadyExists is checked, not ignored:
// a foreign object with the same name must not be taken for ours.
func (r *Reconciler) create(ctx context.Context, sf *shopv1.Storefront, child client.Object) error {
	if err := controllerutil.SetControllerReference(sf, child, r.Scheme()); err != nil {
		return err
	}
	err := r.Create(ctx, child)
	if !apierrors.IsAlreadyExists(err) {
		return err
	}
	if err := r.Get(ctx, client.ObjectKeyFromObject(child), child); err != nil {
		return err
	}
	if !metav1.IsControlledBy(child, sf) {
		return fmt.Errorf("%T %s exists and belongs to somebody else", child, child.GetName())
	}
	return nil
}
```

The Service and the Deployment go through `controllerutil.CreateOrUpdate`, and there the check is weaker. `SetControllerReference` refuses an object that has *another* controller, but an object without any controller is taken over and changed. If users can have objects with such names, look at the owner before you update.

### Status from one pass

```go
// summarize derives the whole status from what this pass observed.
func summarize(sf *shopv1.Storefront, results []Result) error {
	var errs []error
	ready := metav1.Condition{Type: "Ready", Status: metav1.ConditionTrue, Reason: "AllReady", ObservedGeneration: sf.Generation}
	for _, res := range results {
		c := metav1.Condition{Type: res.Name, Status: metav1.ConditionTrue, Reason: "Observed", ObservedGeneration: sf.Generation}
		switch {
		case res.Err != nil:
			c.Status, c.Reason, c.Message = metav1.ConditionUnknown, "Error", "See the controller log"
			errs = append(errs, fmt.Errorf("%s: %w", res.Name, res.Err))
		case res.BlockedBy != "":
			c.Status, c.Reason, c.Message = metav1.ConditionUnknown, "Blocked", "Waits for "+res.BlockedBy
		case !res.Ready:
			c.Status, c.Reason, c.Message = metav1.ConditionFalse, "Waiting", res.Message
		}
		meta.SetStatusCondition(&sf.Status.Conditions, c)
		if c.Status != metav1.ConditionTrue && ready.Status == metav1.ConditionTrue {
			ready.Status, ready.Reason, ready.Message = metav1.ConditionFalse, res.Name, c.Message
		}
	}
	meta.SetStatusCondition(&sf.Status.Conditions, ready)
	sf.Status.ObservedGeneration = sf.Generation
	return errors.Join(errs...)
}
```

Each step becomes a condition, and `Ready` repeats the first one that is not true. A blocked step gets `Unknown` and not `False`, since nothing was looked at. If somebody deletes the whole status, the next pass writes it again. That is a good test for any status: **if you cannot delete it, it is not a report but a database.** Two exceptions appear later in this chapter, and both are marked.

### Dying at every write

The test client counts writes and dies at number `n`:

```go
// mortal returns a client that dies at write number n. If stored is true, the
// server has stored that write and only the answer is lost. After its death the
// client refuses every call, like a process that no longer exists.
func mortal(c client.WithWatch, n int, stored bool) (client.Client, *int) {
	writes, dead := 0, false
	write := func(send func() error) error {
		if dead {
			return errDied
		}
		writes++
		if writes < n || n == 0 {
			return send()
		}
		dead = true
		if stored {
			if err := send(); err != nil {
				return err
			}
		}
		return errDied
	}
```

After its death it refuses everything, reads included. The test then runs a new reconciler until nothing changes. An undisturbed run needs 7 writes, so there are 14 cases. In all of them the result is one Secret with the *first* password, one Service, one Job, one Deployment and `Ready=True`. You can use this test for any reconciler. It needs no knowledge of the steps, only the expected end.

## Caches that are behind

[[01 - Controllers, Informers and the Reconciliation Loop]] explains why a cache lags, and how the built-in controllers live with it. Here is the bug in a controller of your own, and a comparison of the ways out.

### The bug

The Storefront wants 3 worker Pods with random names:

```go
// CreateByCount is the bug: it trusts the number of Pods in the cache.
func CreateByCount(ctx context.Context, w *WorkerPool, sf *shopv1.Storefront, seen []corev1.Pod) (ctrl.Result, error) {
	for range int(sf.Spec.Workers) - len(seen) {
		pod := w.pod(sf)
		pod.GenerateName = sf.Name + "-worker-"
		if err := w.Client.Create(ctx, pod); err != nil {
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, nil
}
```

A test with an up-to-date cache passes. To see the bug, the cache must be behind at the right moment. A test can force this at the place where events enter: `cache.Options.NewInformer` lets you wrap the source of an informer. This **valve** holds back the watch events of the types you choose, while reads continue to answer from the old state.

```go
// NewInformer goes into cache.Options.NewInformer.
func (v *Valve) NewInformer(lw toolscache.ListerWatcher, obj runtime.Object, resync time.Duration, ix toolscache.Indexers) toolscache.SharedIndexInformer {
	if v.Holds(obj) {
		lw = &valvedListWatch{ListerWatcherWithContext: toolscache.ToListerWatcherWithContext(lw), valve: v}
	}
	return toolscache.NewSharedIndexInformer(lw, obj, resync, ix)
}
```

```go
func (l *valvedListWatch) WatchWithContext(ctx context.Context, o metav1.ListOptions) (watch.Interface, error) {
	inner, err := l.ListerWatcherWithContext.WatchWithContext(ctx, o)
	if err != nil {
		return nil, err
	}
	return watch.Filter(inner, func(e watch.Event) (watch.Event, bool) {
		l.valve.wait(ctx)
		return e, true
	}), nil
}
```

`wait` blocks while the valve is closed. The rest of the type passes calls through. With a closed valve, one edit of a label on the Storefront is enough. The edit arrives through another informer, wakes the reconciler, and it counts 0 Pods again:

```text
one label edit within the lag: 6 Pods instead of 3
```

This was a running manager, not a hand-made call. In production the lag is usually milliseconds, so the bug appears rarely and under load, which is the worst kind.

### Five ways out

Each variant went through the same three scenarios: a second pass before the cache catches up, a crash after the first pass followed by a new process, and two processes that both believe that they lead. The numbers are Pods. 3 is right.

| Strategy | Lagging cache | New process | Two leaders | What it costs |
|---|---|---|---|---|
| Count the cache (the bug) | **6** | 3 | **6** | |
| Computed names | 3 | 3 | 3 | Names carry meaning. A replacement has the same name as the old Pod. |
| Names claimed in status | 3 | 3 | 3 | One more write. The status is now a database. |
| Expectations | 3 | 3 | **6** | Memory, a timeout for the case that the event never comes |
| Read-your-writes client | 3 | 3 | **6** | The worker *waits* for the cache |
| Consistency store | 3 | 3 | **6** | An error and a retry for each early pass |

Read the last three rows together. They all answer the question "have I seen my own writes?", and they answer it from the memory of one process. Another process has another memory. And a creation whose answer was lost, for example in a timeout, is in no memory at all. The object exists, but its UID and its version never arrived, so these three can create one Pod too many even with a single leader (derived from the code, not tested). **Only the first two move the decision to the API server**, and therefore hold with two leaders. The column "new process" is harmless for all, since a new process begins with a new list. With client-go v0.38.0 this first list is a consistent read. Only the fallback for servers without streaming lists asks for `resourceVersion=0`, and can be a moment old (`reflector.go`).

**Computed names.** The names are `web-worker-0` to `web-worker-2`, and `AlreadyExists` counts as success. The test code leaves out the owner check of `create` above. Keep it in your own code. Use computed names whenever you can. A name can also contain a hash of the content, as for the migration Job, or a scheduled time, as for the Jobs of a CronJob.

**Names claimed in status.** If names must be random, choose them first, store them on the parent, and create afterwards:

```go
// CreateByClaim keeps random names, but writes them into the status first. The
// resourceVersion in that write is the precondition: a stale copy gets a 409.
func CreateByClaim(ctx context.Context, w *WorkerPool, sf *shopv1.Storefront, seen []corev1.Pod) (ctrl.Result, error) {
	if missing := int(sf.Spec.Workers) - len(sf.Status.WorkerNames); missing > 0 {
		for range missing {
			sf.Status.WorkerNames = append(sf.Status.WorkerNames, sf.Name+"-worker-"+utilrand.String(5))
		}
		if err := w.Status().Update(ctx, sf); err != nil {
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, w.createNamed(ctx, sf, seen, sf.Status.WorkerNames)
}
```

The write to the status carries the `resourceVersion` that was read. A second process with the same old copy gets a 409 and creates nothing, which a test of its own confirms. After a crash between the two steps, the stored names say what is missing. This is a *write-ahead record*: the intention is durable before the action. It is the first of the two exceptions to the rule that status is only a report. If you lose this status, new Pods are created beside the old ones, so a careful implementation also lists the existing children by owner before it claims new names.

**Expectations.** The controller remembers what it created and does nothing until the cache shows it. The built-in controllers count events. The variant tested here remembers UIDs and compares them with the list, which needs no event handler. Its weak point is a Pod that was created and deleted before the cache showed it. It never appears, so there has to be a timeout.

**Read your own writes.** `EnableReadYourWritesConsistency` of controller-runtime makes a cached read wait. The second pass ended like this when its context expired:

```text
failed to wait for cache to catch up: failed waiting to observe resource version 297: context deadline exceeded
```

**The consistency store** of client-go (`k8s.io/client-go/util/consistency`) does the same without holding a worker. The built-in controllers use it, and it can be connected to controller-runtime's informers:

```go
func consistentPool(mgr ctrl.Manager) *WorkerPool {
	informer, err := mgr.GetCache().GetInformer(context.Background(), &corev1.Pod{})
	if err != nil {
		panic(err)
	}
	store := consistency.NewConsistencyStore(map[schema.GroupResource]consistency.LastSyncRVGetter{
		podResource: informer.(toolscache.SharedIndexInformer).GetStore(),
	})
	return &WorkerPool{mgr.GetClient(), CreateConsistent(store)}
}
```

```go
// CreateConsistent asks client-go's consistency store whether the Pod cache
// contains the last write for this owner. If not, the error requeues the key.
func CreateConsistent(store consistency.ConsistencyStore) func(context.Context, *WorkerPool, *shopv1.Storefront, []corev1.Pod) (ctrl.Result, error) {
	return func(ctx context.Context, w *WorkerPool, sf *shopv1.Storefront, _ []corev1.Pod) (ctrl.Result, error) {
		key := client.ObjectKeyFromObject(sf)
		if err := store.EnsureReady(key); err != nil {
			return ctrl.Result{}, err
		}
		// List after the check: the list made before it may be older.
		var pods corev1.PodList
		if err := w.List(ctx, &pods, client.InNamespace(sf.Namespace), client.MatchingLabels{"storefront": sf.Name}); err != nil {
			return ctrl.Result{}, err
		}
		for range int(sf.Spec.Workers) - len(pods.Items) {
			pod := w.pod(sf)
			pod.GenerateName = sf.Name + "-worker-"
			if err := w.Client.Create(ctx, pod); err != nil {
				return ctrl.Result{}, err
			}
			store.WroteAt(key, sf.UID, podResource, pod.ResourceVersion)
		}
		return ctrl.Result{}, nil
	}
}
```

```text
read version: 217 is not as new as written version: 238 for group resource pods
```

Note the comment in the middle. The order is check, then list. If you list first, the check can pass while your list is still the old one.

> [!tip] How to choose
> Computed names first. Names claimed in status if they must be random. The other three are optimisations for controllers that count many equal children and repair a surplus afterwards, as the ReplicaSet controller does. They are not a protection against a second leader.

### Preconditions for deletion

A stale cache is more dangerous when you delete. Suppose the cache shows `web-worker-0` with an old image. In the meantime another process has replaced it, under the same name. A deletion by name removes the *new* Pod. The API server can check that it is still the object you judged:

```go
// ReplaceOutdated deletes Pods with an old image. The precondition names the one
// Pod that was judged. A new Pod with the same name has another UID and survives.
func ReplaceOutdated(ctx context.Context, c client.Client, seen []corev1.Pod, image string, guard bool) error {
	for i := range seen {
		pod := &seen[i]
		if pod.Spec.Containers[0].Image == image {
			continue
		}
		var opts []client.DeleteOption
		if guard {
			opts = append(opts, client.Preconditions{UID: &pod.UID})
		}
		if err := c.Delete(ctx, pod, opts...); client.IgnoreNotFound(err) != nil {
			return err
		}
	}
	return nil
}
```

```text
precondition=false: new Pod survived=false, error=<nil>
precondition=true: new Pod survived=true, error=Operation cannot be fulfilled on Pod "web-worker-0": the UID in the precondition (...) does not match the UID in record (...). The object might have been deleted and then recreated
```

`Preconditions` has two fields. The `uid` says "this object". The `resourceVersion` says "this object, unchanged", and suits decisions that depend on the content, such as "delete it if it is idle". It also fails more often, because every status update changes the version.

## One event, many objects

### An index and metadata only

Several Storefronts use one ConfigMap. When it changes, exactly these must be reconciled. Three parts work together: a field index, a watch on metadata, and a map function.

```go
func (r *ConfigReconciler) SetupWithManager(ctx context.Context, mgr ctrl.Manager) error {
	err := mgr.GetFieldIndexer().IndexField(ctx, &shopv1.Storefront{}, byConfigRef, func(o client.Object) []string {
		return o.(*shopv1.Storefront).Spec.ConfigRefs // one index entry for each name
	})
	if err != nil {
		return err
	}
	return ctrl.NewControllerManagedBy(mgr).
		Named("storefront-config").
		For(&shopv1.Storefront{}).
		WatchesMetadata(&corev1.ConfigMap{}, handler.EnqueueRequestsFromMapFunc(r.usersOf)).
		Complete(r)
}
```

```go
func (r *ConfigReconciler) usersOf(ctx context.Context, cm client.Object) []reconcile.Request {
	var users shopv1.StorefrontList
	if err := r.List(ctx, &users, client.InNamespace(cm.GetNamespace()), client.MatchingFields{byConfigRef: cm.GetName()}); err != nil {
		logf.FromContext(ctx).Error(err, "Lost an event", "configMap", client.ObjectKeyFromObject(cm))
		return nil
	}
	reqs := make([]reconcile.Request, len(users.Items))
	for i := range users.Items {
		reqs[i].NamespacedName = client.ObjectKeyFromObject(&users.Items[i])
	}
	return reqs
}
```

The index function may return several values, one for each name in the list. The index lives in the cache and is updated together with it. `WatchesMetadata` asks the server for `PartialObjectMetadata`, so the contents of all ConfigMaps never reach the process. In the test, 3 of 40 Storefronts use a ConfigMap, and its creation leads to:

```text
woken: 3 of 40; ConfigMap watches: full=0 metadata=1
```

The names in the spec may refer to a ConfigMap that does not exist yet, and the index contains them all the same. So its creation wakes the right objects, without polling.

**Can the event be lost if both objects are created at the same moment?** No, if one rule holds. An informer updates its cache *before* it calls handlers. If the ConfigMap's event comes first, its map function finds no user yet. But the Storefront's own event follows, and that pass finds the ConfigMap in the cache. In the other order, the map function finds the Storefront in the index. One of the two always sees the other.

### The informer that woke you is not the one you read

The argument above assumes that the event and the read use the *same* cache. It breaks silently here:

```go
func (r *ConfigReconciler) newConfigMap() client.Object {
	if r.ReadTyped {
		return &corev1.ConfigMap{}
	}
	cm := &metav1.PartialObjectMetadata{}
	cm.SetGroupVersionKind(corev1.SchemeGroupVersion.WithKind("ConfigMap"))
	return cm
}
```

With `ReadTyped`, the watch is metadata-only, but the reconciler reads `corev1.ConfigMap`. In controller-runtime this is a second informer with its own watch. The test holds the second one back for 300 ms and then lets it catch up:

```text
typed read=true: watches full=1 metadata=1, change noticed=false
typed read=false: watches full=0 metadata=1, change noticed=true
```

The metadata event wakes the reconciler, which reads the old content from the other cache and finds nothing to do. When the full informer catches up, it wakes nobody, since no handler is attached to it. **The change is lost until the next event or resync**, which is 10 hours by default. The memory that metadata-only should have saved is used as well.

If you need the content, choose one of these: watch and read the full type, or keep the metadata watch and read the content with `GetAPIReader()`. The live read is never older than the event that woke you.

### Watches that start later

Sometimes the kind is not known when you write the controller. Here `spec.dependsOn` names objects of any kind, perhaps from a CRD that is installed next week. A static watch is not possible. The manager waits for the informer and gives up:

```text
failed to wait for static caches to sync kind source: *unstructured.Unstructured[parts.example.com/v1 Widget]: timed out waiting for cache to be synced
```

One missing CRD stops the whole manager. `Controller.Watch` can also be called while the controller runs. Keep the controller that `Build` returns, and add a source when the first object needs it:

```go
// watch starts one watch for each kind, however many Storefronts need it.
func (r *DependencyReconciler) watch(gvk schema.GroupVersionKind) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.watched[gvk] {
		return nil
	}
	// Ask discovery first. A source for an unknown kind only retries in the background.
	if _, err := r.RESTMapper().RESTMapping(gvk.GroupKind(), gvk.Version); err != nil {
		return err
	}
	users := func(ctx context.Context, o *metav1.PartialObjectMetadata) []reconcile.Request {
		var list shopv1.StorefrontList
		if err := r.List(ctx, &list, client.InNamespace(o.Namespace), client.MatchingFields{byDependency: gvk.String() + "/" + o.Name}); err != nil {
			return nil
		}
		reqs := make([]reconcile.Request, len(list.Items))
		for i := range list.Items {
			reqs[i].NamespacedName = client.ObjectKeyFromObject(&list.Items[i])
		}
		return reqs
	}
	if err := r.controller.Watch(source.Kind(r.cache, metadataOf(gvk), handler.TypedEnqueueRequestsFromMapFunc(users))); err != nil {
		return err
	}
	r.watched[gvk] = true
	return nil
}
```

- **The lock and the map** make sure that there is one source for each kind. A second `Watch` with the same kind would add a second handler, and every event would be mapped twice.
- **Ask the RESTMapper first.** A source for an unknown kind does not return an error. It retries every 10 seconds in the background, and a cached read of this kind fails or waits. With the question first, the reconciler can set a clear condition, `KindMissing`, and ask again after a while.
- **A late start misses nothing.** A handler that is added to a running informer first receives an add event for every object in the cache.

There is no method to remove a source from a controller. What you can stop is the informer:

```go
// prune stops the watches that no Storefront needs any more. It asks the index
// instead of keeping a counter, so a missed event cannot make it wrong for ever.
func (r *DependencyReconciler) prune(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for gvk := range r.watched {
		var users shopv1.StorefrontList
		if err := r.List(ctx, &users, client.MatchingFields{byDependencyKind: gvk.String()}, client.Limit(1)); err != nil {
			return err
		}
		if len(users.Items) > 0 {
			continue
		}
		if err := r.cache.RemoveInformer(ctx, metadataOf(gvk)); err != nil {
			return err
		}
		delete(r.watched, gvk)
	}
	return nil
}
```

The number of users comes from an index over the kinds, and not from a counter that is raised and lowered. A counter is an edge-triggered value. One missed deletion, and it is wrong until the restart. The test shows the life of the watch:

```text
KindMissing   open Widget watches: 0
ObjectMissing open Widget watches: 1
Found         open Widget watches: 1
```

It stays at 1 with two users, goes to 0 when the last one is deleted, and comes back with the next one.

> [!warning] Dynamic watches need rights on kinds that you do not know
> `list` and `watch` on `*` is close to reading the whole cluster, Secrets included. Let the administrator name the kinds, for example through an aggregated ClusterRole ([[03 - Authorization and RBAC]]), and report `Forbidden` in a condition. A kind that the user may choose freely also lets the user decide what your process loads into memory.

## Fairness in the queue

One tenant changes 1,000 objects. Another one changes a single object a moment later. The default queue is first in, first out within one priority, so the second tenant waits for all 1,000. The API server has priority and fairness for requests ([[04 - API Priority and Fairness]]), but a queue inside your process has none, unless you build it.

The priority queue of controller-runtime offers enough for a simple version. The event handler counts how many keys a namespace already has waiting, and lowers the priority by one step for every ten:

```go
func (h *Handler) level(req reconcile.Request) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.waiting == nil {
		h.waiting = map[string]sets.Set[reconcile.Request]{}
	}
	keys := h.waiting[req.Namespace]
	if keys == nil {
		keys = sets.Set[reconcile.Request]{}
		h.waiting[req.Namespace] = keys
	}
	level := min(keys.Len()/perLevel, maxLevels)
	keys.Insert(req)
	return level
}
```

```go
func (h *Handler) add(q workqueue.TypedRateLimitingInterface[reconcile.Request], o client.Object, base int) {
	req := reconcile.Request{NamespacedName: client.ObjectKeyFromObject(o)}
	priority := base - h.level(req)
	if pq, ok := q.(priorityqueue.PriorityQueue[reconcile.Request]); ok {
		pq.AddWithOpts(priorityqueue.AddOpts{Priority: &priority}, req)
		return
	}
	q.Add(req)
}
```

The reconciler calls `Started` as its first action, which removes the key from the count. A single worker then behaves like this:

```text
keys handled before the small namespace: first in, first out=1000, fair=10
```

What you should know before you use it:

- **Use few levels.** The metric `workqueue_depth` has the priority as a label. controller-runtime stops at 25 different values and then uses the label `exceeded_cardinality_limit`. The example has 11 levels, and with the separate band for the initial list (-100 and below) there are 22.
- **The queue keeps the highest priority it was given for a key** and never lowers it.
- **It has no ageing.** A steady stream of keys at level 0 keeps deeper levels waiting. Raise the number of workers until the queue is empty most of the time. Fairness decides who waits, not whether somebody waits.
- **Order is not isolation.** If the keys of one tenant take 30 seconds each, they still hold the workers. A timeout and a limit of running reconciles for each tenant help against that.

## Systems outside the cluster

[[08 - Operators - Patterns, Pitfalls and Lifecycle]] gives the order of the steps and the rules for finalizers. This section tests them against a small HTTP service that behaves badly on request. It creates databases, limits requests, can lose an answer after the work is done, forget its idempotency keys, or hide new databases from its search for a while.

### Exactly one database

The worst moment is a create whose answer is lost. The connection breaks, and the client cannot know whether the work was done. Four designs were tested against four kinds of trouble. The numbers are databases at the provider. In the last column, the second leader starts from the same old copy of the object, and its search does not show the first leader's database yet.

| Design | Answer lost | And the key is forgotten | And the search lags | Two leaders at once |
|---|---|---|---|---|
| Remember the ID in `status` | **2** | **2** | **2** | **2** |
| Idempotency key | 1 | **2** | 1 | 1 |
| Search by owner first | 1 | 1 | **2** | **2** |
| Search, then create with the key | 1 | 1 | 1 | 1 |

**The key** covers the short time: retries within minutes, two leaders, a search that is not up to date. It does not cover the long time, since providers forget keys. Stripe, for example, documents for its API v1 that keys are removed after they are at least 24 hours old, and that a reused key then counts as a new request (read 2026-12-29). A controller can easily retry after a longer outage.

**The search** covers the long time, because the owner is stored with the database itself. It does not cover the short time, when both leaders search before either has created. So you need both. The last row can still fail if the key is forgotten *and* the search lags at the same moment. With a provider that keeps keys for a day, these two are far apart.

```go
func (r *Reconciler) ensureDatabase(ctx context.Context, sf *shopv1.Storefront) (metav1.Condition, error) {
	unknown := metav1.Condition{Status: metav1.ConditionUnknown, Reason: "ProviderError", Message: "The provider did not give a clear answer"}
	var found []provider.Database
	var err error
	if sf.Status.DatabaseID != "" {
		found, err = r.Provider.Get(ctx, sf.Status.DatabaseID) // exact, a search may lag
	} else if !r.SkipSearch {
		found, err = r.Provider.Find(ctx, string(sf.UID))
	}
	if err != nil {
		return unknown, err
	}

	switch {
	case len(found) > 1:
		return metav1.Condition{Status: metav1.ConditionFalse, Reason: "Duplicate", Message: "More than one database has this owner"}, nil
	case len(found) == 0 && sf.Status.DatabaseID != "":
		return metav1.Condition{Status: metav1.ConditionFalse, Reason: "Lost", Message: "Database " + sf.Status.DatabaseID + " is gone, restore it or clear the status"}, nil
	case len(found) == 0:
		key := string(sf.UID)
		if r.SkipKey {
			key = ""
		}
		db, err := r.Provider.Create(ctx, key, provider.Database{
			Owner: string(sf.UID), Object: sf.Namespace + "/" + sf.Name, GiB: sf.Spec.DatabaseGiB,
		})
		if err != nil {
			return unknown, err
		}
		found = []provider.Database{db}
	}

	db := found[0]
	sf.Status.DatabaseID = db.ID
	if db.GiB != sf.Spec.DatabaseGiB {
		if err := r.Provider.Resize(ctx, db.ID, sf.Spec.DatabaseGiB); err != nil {
			return unknown, err
		}
	}
	return metav1.Condition{Status: metav1.ConditionTrue, Reason: "InSync"}, nil
}
```

`SkipSearch` and `SkipKey` exist only for the comparison. Look at the four outcomes:

| Result | Reaction |
|---|---|
| Error | `Unknown`. Change nothing. An error never means "there is none". |
| More than one | Report. A machine should not choose which database to delete. |
| None, although an ID is in the status | `Lost`. A new, empty database would hide the loss. If you clear the status to get a new one, a provider that still remembers the key answers with the old, dead ID. This is the second exception to "status is only a report": here it is evidence that a thing once existed. |
| None, and no ID | Create |

**With an ID, ask for the ID.** A search that lags behind would report a database as lost that was created a second ago. For the same reason, the cleanup deletes the ID from the status as well as everything the search finds. Two gaps remain. In the first, the ID never reached the status and the search still lags when the object is deleted. The answer of the create was lost, or the user deleted the object while the create was running, so that the status write got a 409. If your provider's search is known to lag, wait for a while after the last create before you remove the finalizer. The second gap needs an old leader that is frozen between its search and its create. The new leader finds nothing to clean, removes the finalizer, and then the old one creates a database for an object that no longer exists. No key prevents a *first* creation. Against both, list the provider's databases from time to time, and report those whose owner UID no longer exists.

**The key is the UID.** It stays the same for all attempts and differs for an object that is created again with the same name. Do not put the size into the key. If the user changes the size while the first answer is missing, a key that contains the size is a new key, and you get a second database. With the UID alone, the next search finds the database, and the resize follows. If the search still lags, the provider sees a known key with other parameters. The fake one answers with 422, and Stripe documents an error for this case too. The retry then finds the database.

> [!info] The HTTP client may already repeat for you
> Go's `net/http` sends a request again if a *reused* connection breaks before the first byte of the answer, but only if the request counts as idempotent. A POST with the header `Idempotency-Key` does (`Request.isReplayable`). In the test, the same lost answer gave an error without the key and a normal success with it. This is correct with a provider that honours the header. Never send it to one that ignores it.

### Requests cost something

Many providers allow a fixed number of requests per second for the whole account. The fake one allows 20 per second, with a burst of 5. After a restart, 40 new Storefronts need 80 requests, one search and one create for each. There are 5 workers.

| Own limiter in the client | Ready after | Requests served | Refused with 429 |
|---|---|---|---|
| None | 10.8 s | 131 | 176 |
| 18 per second, a worker waits up to 200 ms | **44.5 s** | **790** | 0 |
| 18 per second, a worker waits up to 1 s | 4.6 s | 80 | 0 |

The first row wastes requests, and in a real account it also takes them away from others. The second row is the surprise. It follows the rules, never gets a 429, and is the slowest by far (31 to 48 s in other runs).

```go
func (c *Client) do(ctx context.Context, method, path, key string, in, out any) error {
	turn := c.Limiter.Reserve()
	if wait := turn.Delay(); wait > c.MaxWait {
		turn.Cancel()
		return &Throttled{After: wait}
	} else if wait > 0 {
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			turn.Cancel()
			return ctx.Err()
		}
	}
```

If the turn is further away than `MaxWait`, the client gives up and the key goes back to the queue. That is meant to free the worker. But the key gives up *in the middle of its work*: the search was answered, the create was not allowed, and the next attempt starts with the search again. Of the 790 requests, 40 were creates. Almost all others were searches whose answer was thrown away. This is **congestion collapse**: everybody is busy, nothing gets finished. The arithmetic is in Example 3.

The rule: **patience must be longer than the longest queue in front of the limiter**, which is the number of workers divided by the rate. Give up only at the first call of a pass, or never.

What remains are answers that say "later". They are not errors, so they should not raise the backoff or the error rate:

```go
// answer turns "throttled" into a timer. Every other error keeps its backoff.
func answer(ok ctrl.Result, err error) (ctrl.Result, error) {
	var throttled *Throttled
	if errors.As(err, &throttled) {
		return ctrl.Result{RequeueAfter: wait.Jitter(throttled.After, 0.5)}, nil
	}
	return ok, err
}
```

The random part spreads the keys, so that they do not come back together.

### Drift: ask, or listen?

Somebody changes the database in the provider's console. The test measures the time until the controller has repaired it, here in 30 runs. The change is made about 0.3 s after the last pass:

| How it notices | Repaired after |
|---|---|
| Polling every 3 to 3.6 s | 2.7 to 3.3 s |
| Provider events, asked for every 50 ms | Below 0.1 s |
| Events, but the change was announced and then dropped from the log | About 0.1 s |
| Events, but the change was never announced. Polling every 3 to 3.6 s. | 2.7 to 3.3 s |

> [!question] One run was slower
> In one earlier run of the whole test suite, both polling rows took 5.6 to 5.8 s, on a machine with a very busy disk. It did not happen again in more than 40 later runs of this test, and I did not find the cause. One thing is certain from the code: `RequeueAfter` starts to count when a pass *ends*. The real interval is the timer plus the pass, with its status write. Measure it in your own environment before you promise a time.

Events are fast, and polling is certain. The last row is why you keep polling even with events: use events for speed, and a long polling interval as the safety net. Between the two rows with trouble there is an important difference. In the third, the provider *says* that events are missing, so the controller can react:

```go
// followEvents turns the provider's events into requests. Without a cursor, which
// means at the start and after a gap, it first takes the current position and then
// asks for a look at everything. In the other order, a change in between is lost.
func (r *Reconciler) followEvents(ctx context.Context, q workqueue.TypedRateLimitingInterface[reconcile.Request]) error {
	cursor := ""
	go wait.JitterUntilWithContext(ctx, func(ctx context.Context) {
		events, err := r.Provider.Events(ctx, cursor)
		if errors.Is(err, errGone) {
			cursor = ""
			return // the next round starts again
		}
		if err != nil {
			logf.FromContext(ctx).Error(err, "Could not read provider events")
			return
		}
		if cursor == "" {
			var all shopv1.StorefrontList
			if err := r.List(ctx, &all); err != nil {
				return
			}
			for i := range all.Items {
				q.Add(reconcile.Request{NamespacedName: client.ObjectKeyFromObject(&all.Items[i])})
			}
		}
		for _, e := range events {
			if ns, name, ok := strings.Cut(e.Object, "/"); ok {
				q.Add(reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
			}
			cursor = strconv.Itoa(e.Seq)
		}
	}, r.Events, 0.2, true)
	return nil
}
```

This is the list-and-watch pattern of the informer in small. The cursor is the resource version, the answer 410 means "too old", and the reaction is a full look at everything. The order in the comment matters: position first, then the look. `WatchesRawSource(source.Func(r.followEvents))` starts it together with the controller, so only on the leader.

> [!warning] Treat events from outside as hints, never as data
> The event carries only a name, and the reconciler asks the provider for the state. Then a repeated, late or reordered event does no harm. A forged one, if you receive events through a webhook of your own, can only cause a needless look. Check signatures all the same.

## Several controllers, one object

One controller rolls out images. Another one decides the number of replicas. Both write to the same Deployment. [[06 - Declarative Management and Server-Side Apply]] explains field ownership. What matters here is how controllers use it.

```go
// Rollout is everything that the rollout controller owns. It has no replicas.
func Rollout(key client.ObjectKey, image string) *appsv1ac.DeploymentApplyConfiguration {
	labels := map[string]string{"storefront": key.Name}
	return appsv1ac.Deployment(key.Name, key.Namespace).
		WithSpec(appsv1ac.DeploymentSpec().
			WithSelector(metav1ac.LabelSelector().WithMatchLabels(labels)).
			WithTemplate(corev1ac.PodTemplateSpec().
				WithLabels(labels).
				WithSpec(corev1ac.PodSpec().
					WithContainers(corev1ac.Container().WithName("web").WithImage(image)))))
}
```

```go
// Size is everything that the size controller owns.
func Size(key client.ObjectKey, replicas int32) *appsv1ac.DeploymentApplyConfiguration {
	return appsv1ac.Deployment(key.Name, key.Namespace).
		WithSpec(appsv1ac.DeploymentSpec().WithReplicas(replicas))
}
```

**One field too many makes a fight.** If the rollout controller also sends `replicas: 2`, both controllers use force, and each undoes the other:

```text
both send replicas=true: generation 20 after 10 rounds, replicas=5
both send replicas=false: generation 2 after 10 rounds, replicas=5
```

In the second line both still send a request in every round, but the object changes only twice, once for each first apply. The generated types help here: a field that you do not set is not sent.

**A conflict on purpose.** Without force, a third writer learns whose field it is:

```text
Apply failed with 1 conflict: conflict with "storefront-size": .spec.replicas
```

The same value is no conflict. Both then own the field together. With force, the third writer takes the field, and the *old* owner gets the conflict at its next apply without force. This gives you two useful habits:

- **Force on fields that are yours by design.** The Kubernetes documentation recommends this for controllers, since they cannot resolve a conflict.
- **Do not force on fields that a user or another controller may take over.** Treat the 409 as the information "somebody else decides this now", put the name from the message into a condition, and leave the field out from then on.

### Handing a field over

Version 2 of the rollout controller no longer sends `replicas`, because the size controller takes care of it. The result depends on the order:

```text
new owner first=false: replicas=1
new owner first=true: replicas=5
```

If the old owner stops sending the field and nobody else owns it, the API server **removes** it, and the default 1 is filled in. Five replicas become one, until the new owner writes. In the right order, the new owner first applies the *current* value and becomes a second owner. Then the old one lets go. The documentation describes this under "Transferring ownership between managers". For a release this means: ship the new owner, wait until it has touched all objects, and only then ship the version that lets go.

### The manager name is an identity

Each controller writes one condition into the status of the Storefront. The list `conditions` is declared as a map with the key `type`, so each entry can have its own owner.

```go
// ApplyCondition writes one entry of status.conditions and leaves the others to
// their owners. That works because the list is declared as a map with the key type.
func ApplyCondition(ctx context.Context, c client.Client, sf *shopv1.Storefront, owner client.FieldOwner, cond metav1.Condition) error {
	// Server-side apply has no memory of the old time, so carry it over here.
	conditions := append([]metav1.Condition{}, sf.Status.Conditions...)
	meta.SetStatusCondition(&conditions, cond)
	entry, err := runtime.DefaultUnstructuredConverter.ToUnstructured(meta.FindStatusCondition(conditions, cond.Type))
	if err != nil {
		return err
	}
	u := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": shopv1.GroupVersion.String(),
		"kind":       "Storefront",
		"metadata":   map[string]any{"namespace": sf.Namespace, "name": sf.Name},
		"status":     map[string]any{"conditions": []any{entry}},
	}}
	return c.Status().Apply(ctx, client.ApplyConfigurationFromUnstructured(u), owner, client.ForceOwnership)
}
```

```text
one manager name for both=true: 1 conditions
one manager name for both=false: 2 conditions
```

With one name for both, the second apply says "this manager now wants only `Sized`", and the first condition is removed. An apply is always the *complete* wish of one manager for one object. So two controllers in one binary need two names. One controller that applies in two places of its code has the same problem with itself.

## Many replicas: sharding

Leader election gives you a spare replica, not a second worker. **Sharding** divides the objects, and each replica works on its part. Before you do it, check that you need it. Most controllers wait for the network, and more workers in one process are much cheaper ([[04 - Writing Controllers with controller-runtime]]). Sharding helps when *one process* cannot hold the cache or cannot decode the event stream any more.

A design has to answer four questions:

| Question | Answer in this section |
|---|---|
| Which shard does an object belong to? | Hash of its UID, cut into a fixed number of ranges |
| Who owns a shard now? | Rendezvous hashing over the living members |
| How do two owners stay apart? | One Lease for each shard |
| How does a replica receive only its part? | Sharded list and watch, a label for children |

### Server-side sharded list and watch

`ShardedListAndWatch` (KEP-5866) is **beta since v1.38 and on by default**. It was alpha and off in v1.36 and v1.37. The API server filters by a hash of one metadata field:

```text
shardRange(object.metadata.uid, '0x0000000000000000', '0x4000000000000000')
```

The field `shardSelector` of the list and watch options takes this expression. Only `object.metadata.uid` and `object.metadata.namespace` are supported, and several ranges can be joined with `||`. Both values never change during the life of an object, so an object never moves from one range to another. The answer to a list contains `shardInfo` with the selector. If it is missing, the server has ignored the parameter and sent everything.

client-go v0.38.0 wraps this for informers and falls back to filtering in the client. controller-runtime v0.25.3 has no option for it, but its `NewInformer` hook is enough:

```go
// Options builds manager options whose caches hold one shard only.
func Options(base ctrl.Options, shard, shards int) (ctrl.Options, error) {
	selector, err := sharding.NewShardRangeSelector(shardKey, shard, shards)
	if err != nil {
		return base, err
	}
	base.Cache.NewInformer = func(lw toolscache.ListerWatcher, obj runtime.Object, resync time.Duration, ix toolscache.Indexers) toolscache.SharedIndexInformer {
		if _, ok := obj.(*shopv1.Storefront); ok {
			lw = toolscache.NewShardedListWatch(lw, selector) // the API server filters
		}
		return toolscache.NewSharedIndexInformer(lw, obj, resync, ix)
	}
	base.Cache.ByObject = map[client.Object]cache.ByObject{
		&corev1.ConfigMap{}: {Label: labels.SelectorFromSet(labels.Set{shardLabel: strconv.Itoa(shard)})},
	}
	forever := time.Duration(-1)
	base.GracefulShutdownTimeout = &forever // Start must not return while a reconcile is running
	return base, nil
}
```

The fallback keeps the result correct with an older API server, but each replica then receives the full stream again. The only hint in the client is a log line at verbosity 2. On the server, `apiserver_watch_shards_total` counts the sharded watches (alpha metric).

> [!warning] Children are in another shard than their owner
> A child has its own UID, and so its own hash. In the test, with 4 shards, 15 of 60 children were in the shard of their owner, which is what chance gives (14 to 24 in other runs). With the same selector on `Owns`, the controller would not see three quarters of its own children. It would then try to create them for ever.

There are three ways to bring children to their owner:

| Way | For | Against |
|---|---|---|
| Hash the namespace | Owner and children stay together. Simple. | A large namespace cannot be divided |
| Label the child with the shard number of its owner, and select by label | Filtered by every API server. Used in the code above. | The number of shards is written into the objects |
| Watch the metadata of all children and drop the foreign ones in a handler | No labels | Every replica pays for the full stream |

### Who owns what

The number of shards is fixed and larger than the number of replicas. What moves between replicas is a whole shard. The owner is computed, not negotiated:

```go
// Owner picks the member with the highest hash for this shard (rendezvous
// hashing). If a member leaves, only its own shards move.
func Owner(members []string, shard int) string {
	best, top := "", uint64(0)
	for _, id := range members {
		h := fnv.New64a()
		fmt.Fprintf(h, "%d/%s", shard, id)
		if v := mix(h.Sum64()); best == "" || v > top || v == top && id < best {
			best, top = id, v
		}
	}
	return best
}
```

This is **rendezvous hashing**: every member gets a score for the shard, and the highest wins. All members compute the same answer from the same list. If one leaves, only its shards move. A test with 64 shards and 3 members shows the gain and the price:

```text
64 shards on 3 members: map[a:21 b:30 c:13]; a fourth member moves 23 shards, with shard mod members it would be 46
```

The division is *uneven*. Expect such differences from a hash with so few shards. With only 8 shards, a member can get none at all, which happened while this test was written. Use many more shards than members, or a rule that also limits the number for each member.

### The loop

Each replica renews one Lease that says "I am alive" and one for each shard it holds. All of it happens in one loop:

```go
func (m *Member) tick(parent context.Context) {
	ctx, cancel := context.WithTimeout(parent, m.Renew)
	defer cancel()
	log := logf.FromContext(ctx).WithValues("member", m.ID)

	for shard, h := range m.held {
		select {
		case <-h.stopped:
			m.release(ctx, h)
			delete(m.held, shard)
		default:
			if err := m.renew(ctx, h); err != nil {
				log.Error(err, "Could not renew", "shard", shard)
			}
		}
	}
	if err := m.sayAlive(ctx); err != nil {
		log.Error(err, "Could not renew the member Lease")
		return
	}

	var list coordinationv1.LeaseList
	if err := m.Client.List(ctx, &list, client.InNamespace(m.Namespace), client.MatchingLabels{groupLabel: m.Group}); err != nil {
		log.Error(err, "Could not list the Leases")
		return
	}
	leases, members := map[string]*coordinationv1.Lease{}, []string{}
	for i := range list.Items {
		l := &list.Items[i]
		leases[l.Name] = l
		if m.seen[l.Name].version != l.ResourceVersion {
			m.seen[l.Name] = sighting{l.ResourceVersion, time.Now()}
		}
		if id := l.Labels[memberLabel]; id != "" && m.alive(l.Name) {
			members = append(members, id)
		}
	}

	for shard := range m.Shards {
		h, mine := m.held[shard], Owner(members, shard) == m.ID
		switch {
		case h != nil && !mine:
			h.stop() // released in a later tick, when the work has ended
		case h == nil && mine:
			if err := m.acquire(ctx, parent, shard, leases[m.shardName(shard)]); err != nil {
				log.Error(err, "Could not acquire", "shard", shard)
			}
		}
	}
}
```

Six decisions in this code prevent a failure each:

1. **Two kinds of Leases.** The member Leases decide who *should* own a shard. The shard Lease decides who *may* work. During a change, two members can compute different owners for a moment. The shard Lease turns this into waiting instead of double work.
2. **Every Lease is observed all the time**, also those of others. `alive` measures how long a Lease has not changed, on the member's own clock. So the clocks of the nodes do not have to agree. And the wait has already begun when a member dies. The elector of client-go starts its measurement when it first sees the Lease. If you started one only after a member is considered dead, you would wait for the full duration a second time (derived from `setObservedRecord` and `isLeaseValid`).
3. **A watchdog stops the work.** If renewing fails, the owner must stop *before* others may start. The timer runs outside the loop, so it also fires when the loop hangs in a request.
4. **The deadline counts from before the request.** The server may have stored the renewal long before the answer arrived. Others count from the time they saw it.
5. **Work ends first, the Lease is released afterwards.** With `ReleaseOnCancel`, client-go's elector releases as soon as its context ends, while your workers may still be busy. This difference is described for the core components in [[02 - Leader Election and Leases]].
6. **The `resourceVersion` decides a race.** Two members that find an expired Lease both send an update. One gets a 409.

```go
func (m *Member) acquire(ctx, parent context.Context, shard int, l *coordinationv1.Lease) error {
	before := time.Now()
	if l == nil {
		l = &coordinationv1.Lease{ObjectMeta: metav1.ObjectMeta{
			Namespace: m.Namespace, Name: m.shardName(shard), Labels: map[string]string{groupLabel: m.Group},
		}}
		m.sign(l)
		if err := m.Client.Create(ctx, l); err != nil {
			return client.IgnoreAlreadyExists(err)
		}
	} else {
		if ptr.Deref(l.Spec.HolderIdentity, "") != "" && m.alive(l.Name) {
			return nil // somebody holds it, look again in the next tick
		}
		m.sign(l)
		if err := m.Client.Update(ctx, l); err != nil { // the resourceVersion decides who wins
			return err
		}
	}

	work, stop := context.WithCancel(parent)
	h := &holding{lease: l, stop: stop, stopped: make(chan struct{})}
	h.watchdog = time.AfterFunc(time.Until(before.Add(m.Renew)), stop)
	m.held[shard] = h
	go func() {
		defer close(h.stopped)
		m.Run(work, shard)
	}()
	return nil
}
```

```go
func (m *Member) renew(ctx context.Context, h *holding) error {
	before := time.Now() // others may count from here, so our own deadline does too
	m.sign(h.lease)
	if err := m.Client.Update(ctx, h.lease); err != nil {
		return err // the watchdog is running
	}
	if h.watchdog.Stop() { // false: it has fired, and the work is ending
		h.watchdog.Reset(time.Until(before.Add(m.Renew)))
	}
	return nil
}
```

```go
// release runs only after the work has ended. In the other order two owners overlap.
func (m *Member) release(ctx context.Context, h *holding) {
	h.watchdog.Stop()
	h.lease.Spec.HolderIdentity = nil
	if err := m.Client.Update(ctx, h.lease); err != nil {
		logf.FromContext(ctx).Info("Shard not released, it has to expire", "lease", h.lease.Name, "reason", err.Error())
	}
}
```

The work of one shard is a complete manager with the options shown before, without leader election. When its context ends, `Start` waits for the running reconciles, but by default only for 30 seconds. Then it returns with an error, although a reconcile may still run, and the Lease would be released under a living worker. That is why the options above set `GracefulShutdownTimeout` to a negative value, which means "wait for ever". Several managers in one process need `SkipNameValidation`, and they share one metrics registry. Put the shard into the controller's name if you want to tell them apart.

### The gap

While a shard moves, nobody works on it. Events are not lost, because the new owner starts with a list. But they are late. With the Lease duration L, the owner's own deadline R and the time T between two rounds:

| Event | Nobody works for | With L = 15 s, R = 10 s, T = 2 s | Seen in several test runs with 3 s, 2 s, 0.5 s |
|---|---|---|---|
| Clean stop | At most T, plus the start of the caches | Up to 2 s | 0.1 to 1.2 s |
| Shard moves to a new member | At most 2 T, plus the start of the caches: one round to release, one to acquire | Up to 4 s | Not measured |
| Crash or cut network | L - T to L + 2T, plus the start of the caches | 13 to 19 s | 2.8 to 3.2 s (allowed: 2.5 to 4 s) |
| The cut-off owner stops itself | After R - T to R | After 8 to 10 s | 1.5 to 2.0 s |

Example 2 derives the numbers. The difference between L and R is the safety distance between the old and the new owner. Work that ignores its context has to end within it. On a clean stop, a member deletes its own Lease first. The others then wait for each shard alone, and not for the slowest one. In the test, 12 shards moved through a clean stop, a new member and a cut network, and no shard ever had two workers at the same time.

**This is still not a guarantee.** A process that is frozen for 20 seconds in the middle of a write continues when it wakes up. So the rules of the earlier sections stay in force: computed names, versions and keys.

### Before you build it

- **Moving shards costs a list.** A rolling update of 3 replicas moves almost every shard at least once. Let new replicas become ready before old ones stop, and update one at a time.
- **Changing the number of shards** changes every range and every label. Plan it like a migration: stop all, relabel, start. Or choose a number that you will not outgrow.
- **One manager for each shard** means one set of watches for each shard. The alternative is one selector with all ranges of a member, joined with `||`. This needs fewer watches, but the selector must be set before the informer starts. So every move restarts the caches of the whole member.
- **Work that belongs to no object**, such as a cleanup of the provider, needs one shard that is responsible for it, or its own leader election.
- **Webhooks and metrics** still see all objects or only a part. Sums over replicas change their meaning.

## Several clusters

A management cluster runs your controller, and the objects live in others. [[05 - Multi-Cluster Kubernetes]] discusses when this makes sense. controller-runtime has the necessary part, `cluster.Cluster`: a client and a cache for one API server.

### The key must contain the cluster

The first attempt adds two sources to a normal controller. In both clusters there is an object `default/plain`:

```text
2 objects in 2 clusters gave 1 key: map[default/plain:true]
```

The queue merges equal keys, so one of the objects is never handled, and the reconciler cannot tell which one is meant. The request type is a type parameter, so you can use your own:

```go
// Request adds the cluster to the key. Without it, shop/web in two clusters is
// one key, and nobody can say which of the two objects is meant.
type Request struct {
	Cluster string
	reconcile.Request
}
```

```go
// ByHand watches a fixed set of clusters with controller-runtime alone.
func ByHand(mgr ctrl.Manager, clusters map[string]cluster.Cluster) error {
	b := builder.TypedControllerManagedBy[Request](mgr).Named("storefront-by-hand")
	for name, cl := range clusters {
		if err := mgr.Add(cl); err != nil { // starts its cache together with the manager
			return err
		}
		b = b.WatchesRawSource(source.TypedKind(cl.GetCache(), &shopv1.Storefront{}, enqueueFor(name)))
	}
	return b.Complete(reconcile.TypedFunc[Request](func(ctx context.Context, req Request) (ctrl.Result, error) {
		return ctrl.Result{}, ensure(ctx, clusters[req.Cluster].GetClient(), req.Cluster, req.Request)
	}))
}
```

The function `ensure` receives a client and does not know how many clusters there are. Keep it that way, and you can test it with one.

This works for a small, fixed set. Its weakness is the manager, which waits for *all* caches. With one unreachable cluster:

```text
the manager ended after 3s: failed to wait for storefront-by-hand caches to sync kind source: *v1.Storefront: timed out waiting for cache to be synced
```

The healthy cluster was not served either. The time is `CacheSyncTimeout`, which the test had shortened from 2 minutes. If the unreachable one is a branch office, every restart of your controller is a bet on the weakest link.

### multicluster-runtime

`kubernetes-sigs/multicluster-runtime` solves this. It is not a fork. It adds a **provider**, which finds clusters and connects or removes them while the manager runs. The version read and used here is v0.25.3 of 2026-12-08, which follows controller-runtime v0.25.3. All releases are still v0.x. The repository contains providers for kubeconfig Secrets, files, namespaces, kind, Cluster API and the Cluster Inventory API, and calls them reference implementations. Production-ready ones are supposed to live with the projects they support.

```go
// WithLibrary does the same with multicluster-runtime. Clusters come and go through its provider.
func WithLibrary(mgr mcmanager.Manager) error {
	return mcbuilder.ControllerManagedBy(mgr).
		Named("storefront-fleet").
		For(&shopv1.Storefront{}).
		Owns(&corev1.ConfigMap{}).
		Complete(mcreconcile.Func(func(ctx context.Context, req mcreconcile.Request) (ctrl.Result, error) {
			cl, err := mgr.GetCluster(ctx, req.ClusterName)
			if err != nil {
				return ctrl.Result{}, err // the builder drops ErrClusterNotFound: the cluster has left
			}
			return ctrl.Result{}, ensure(ctx, cl.GetClient(), req.ClusterName.String(), req.Request)
		}))
}
```

The same test with one dead cluster:

```text
engaged: [east west]
west left, still engaged: [east]
```

The dead cluster is logged and left out, and the others are served. When a cluster leaves, its sources stop, and keys that are still in the queue end quietly with `ErrClusterNotFound`. Note that the simple provider used here (`providers/clusters`) does not try the dead cluster again. Your provider has to.

For several replicas the library has a sharded coordinator (`pkg/manager/coordinator/sharded`). Its design is the one from the last section, with a cluster as the unit: a Lease for each member, rendezvous hashing, a Lease for each cluster. It is not the default. One difference matters: it compares the `renewTime` in the Lease with its own clock (`leaseguard.go`), so the clocks of its replicas have to agree.

What no library solves for you:

- **A cluster that dies later.** Cached reads continue to answer with old data, and writes run into timeouts. Set a timeout for each reconcile, and do not let one cluster use all workers. See Example 5.
- **Ownership across clusters.** An owner reference works only within one cluster. Use a finalizer, and a label with the origin on what you create.
- **A cluster that never comes back.** Its objects block every finalizer that waits for it. Decide who may say "this cluster is gone", and make it an explicit action.
- **Credentials.** The management cluster holds keys to all others. It is the most valuable target you have.

## Acting for a user

A controller can usually read more than the people who write its objects. If `spec.secretName` is read with the controller's rights, then everybody who may create a Storefront can make the controller use any Secret in reach. The problem is called the **confused deputy**, and [[08 - Operators - Patterns, Pitfalls and Lifecycle]] lists the fields where it appears. Here are two defences that complete each other.

### Read as the tenant

The controller gives up its own right to read Secrets. For each namespace it acts as a ServiceAccount that the tenant has created there and whose rights the tenant decides. **Constrained impersonation** (`ConstrainedImpersonation`, beta since v1.36, on by default) limits this to one account name and one verb:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: storefront-reads-as-tenant
rules:
  - apiGroups: ["authentication.k8s.io"]
    resources: ["serviceaccounts"]
    resourceNames: ["storefront-reader"]
    verbs: ["impersonate:serviceaccount"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["impersonate-on:serviceaccount:get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: storefront-reads-as-tenant
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: storefront-reads-as-tenant
subjects:
  - kind: User
    apiGroup: rbac.authorization.k8s.io
    name: storefront-controller
```

The first rule says *who* the controller may act as, the second *what* it may do in this role. The classic verb `impersonate` would give it everything that the account may do. In a real installation the subject is the controller's ServiceAccount.

```go
func (r *TenantReader) For(namespace string) (client.Client, error) {
	cfg := rest.CopyConfig(r.Config)
	cfg.Impersonate = rest.ImpersonationConfig{UserName: "system:serviceaccount:" + namespace + ":" + readerAccount}
	return client.New(cfg, client.Options{Scheme: r.Scheme, Mapper: r.Mapper})
}
```

```go
// SecretFor reads the Secret that a Storefront names and explains a refusal.
// The namespace always comes from the object itself, never from its spec.
func (r *TenantReader) SecretFor(ctx context.Context, sf *shopv1.Storefront) (*corev1.Secret, metav1.Condition, error) {
	cond := metav1.Condition{Type: "SecretRead", Status: metav1.ConditionTrue, Reason: "Read", ObservedGeneration: sf.Generation}
	tenant, err := r.For(sf.Namespace)
	if err != nil {
		return nil, cond, err
	}
	secret := &corev1.Secret{}
	err = tenant.Get(ctx, client.ObjectKey{Namespace: sf.Namespace, Name: sf.Spec.SecretName}, secret)
	switch {
	case err == nil:
		return secret, cond, nil
	case apierrors.IsForbidden(err), apierrors.IsNotFound(err):
		// One answer for both, so that the status does not tell which names exist.
		cond.Status, cond.Reason = metav1.ConditionFalse, "NotReadable"
		cond.Message = "ServiceAccount " + readerAccount + " cannot read the Secret, or it does not exist"
		return nil, cond, nil
	}
	return nil, cond, err
}
```

The API server now checks both sides. In the test, the account may `get` and `delete` one Secret:

```text
the controller as itself: secrets "web-db" is forbidden: User "storefront-controller" cannot get resource "secrets" ...
delete as the tenant, who may delete: secrets "web-db" is forbidden: User "storefront-controller" cannot impersonate-on:serviceaccount:delete resource "secrets" ...
```

Details that are easy to get wrong:

- **The account name is fixed in the code.** If the spec could name the account, a user with rights on Storefronts alone could borrow the strongest account of the namespace.
- **The namespace comes from the object's metadata**, never from its spec.
- **Refused and missing look the same** in the status. Otherwise the status tells everybody which Secret names exist.
- **Share the RESTMapper.** A client without it asks for discovery first, as the tenant, and the rule above does not cover that. In the test, this read failed with `failed to get server groups: unknown`. It counts as forbidden, so the condition said `NotReadable` although the rights on the Secret were fine.
- **These reads are live.** A cache for each tenant identity would need `list` and `watch`, and one informer each.
- **Do not copy the content** into a ConfigMap, a condition, an event or a log. Whoever can read those did not need to be allowed to read the Secret.

### Check the writer

The first defence protects what the reader account may *not* read. But a developer without rights on Secrets can still name one that the account *may* read. At the moment of the write, the API server knows who is asking. A ValidatingAdmissionPolicy can use this, without a webhook ([[05 - Admission Control, Webhooks and CEL Policies]]):

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: storefront-secret-needs-access
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: ["shop.example.com"]
        apiVersions: ["v1"]
        resources: ["storefronts"]
        operations: ["CREATE", "UPDATE"]
  variables:
    - name: newName
      expression: "has(object.spec) && has(object.spec.secretName) ? object.spec.secretName : ''"
    - name: oldName
      expression: "oldObject != null && has(oldObject.spec) && has(oldObject.spec.secretName) ? oldObject.spec.secretName : ''"
  validations:
    - expression: >-
        variables.newName == '' || variables.newName == variables.oldName ||
        authorizer.group('').resource('secrets').namespace(object.metadata.namespace).name(variables.newName).check('get').allowed()
      message: "you may refer only to a Secret that you may read yourself"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: storefront-secret-needs-access
spec:
  policyName: storefront-secret-needs-access
  validationActions: ["Deny"]
```

`authorizer` checks the user who sends the request. The result:

```text
storefronts.shop.example.com "web-14" is forbidden: ValidatingAdmissionPolicy 'storefront-secret-needs-access' with binding 'storefront-secret-needs-access' denied request: you may refer only to a Secret that you may read yourself
```

The check applies only if the name has *changed*. Without this condition, every other writer would need the right to read the Secret: the controller that adds a finalizer, the colleague who corrects a label. The other side of it is that a reference stays valid when its author loses the right. The test confirms both.

| | Read as the tenant | Check the writer |
|---|---|---|
| Question | May this *tenant* use the Secret? | May this *person* use the Secret? |
| When | At every read | Once, when the reference is written |
| After a right is withdrawn | Works at the next pass | Old references stay |
| If it is missing or misconfigured | Reads fail | Writes pass, unless the policy is there |
| Limit | Everybody who can write the object shares the account's rights | With GitOps, the "person" is the GitOps tool |

A SubjectAccessReview sent by your controller is not a replacement. The controller does not know who wrote the object. A user name in an annotation or in `managedFields` is not proof, because the writer chooses it.

## Which tool, and how many

### Is a controller the right tool?

This table is my summary, a **rule of thumb**. Start at the top and stop at the first row that is enough. To test your choice, write down what must happen if the object is changed at three in the morning by somebody who does not know your tool.

| You need | Use | Not enough when |
|---|---|---|
| A rule about one object that can be decided from its fields | CRD schema or CEL validation ([[01 - Custom Resources and CRDs]]) | The rule concerns other types or the user |
| A rule about any type, or about who may write what | ValidatingAdmissionPolicy | It needs data from other objects or systems beyond its parameters |
| A decision *before* the write is stored, with outside data | A webhook ([[02 - Writing Admission Webhooks]]) | It must hold for objects that exist already, or stay true later |
| One action with an end | A Job, started by a person or a pipeline | Somebody must notice that the result was undone |
| The same action at fixed times | A CronJob with an idempotent program | You must react within seconds, or work on hundreds of objects that differ |
| A state that must *stay* true | A controller | |

**A plain Job is enough more often than people think.** A program that compares and corrects everything, started every ten minutes by a CronJob with `concurrencyPolicy: Forbid`, is a level-based controller with a slow clock. It has no cache, no Lease and no queue, and so none of the bugs of this chapter's second section. It fits if ten minutes of delay are acceptable and a full pass is cheap. Compare the arithmetic: 300 objects with 2 requests each are 600 requests in each pass, or 1 per second on average.

**Webhook and controller answer different questions.** A webhook can refuse, but it sees only the moment of the write. A controller sees everything at all times, but only afterwards. If a rule matters for security, refuse at admission *and* report existing violations from a controller. Never create objects in a webhook: the request it belongs to may still be refused.

### One controller or several?

| Reason to split | Example |
|---|---|
| Different rights | Only one part needs Secrets or credentials for the cloud |
| Different speed | A provider call of 30 seconds beside an update of 20 milliseconds |
| Different unit of work | One object for each Storefront, one for each node |
| Independent parts | The outside database can fail while the Deployment is still repaired |
| Different owners | Two teams, two release cycles |

| Reason to keep one | What splitting would cost |
|---|---|
| Steps that depend on each other | The dependency becomes an API between two controllers, visible in conditions |
| One condition `Ready` | Somebody has to combine it. Two writers need server-side apply. |
| One writer for each field | More manager names, and a rule for each shared object |

Splitting *controllers* does not mean splitting *processes*. Two controllers in one manager share caches, have separate queues and workers, and are still one Deployment. This solves "different speed" and "independent parts" at no cost. Only different rights, sharding or different teams call for a second process, because a ServiceAccount belongs to a Pod.

If you split, let the parts talk through the API: one writes a condition or a child object, the other watches it. Shared memory between two controllers works until one of them moves to another process, or until one waits for the other after a restart.

## Worked examples

> [!info] How these were built
> Examples 1 and 2 follow the tested code. Their steps come from reading it, and the times with default values are calculated, not measured. Examples 3 to 5 are arithmetic. Example 3 is compared with a measured run.

### Example 1: the answer that never came

The process dies at write 3, after the server has stored it. This is the most difficult case in the ordering test.

| # | Who | What happens |
|---|---|---|
| 1 | First process | Pass 1 creates the Secret `web-db` (write 1) and the Service `web` (write 2) |
| 2 | First process | `ensureMigration` finds no Deployment and no Job, and sends the Job (write 3) |
| 3 | API server | Stores the Job. The answer is lost, and the process is dead. No status was ever written. |
| 4 | Outside | The Job runs and completes. Nobody is watching. |
| 5 | Second process | Starts, lists, and gets a request for `web`, although nothing has changed |
| 6 | `Credentials` | The Secret exists. Ready. The password is not touched. |
| 7 | `Address` | `CreateOrUpdate` finds no difference. No write. |
| 8 | `Migrated` | No Deployment, but the computed name leads to the Job, and it is complete. Ready. |
| 9 | `Available` | Creates the Deployment. Not ready yet: "Rollout is in progress". |
| 10 | Status | The first status of this object: three conditions are true, and `Ready` is false with the reason `Available` |
| 11 | Deployment controller | Reports the replicas. `Owns` wakes the reconciler, and `Ready` becomes true. |

The phase design stops at step 5: it reads an old phase and creates something that exists. The graph does not know that there was a crash. No line of its code handles one.

### Example 2: the gap after a crash

L is 15 s, R is 10 s, T is 2 s. The owner renews at time 0 and would renew again at 2 s.

| Time | Best case | Worst case |
|---|---|---|
| Crash | At 2 s, just before the next renewal | At 0 s, just after the renewal |
| The other member sees the last renewal | At 0 s | At 2 s, in its next round |
| The Lease has not changed for 15 s | At 15 s | At 17 s |
| The next round after that | At 15 s | At 19 s |
| Gap since the crash | 15 - 2 = **13 s** | 19 - 0 = **19 s** |

That is L - T and L + 2T. Add the time for the first list of the new caches. If the owner is only cut off, it stops at 10 s after its last successful renewal. The new owner starts at 15 s at the earliest, so 5 s remain for work that ignores its context.

**Can you shorten it?** With L = 6 s, R = 4 s, T = 1 s, the gap is 5 to 8 s. The price is requests. In each round a member reads and writes its own Lease, lists the group, and renews its shards. For 3 members and 12 shards this is 3 x 3 + 12 = 21 requests per round: 10.5 per second with T = 2 s, and 21 with T = 1 s. A slow API server for 4 s now stops all work. For 200 shards it is 209 per round, and you would renew shards less often than you look, or join several into one Lease.

### Example 3: the collapse at the limiter

There are 5 workers, and the limiter allows 18 requests per second, one every 56 ms. If all workers wait, the last one is 5 x 56 = 278 ms away from its turn.

**Patience 1 s.** Nobody gives up. 80 requests at 18 per second take 80 / 18 = 4.4 s. Measured: 4.6 s, or 17.4 per second.

**Patience 200 ms.** The limiter can hold 200 / 56, so 3 waiting workers. The others give up at once, and their keys return after 0.2 to 0.4 s. Every key needs two turns in one pass, the search and the create. At the second one it stands in the same crowd again, and if it is refused, the first turn was wasted. Meanwhile dozens of returning keys take turns for their searches. In the measured run, 790 requests led to 40 databases: 40 creates and 750 searches, about 19 searches for each database.

The limiter was never idle in either run: 790 requests in 44.5 s are 17.8 per second. A dashboard that shows only the use of the limit shows two equal lines. Compare the requests with the *finished work*.

### Example 4: what sharding saves

Assume 2,000 changes per second to the watched objects, and 4 replicas with one shard each.

| Design | Events decoded by each replica | Events sent by the API server |
|---|---|---|
| One active replica | 2,000 per second | 2,000 per second |
| 4 replicas, each filters for itself | 2,000 | 8,000 |
| 4 replicas, server-side selector | 500 | 2,000 |
| The same, but children watched in full by all, with 1,500 of the 2,000 changes in children | 125 + 1,500 = 1,625 | 6,500 |

The last row is the usual disappointment. The parents are divided well, but most of the traffic comes from the children. Check first which *type* causes your load, and divide that one.

### Example 5: one dead cluster takes all workers

There are 10 clusters with 200 objects each and 5 workers. One cluster stops answering. Its 200 keys fail with a timeout of 10 s each. One pass over them needs 200 x 10 / 5 = 400 s in which no other cluster is served if those keys come first. Then they return with their backoff.

With at most 1 worker for each cluster, the dead one holds 1 of 5, and the other nine share the remaining 4. With a check that skips a cluster after three timeouts in a row and tries one key every 30 s, it holds a third of one worker (10 of every 30 s).

## Good practice

The code and tests of this chapter are the way to test most of these points.

- **Kill the reconciler at every write in a test.** Rule of thumb: it is 40 lines, needs no knowledge of the steps, and finds the bugs that only happen during an upgrade. To check that the test works, let it run against a version that creates before it records.
- **Use conditions, not a phase, and never read your own conditions as input.** The first half is documented in the API conventions. The second is a rule of thumb. To test it, clear the status of an object by hand and see whether the same status returns.
- **Let names carry the idempotency.** Rule of thumb: for each `Create` in your code, say what happens at the second call. If the answer is "a second object", change the name.
- **Send the UID when you delete something that you judged from the cache.** Rule of thumb: the garbage collector does the same. The test above shows the difference.
- **Read from the informer that wakes you.** Rule of thumb. To test it, count the watches for each type in the audit log or in a wrapped transport. Two for one type are a mistake.
- **Search first, then create with a key**, for everything outside. Rule of thumb, tested above. Read in your provider's documentation how long keys live.
- **Share one limiter between all reconcilers that use one account**, and let it wait longer than workers divided by rate. Rule of thumb. Compare the requests with the finished objects.
- **Transfer a field by sharing it first.** Documented on the Server-Side Apply page.
- **Give each controller its own field manager name, and never change it.** Rule of thumb: an apply under a new name leaves the old name as a second owner, and removed fields then stay.
- **Shard late.** Rule of thumb: first raise the workers, strip `managedFields` (which saves less than it used to, see [[07 - Controller Performance and Scale]]) and use metadata-only watches. [[02 - Metrics and Monitoring]] shows how to see what is scarce.
- **Give a controller no right to read Secrets as itself** if it can act as the tenant. Rule of thumb. `kubectl auth can-i --list --as=...` for its ServiceAccount shows what it holds.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `already exists` at each retry, no progress | The step was recorded after the creation, and the process died in between | Derive the state, check the owner and continue |
| An object says `Running`, but a child is gone | A phase decides what is done | Visit every step in every pass |
| A migration or backup runs again days later | The evidence was a Job that has been cleaned up | Evidence that lives as long as the fact |
| Too many children after an edit under load | Counting in a stale cache | Computed names |
| A new Pod disappears right after its creation | Deletion by name from a stale cache | UID precondition |
| A change of a ConfigMap is ignored now and then | The event and the read use two informers | One representation, or a live read |
| The manager exits after 2 minutes | A static watch on a missing kind, or an unreachable cluster | Dynamic watch, or a provider that leaves clusters out |
| A second database at the provider | The answer was lost, and only `status` knew the ID | Search and key |
| The provider's limit is used up, but little gets done | Passes give up in the middle | More patience, or fewer workers |
| Replicas fall to 1 during an upgrade of the controller | The old owner let go of the field first | New owner first, with the current value |
| Conditions of another controller vanish | Same field manager name, or a full status update from a stale copy | Own name, server-side apply |
| Children are created again and again in a sharded controller | Children are filtered by their own UID | Label with the owner's shard, or hash the namespace |
| Some objects are not handled for about 15 s after a rollout | Leases were not released | Stop the work, release, exit. Check the grace period. |
| One object of two with the same name is never handled | The request does not contain the cluster | Own request type |
| Users see data that they may not read | The controller reads with its own rights | Act as the tenant, check the writer |

## Debugging

### Questions in order

1. **Is it one object or all?** One: read its conditions and `managedFields`. All: look at the queue, the Leases and the limits.
2. **Which object is at the root?** Follow `Blocked` conditions back to the first step that is not ready.
3. **Who wrote this field last?** `kubectl get storefront web -o yaml --show-managed-fields` lists managers with their times.
4. **Who owns the shard?** `kubectl get leases -l shop.example.com/shard-group=sf` shows holders. An empty holder that stays empty means that all members agree on somebody who does not come. Compare with the member Leases.
5. **Is the work repeated?** Compare requests to the provider with the number of finished objects.

### Signals

| Signal | Meaning |
|---|---|
| `controller_runtime_reconcile_total{result="requeue_after"}` rises, results do not | Passes give up early, for example at a limiter |
| `workqueue_depth` by `priority` | Which level is waiting. `exceeded_cardinality_limit` means too many levels. |
| `controller_runtime_client_consistency_wait_duration_seconds` | How long read-your-writes holds your workers |
| `rest_client_requests_total{code="409"}` | Races between writers. A constant rate is a fight. |
| `apiserver_watch_shards_total` is 0 | Your sharded informers filter in the client |
| `apiserver_watch_filtered_events_total` | Events that the server did not have to send to a shard |
| `is not as new as written version` in the log | The consistency store at work. Harmless if it goes away. |
| `Apply failed with 1 conflict: conflict with "..."` | The name in quotes owns the field |

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Sharded list and watch | The API Concepts page says that you have to enable the gate `ShardedListAndWatch` | On by default in v1.38.0 (`versioned_feature_list.yaml`, and the page of the gate itself) | Nothing to enable on 1.38. On 1.36 and 1.37 it is off. |
| Name of the parameter | KEP-5866 calls it `selector` in its proposal and `shardSelector` in its design | `shardSelector` (`metav1.ListOptions`) | Use `shardSelector` |
| Starting a provider | The example in the README of multicluster-runtime v0.25.3 calls `go provider.Run(ctx, mgr)` | The providers have `Start`, and the manager calls it (`pkg/manager/manager.go`) | Leave the line out, it does not compile |

## Checklist

- [ ] No decision depends on `status`, except for claimed names and the ID that proves that an outside thing existed.
- [ ] A test stops the controller at every write, and the result is always the same.
- [ ] Each fact that is derived from a child has evidence that lives long enough.
- [ ] Random values are created once and never replaced silently.
- [ ] Every `Create` has a computed or claimed name, and `AlreadyExists` checks the owner.
- [ ] Deletions decided from the cache carry a UID.
- [ ] Each type is watched and read in one representation.
- [ ] Dynamic watches are counted from an index and removed.
- [ ] Outside creations use a search and a key. An error is never read as "not found".
- [ ] The limiter's patience is longer than workers divided by rate.
- [ ] Events from outside are hints, and a slow poll runs beside them.
- [ ] Each controller has its own field manager and sends only its own fields.
- [ ] A field changes its owner in two releases.
- [ ] A shard stops working before its Lease is released, and R is less than L.
- [ ] Children are found with the shard of their owner.
- [ ] Requests contain the cluster, and one dead cluster cannot stop the start or take all workers.
- [ ] References to Secrets are checked for the writer, and read as the tenant.
- [ ] Somebody asked whether a CronJob would do.

## Try it yourself

These need a small project with envtest, or a throwaway cluster that you can afford to break.

1. **Kill your own controller.** Put the counting client around the client of a reconciler you have written. Stop it at each write, before and after the server has stored it. Observe how many cases end in the same state.
2. **Close the valve on another type.** Delay the informer of your main type instead of the children. Observe which writes fail with a conflict, and which ones succeed although they should not.
3. **Lose a shard.** Give the sharded example a `Run` that ignores its context for 10 seconds. Observe what happens at a clean stop and at a cut network, and which of the two is dangerous.
4. **Hand over a field and go back.** Move `replicas` from one manager to another in the right order. Then roll back to the old version of the first controller. Observe who owns the field and what a changed value does.

## Sources

Official Kubernetes documentation (kubernetes.io):

- Kubernetes API Concepts, section "Sharded list and watch": /docs/reference/using-api/api-concepts/
- Feature gate ShardedListAndWatch: /docs/reference/command-line-tools-reference/feature-gates/ShardedListAndWatch/
- Server-Side Apply, sections "Using Server-Side Apply in a controller", "Conflicts" and "Transferring ownership": /docs/reference/using-api/server-side-apply/
- User impersonation, section "Constrained Impersonation": /docs/reference/access-authn-authz/user-impersonation/
- Validating Admission Policy: /docs/reference/access-authn-authz/validating-admission-policy/
- Common Expression Language in Kubernetes, authorizer library: /docs/reference/using-api/cel/
- Jobs, section "TTL mechanism for finished Jobs": /docs/concepts/workloads/controllers/job/
- Leases: /docs/concepts/architecture/leases/
- Kubernetes blog, "Kubernetes v1.36: Server-Side Sharded List and Watch", 2026-05-06
- Kubernetes API conventions: the GitHub repository `kubernetes/community`, `contributors/devel/sig-architecture/api-conventions.md`

KEPs: KEP-5866 Server-side Sharded List and Watch, KEP-5647 Stale Controller Detection and Mitigation.

The GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`
- `staging/src/k8s.io/apimachinery/pkg/sharding/`, `staging/src/k8s.io/client-go/tools/cache/listwatch.go`, `shared_informer.go`
- `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`, `staging/src/k8s.io/apiserver/pkg/storage/selection_predicate.go`, `staging/src/k8s.io/apiserver/pkg/storage/cacher/metrics/metrics.go`
- `staging/src/k8s.io/client-go/util/consistency/consistency.go`, `staging/src/k8s.io/client-go/tools/leaderelection/leaderelection.go`

Other repositories and pages:

- The GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3: `pkg/cache/cache.go`, `pkg/cache/internal/informers.go`, `pkg/client/client.go`, `consistency.go`, `pkg/internal/source/kind.go`, `pkg/internal/controller/controller.go`, `pkg/controller/priorityqueue/`, `pkg/internal/metrics/workqueue.go`, `pkg/handler/`, `pkg/cluster/cluster.go`
- The GitHub repository `kubernetes-sigs/multicluster-runtime` at tag v0.25.3: `README.md`, `RELEASE.md`, `docs/designs/coordination.md`, `pkg/clusters/`, `pkg/controller/controller.go`, `pkg/manager/`, `pkg/reconcile/`, `providers/`
- The Go standard library, Go 1.27.4: `net/http/request.go` (`isReplayable`), `net/http/transport.go` (`shouldRetryRequest`)
- Stripe API reference, "Idempotent requests", docs.stripe.com/api/idempotent_requests, read 2026-12-29

## Self-check questions

1. A controller stores `status.phase` after each step. Name two failures that this causes, and say which one remains if `AlreadyExists` is ignored.
2. Why do expectations not protect against two leaders, while computed names do?
3. A controller watches ConfigMaps with `WatchesMetadata` and reads them with a cached `Get` on `corev1.ConfigMap`. What can go wrong, although both informers work?
4. Why is an idempotency key alone not enough for a controller, and why is a search alone not enough?
5. Your limiter allows 10 requests per second, and you have 8 workers. How long must a worker be willing to wait, and what happens if it is not?
6. Version 2 of your controller no longer sends `replicas`. What happens to a Deployment with 5 replicas, and how do you prevent it?
7. In a sharded controller, `Owns` uses the same selector on `object.metadata.uid` as `For`. What does the controller do?
8. An owner of a shard is cut off from the network. L is 15 s, R is 10 s. When does it stop, when can the next one start, and what does the difference protect?
9. A policy checks at the write that the user may read the Secret. Why does the controller still read it as the tenant?

> [!success]- Answers
> 1. If the process dies between the child and the phase, the next pass creates the child again and gets `AlreadyExists` for ever. And a child that is deleted later is never repaired, because the phase says that all is done. The second one remains.
> 2. Expectations are in the memory of one process. The other leader has not created anything, so it expects nothing. A computed name is compared by the API server, which both leaders share.
> 3. These are two informers. The metadata event can arrive before the full informer has the new content. The reconcile reads the old content, and the later update of the full informer wakes nobody. The change is ignored until the next event or resync.
> 4. Providers forget keys after some time, and a retry after a long outage then creates a second thing. A search can miss a thing that was created a moment ago, and two leaders can search at the same time. The key covers the short time, the search the long time.
> 5. Longer than 8 / 10 = 0.8 s. Otherwise passes give up after some of their requests, repeat them later, and the limit is used for work that is thrown away.
> 6. The field has no owner any more, so the API server removes it, and the default fills in 1. First let the new owner apply the current value 5. Then remove the field from the old one.
> 7. It does not see most of its children, since they have other UIDs. For those it finds nothing in the cache and tries to create them at every pass. It also misses their events.
> 8. It stops at most 10 s after its last successful renewal. The next one starts at the earliest when the Lease has not changed for 15 s. The 5 s between them are for work that does not stop at once.
> 9. The policy checks only once and only the writer. Rights can be withdrawn later, the policy can be missing, and a tool may write for many people. Reading as the tenant is checked at every read and limits what a mistake can reach.

**Next:** [[06 - Testing and Debugging Controllers]]
