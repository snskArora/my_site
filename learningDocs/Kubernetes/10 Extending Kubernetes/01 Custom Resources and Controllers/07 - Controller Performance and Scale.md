#kubernetes #extending #internals

# Controller Performance and Scale

> [!abstract] What you will learn
> - Which path a change takes from etcd to the end of your reconcile, and which resource limits each step.
> - How to calculate the memory of a controller from two measurements, and why its start needs more than its steady state.
> - Which of three limits sets your throughput: workers, the client's own limiter, or the servers.
> - What one of your writes costs everybody else in the cluster.
> - How to tell throttling in your own client from throttling in the API server.
> - How `GOGC`, `GOMEMLIMIT`, `GOMAXPROCS` and the limits of a container work together.
> - How to run a benchmark that does not mislead you, with two of mine that did.
> - How to get from a model to requests and limits for a large cluster, and how to test the result.

## Summary

A controller is limited by one thing at a time. The task is to find it, not to tune everything.

- **Memory is the cache:** number of objects x size of one object in Go. A typed Pod of ordinary size costs about 14 kB, the same Pod reduced to what a reconciler needs costs 2 kB, and as `Unstructured` it costs 65 kB. The relation is a straight line, so two measurements are enough to predict any size.
- **The highest memory is not the average.** The garbage collector lets the heap about double, and the start adds more. Streaming lists, stable in v1.38, make a transform function lower this peak as well. With the old LIST it does not.
- **Throughput has three candidates:** workers / time of one reconcile, client QPS / requests of one reconcile, and the CPU of the API server. If you add workers and each request becomes slower instead of the rate higher, you have left the first and reached the third.
- **Most performance problems are too many writes.** Compare before you write. A time stamp in a status can turn one change into an endless loop.
- **Your client's latency metric includes your client's own waiting.** Always look at the limiter's metric next to it.
- **Set `GOMEMLIMIT`.** Go reads the CPU limit of its container by itself, but not the memory limit.
- **Do not copy rates from a benchmark, also not from this one.** Copy the method, the formulas and the shapes.

The chapter gives a model first, then a method of measuring, then one section for each limit. It assumes that you know informers ([[01 - Controllers, Informers and the Reconciliation Loop]]) and the parts of controller-runtime ([[04 - Writing Controllers with controller-runtime]]). The limits of the control plane itself are the subject of [[08 - Scale Limits and Performance]].

## A model first: the path of one change

Somebody changes one object. Until your controller has reacted, the change passes eleven stations. Each of them uses something that can run out:

```mermaid
flowchart TB
    U["1. A client writes"] --> E["2. etcd commits"]
    E --> A["3. API server: watch cache"]
    A -->|"4. one event for each watcher"| D["5. Your process decodes"]
    D --> C["6. Cache and handlers"]
    C --> Q["7. Queue"]
    Q --> R["8. Worker: Reconcile"]
    R --> L["9. Client limiter"]
    L --> F["10. Priority and fairness"]
    F --> X["11. API server executes your write"]
    X --> E
```

| Station | Limited by | Grows with | Section |
|---|---|---|---|
| 2. Commit in etcd | Disk writes, database size | Writes x size of the whole object | Write amplification |
| 3 and 4. Watch cache and sending | CPU and network of the API server | Writes x watchers | Write amplification |
| 5. Decoding | Your CPU | Events x size of an object | The Go runtime |
| 6. Cache | Your memory | Objects x size in Go | Memory |
| 7. Queue | Free workers | How close the workers are to 100 percent busy | Throughput |
| 8. Reconcile | Workers, outside systems | Time of one reconcile | Throughput |
| 9. Client limiter | `QPS`, `Burst` | Requests for each reconcile | Throughput |
| 10. Priority and fairness | Seats of your priority level | Everybody in the same level | Priority and fairness |
| 11. Your write | CPU of the API server, webhooks, etcd | Writes for each reconcile | Write amplification |

The arrow from 11 back to 2 is the most important one. Your own write is a change like any other. It travels to every watcher, and one of them is you.

**One limit is active at a time.** Work is like water in a chain of pipes: the narrowest one sets the rate, and widening another one changes nothing. So the task is always the same. Find the station in front of which things wait, widen it, and measure again. The next narrow place is often one that you have never seen before.

Two different numbers describe the chain. **Throughput** is how many changes pass in a second. **Latency** is how long one change takes. More workers raise the first one, and can make the second one worse.

## Measuring without fooling yourself

A benchmark always gives a number. Whether the number answers your question is a different matter. Two benchmarks for this chapter gave a wrong answer at first. Both are shown below, because the ways in which they were wrong are common.

### The method

1. **Write the question as a sentence.** Not "how fast is my controller", but "does the start survive a limit of 256 MiB with 20,000 Pods".
2. **Make a model and a prediction, and write the number down before you measure.** If you look first, every result seems plausible. A failed prediction is the most useful result there is: either the model is wrong, and you learn something, or the benchmark is.
3. **Run the thing under test alone in its process.** If the test, the load and the controller share one Go process, you measure the garbage of all of them. Here the controller was a process of its own and got a fresh start for each run.
4. **Give each side its own CPUs.** `taskset` did it here.
5. **Decide what the warm-up is.** For the start-up peak, the start *is* the question. For a steady rate, throw the first seconds away.
6. **Repeat at least five times, and change the order.** If you run all of A and then all of B, a slow change of the machine looks like a difference between A and B.
7. **Publish the median and the range.** With 4 workers and no wait, one variant below gave between 710 and 950 per second. A single run could have "proved" almost anything.
8. **Check the result with a second quantity.** Rate x time of a request must be the number of workers. CPU for one write x rate cannot be more than the CPUs you have. If it does not add up, do not publish it.

This is the loop that ran every series:

```go
// alternate runs all variants once per round and turns the order round each time, so that
// a slow drift of the machine does not always hit the same variant.
func (r *recorder) alternate(ctx context.Context, variants []variant) error {
	for rep := range *reps {
		round := slices.Clone(variants)
		if rep%2 == 1 {
			slices.Reverse(round)
		}
		for _, v := range round {
			if *only != "" && !strings.Contains(v.name, *only) {
				continue
			}
			if free := lab.Available(); free < 1700 {
				return fmt.Errorf("stopped: only %.0f MB of memory available", free)
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			values, err := v.run(ctx)
			if err != nil {
				return fmt.Errorf("%s, round %d: %w", v.name, rep, err)
			}
			r.add(v.name, rep, values...)
		}
	}
	return nil
}
```

### What was run

All measurements are from one night on one machine. The API server, etcd, the load and the controller shared it.

| Item | Value |
|---|---|
| Machine | Laptop, AMD Ryzen 7 7445HS, 6 cores with 12 threads, 14.9 GiB of memory, kernel 6.12.90 (Debian 13), CPU frequency scaling on |
| Other work on it | A desktop session and other services. The load average was between 0.2 and 5.3 before a series |
| API server, etcd | kube-apiserver v1.38.0 and its etcd, started by envtest on 127.0.0.1, bound to CPUs 0 and 1 together with the load generator |
| Controller | Its own process, bound to CPUs 2 and 3, so `GOMAXPROCS` was 2 |
| Versions | Go 1.27.4, `k8s.io/*` v0.38.0, controller-runtime v0.25.3 |
| Repetitions | 5 for each variant, in alternating order |
| Notation | Median (lowest-highest). MB is 10^6 bytes, MiB is 2^20 bytes, us is a microsecond |

controller-runtime v0.25.3 is built for `k8s.io/*` v0.37.0, and there is no release for 1.38 yet. The packages used here compile and work with v0.38.0. The difference matters in one place, the section on `managedFields`.

The kinds are Pods of ordinary size and `Site`, a small custom resource of the group `web.example.com` with a status subresource.

### What these numbers cannot tell you

| In this test | In a production cluster | So |
|---|---|---|
| envtest starts etcd with `--unsafe-no-fsync` | etcd waits for the disk at each commit | Every write here is too fast. The *CPU* for a write is realistic, its latency is not |
| One etcd member, no network | Three or more members, a round trip for each commit | The same |
| One API server that serves only you | Several, each with its own watch cache, shared with everybody | Your share of the CPU is smaller, and the total is larger |
| No kubelets, no other controllers, no webhooks | Hundreds of watchers and several webhooks | A write costs more there |
| The identity of envtest's own client is in `system:masters` | A service account | envtest's client is exempt from priority and fairness. For this chapter the controller had a certificate with the name of a service account |
| Loopback, at most 0.1 ms | 0.2 to 2 ms inside a region (assumed) | One worker does fewer reconciles in a second |

What can be carried over: bytes and heap for each object, CPU for each event, numbers of requests and revisions for each change, and the *shape* of each curve. What cannot: any rate in requests per second. Do not copy a rate from this page into a sizing. Measure the time of one of your requests in your cluster and use the formulas.

## Memory

A controller's memory is almost entirely its cache. The cost is the number of objects times the size of one object *in Go*. Both factors are yours to choose.

### What one object costs

The test Pod is an ordinary one: two containers, 16 environment variables, three probes, two volumes, five labels, a status with five conditions. In its different forms:

| Form of the same Pod | Size |
|---|---|
| JSON, as `kubectl get -o json --show-managed-fields` shows it | 9.5 kB |
| Protocol Buffers (protobuf, a compact binary format), the form in which etcd stores it and a typed client receives it | 6.9 kB |
| Of this, `metadata.managedFields` | 4.3 kB |
| Only metadata (`PartialObjectMetadata`), protobuf | 4.8 kB |
| Live heap in the controller, typed, without `managedFields` | 12.8 kB |

The last line surprises most people. The protobuf form without `managedFields` has 2.7 kB, and the Go form is almost five times as large. Three things cause it:

- **Empty fields have a size in Go.** A `corev1.Pod` struct takes 1,248 bytes before it holds anything, a `Container` 416, a `Volume` 256, although only one of its thirty kinds of volume is set. The wire format omits what is empty.
- **Small values become separate allocations.** Every string has a header of 16 bytes and a block of its own. Every pointer field, such as a probe or a `*bool`, points to another block, rounded up to the allocator's next size class.
- **Maps are expensive when they are small.** Labels, annotations and each resource list are Go maps.

Then the slope. The controller process was started with 0, 2,500, 5,000 and 10,000 Pods in the API server, and its live heap was read after a forced garbage collection:

| Way to cache a Pod | Live heap for each Pod | Live heap with 10,000 Pods, MB |
|---|---|---|
| `unstructured.Unstructured` | 65 kB | 655 (655-655) |
| Unstructured, `managedFields` stripped | 30 kB | 302 (302-302) |
| Typed | 14.2 kB | 146 (146-146) |
| Typed, `managedFields` stripped | 12.8 kB | 132 (132-132) |
| Metadata only | 3.0 kB | 34.0 (34.0-34.0) |
| Typed, reduced to nine fields | 2.2 kB | 26.0 (26.0-26.0) |
| Metadata only, reduced | 1.2 kB | 15.8 (15.8-15.8) |
| Typed, with a selector for one Pod in ten | 1.4 kB for each Pod in the cluster | 17.8 (17.8-17.8) |

**The model is a straight line.** The empty process has 3.6 MB of live heap. A line through the values for 2,500 and 5,000 Pods predicted the value for 10,000 within 0.1 percent, in every row. So two measurements with your own objects are enough to calculate any cluster size:

```text
live heap = base + objects x (heap for each object)
```

**Never cache `Unstructured` if you can avoid it.** Each JSON object becomes a `map[string]any` with its own table, and each value is wrapped in an interface. It costs 4.6 times as much memory as the typed form, and the start took 5.6 s of CPU time instead of 1.0 s. If you know only the group and the kind at run time, use metadata only, and read the rest live.

### managedFields: an old rule that changed

"Strip `managedFields` and save half of your memory" is standard advice. The first version of this benchmark could not confirm it at all: stripping saved 2 percent, although `managedFields` were 62 percent of the bytes on the wire. The reason is in the source, and it is new.

In the `k8s.io/apimachinery` library v0.38, the type `FieldsV1` no longer holds bytes. It holds a `unique.Handle[string]` (`pkg/apis/meta/v1/fieldsv1_string.go`). Go's `unique` package keeps each different text **once for the whole process**, and every object with the same text points to the same copy. This is called **interning**. Up to v0.37 this variant existed only behind the build tag `fieldsv1string`. Now it is the default, and the tag `fieldsv1byte` brings the old one back for a while.

So the question is no longer how large `managedFields` are, but how many *different* texts there are:

| Entry in a Pod | Contains | Shared by |
|---|---|---|
| `kube-controller-manager`, 3,375 bytes | Names of the fields it set, and the UID of the owner in the key of the owner reference | All Pods of one ReplicaSet |
| `kubelet`, 765 bytes | Names of the status fields, and the Pod's own IP address as the key of `podIPs` | Nobody |

My loader had given every Pod the same address and the same owner. So 10,000 Pods shared two texts, which no cluster does. With one owner for every 50 Pods and one address for every Pod, the picture is this:

| Live heap for each Pod | With `managedFields` | Without | Saved by stripping |
|---|---|---|---|
| Typed, v0.38 default | 14.2 kB | 12.8 kB | 10 % |
| Typed, built with `-tags=fieldsv1byte`, as v0.37 and older behave | 17.4 kB | 12.8 kB | 26 % |
| Metadata only, v0.38 default | 3.0 kB | | |
| Metadata only, built with `-tags=fieldsv1byte` | 6.3 kB | | |
| Unstructured | 65 kB | 30 kB | 54 % |

**What to do:** strip them anyway. It is one line, `cache.TransformStripManagedFields()`, and for objects without siblings, such as custom resources that users write, every text can be different. But do not expect half. controller-runtime v0.25.3 itself names v0.37 in its `go.mod`. If your module does the same, you have the byte variant, and the second row is yours.

> [!info] The bytes still travel
> A transform runs in your process, after the bytes were sent and decoded. The network and the API server pay in full. An option that asks the server to leave `managedFields` out exists since v1.38 (KEP-5958). It is alpha and off, on the server (`ManagedFieldsOptOut`) and in client-go (`ManagedFieldsOptOutClient`).

### Smaller objects

There are four tools, from the cheapest to the most invasive.

**1. Ask for fewer objects.** A label selector or a list of namespaces in `cache.Options` goes to the API server, so the objects never arrive. The slope becomes the *matching* share: one Pod in ten cost one tenth. It also saves the most CPU, because nothing is sent or decoded. The trap is described in [[04 - Writing Controllers with controller-runtime]]: a filtered cache answers "not found" for objects that exist.

**2. Watch only metadata.** `builder.OnlyMetadata`, or a `metav1.PartialObjectMetadata` in your own reads. The API server sends the metadata of each object. This is enough to answer "whose child changed?".

**3. Keep only the fields that you read.** A transform function sees each object before it enters the cache:

```go
// Pod keeps the fields that the reconciler reads and drops all others.
func Pod(in any) (any, error) {
	pod, ok := in.(*corev1.Pod)
	if !ok {
		return in, nil // not a Pod, for example a tombstone
	}
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Namespace:         pod.Namespace,
			Name:              pod.Name,
			UID:               pod.UID,
			ResourceVersion:   pod.ResourceVersion,
			DeletionTimestamp: pod.DeletionTimestamp,
			Labels:            pod.Labels,
			OwnerReferences:   pod.OwnerReferences,
		},
		Spec:   corev1.PodSpec{NodeName: pod.Spec.NodeName},
		Status: corev1.PodStatus{Phase: pod.Status.Phase},
	}, nil
}
```

It builds a new object instead of setting fields to nil in the old one. Both work, but with this form a field that Kubernetes adds next year is dropped too. The test for it checks two properties. The function can run twice on the same object during a streaming list ([[01 - Controllers, Informers and the Reconciliation Loop]]), so the second run must change nothing. And anything that is not a Pod must pass, because a missed deletion arrives as a `DeletedFinalStateUnknown`.

> [!danger] Never write back an object that was reduced
> `Update` sends the whole object. If you read a reduced object from the cache, change a label and call `Update`, you ask the server to remove everything that the transform has dropped. For a Pod the server refuses, because most of the spec cannot be changed. For your own kind or a ConfigMap it obeys. Write with server-side apply or a patch that contains only your fields, or read the object live first.

**4. Do not cache at all.** See below.

Metadata only and a reduced typed object end at about the same memory. The difference is the CPU: a metadata watch has less to decode, about a third less CPU for each change (measured below). Choose metadata when labels and owners are enough, and a transform when you need one field of `spec` or `status`.

### The peak at the start

A process is killed for its *highest* memory, not for its average. The highest point of many controllers is the start, when the whole list arrives. How high it is depends on how the list travels.

- **LIST:** the answer is one body. client-go reads all of it, then decodes all of it, and only then hands the objects to the cache and its transform. For a moment the bytes and all *complete* objects exist together.
- **Streaming list:** the informer opens a watch with `sendInitialEvents=true`. Each object is decoded alone, transformed and stored. The rest is garbage at once.

The streaming list is stable in v1.38, and on the client side (`WatchListClient`) it can no longer be switched off. For this measurement, a wrapper told the reflector that its source does not support it, which brings LIST back. 10,000 Pods, resident memory (RSS) at its highest until the cache was full:

| Transform | Live heap afterwards, MB | Peak with streaming list, MB | Peak with LIST, MB |
|---|---|---|---|
| None | 146 (146-146) | 231 (221-236) | 294 (294-316) |
| Strip `managedFields` | 132 (132-132) | 217 (197-228) | 299 (293-315) |
| Nine fields | 26.0 (26.0-26.0) | 87.9 (85.0-89.6) | 308 (307-329) |

Read the last row twice. With LIST, the transform saves nothing at the start: the process needs 308 MB for a moment in order to keep 26 MB. **With LIST, the peak follows the full objects. With a stream, it follows what you keep.** This makes a transform worth much more than before.

When do you still get a LIST? The reflector falls back to it when the server refuses the streaming form. That happens with an old API server, or with one where the feature is off: the server gate `WatchList` was on by default in v1.32, off in v1.33 and on again from v1.34. Your own calls of `List` with `GetAPIReader()` are always one body. Page them with `client.Limit`.

> [!info] What the stream costs instead
> The stream needed 0.80 s of the controller's CPU for 10,000 Pods, and LIST needed 0.50 s. Probably this is because each object is an event with its own envelope (not measured). The time until the cache was full was the same, about half a second.

### Reads: from the cache, by index, or live

The cache is fast because it is close. It is not free, because every read makes a copy. This was measured with 10,000 Pods in one namespace, of which 50 belong to the application that the reconciler asks for:

| Read | Time, us | Memory allocated, kB |
|---|---|---|
| All Pods of the namespace, filtered in your own code | 123920 (120000-127884) | 112494 (112494-112494) |
| `client.MatchingLabels` | 2066 (2014-2126) | 893 (893-893) |
| The same with `client.UnsafeDisableDeepCopy` | 1487 (1408-2824) | 395 (395-395) |
| `client.MatchingFields` with an index | 398 (392-429) | 567 (567-567) |
| The same with `client.UnsafeDisableDeepCopy` | 29.9 (29.2-30.8) | 69.1 (69.1-69.1) |

- **Filtering in your own code is the most expensive mistake in this table.** 112 MB of garbage for one reconcile, because all 10,000 Pods are copied first. At 10 reconciles per second, one CPU is not enough.
- **A label selector copies only the matches, but it looks at every object.** The 2 ms become 20 ms with 100,000 Pods in the namespace.
- **An index looks only at the matches.** Its time does not depend on the size of the cluster. It costs a map entry for each object. How to register one is shown in [[04 - Writing Controllers with controller-runtime]].
- **Without the copy, you hold the cache's own object.** Changing it corrupts the cache for everybody. Use it only for read-only loops that a profile has shown to be hot.

**When is no cache better?** One read of one object, both ways:

| Read of one Pod | Time, us | CPU of the client, us | CPU of the API server, us | CPU of etcd, us |
|---|---|---|---|---|
| From the cache | 6.58 (6.56-6.64) | the same | 0 | 0 |
| From the API server (`APIReader`) | 748 (708-824) | 257 (250-273) | 563 (553-617) | 200 (190-213) |

The live read takes about 110 times as long, and three processes work for it. It is still less than a millisecond, plus the network in a real cluster. For one live read in a reconcile that takes 50 ms anyway, nobody will notice the difference.

`client.CacheOptions.DisableFor` switches the cache off for a type, and all reads of this type go to the API server. Compare the two bills:

```text
with a cache:     memory for every object of the type  +  CPU for every change of the type, by anybody
without a cache:  one request for each read
```

A controller that reads one ConfigMap in each reconcile does not need the other 10,000. A controller that reads Pods in each reconcile does. The dangerous case is a cache that nobody ordered: the first `Get` of a type through the default client starts an informer for *all* objects of this type. An example with its heap profile is in [[06 - Testing and Debugging Controllers]].

## Throughput

Throughput is the number of reconciles that finish in a second. Three limits compete for it, and the smallest one wins:

```text
rate = min( workers / time of one reconcile ,
            client QPS / requests of one reconcile ,
            CPU of the servers / CPU for one reconcile )
```

### Workers and the time of one reconcile

The test controller waits for 20 ms, as for an outside system, and then writes one status. There are 4,000 Sites to go through. Neither the client nor the queue has a limit:

| Workers | Predicted per second | Measured per second | Time of one status write, ms |
|---|---|---|---|
| 1 | 44 | 43.0 (42.8-43.2) | 2.55 (2.46-2.67) |
| 4 | 178 | 163 (161-166) | 3.91 (3.43-4.24) |
| 16 | 711 | 565 (479-585) | 7.71 (6.76-12.7) |
| 64 | not reached | 936 (871-1063) | 47.6 (39.6-52.4) |
| 128 | not reached | 1023 (955-1073) | 104 (96.2-111) |

The first formula with 22.5 ms for each reconcile is right for 1 worker and 9 percent too high for 4. For 16 it is wrong by a quarter, and the last column shows why: **the time of a reconcile is not a constant**. The write itself becomes slower when many of them arrive together.

Between 64 and 128 workers little is gained, 9 percent. The time of the write doubles instead. The same ceiling appears without any wait in the reconciler:

| Workers, no wait | Measured per second | Time of one status write, ms | CPU of API server for each write, ms | CPU of etcd, ms |
|---|---|---|---|---|
| 1 | 517 (500-550) | 1.81 (1.70-1.87) | 2.52 (2.10-2.67) | 0.32 (0.31-0.33) |
| 4 | 877 (710-950) | 4.42 (4.08-5.50) | 2.07 (1.82-2.12) | 0.22 (0.21-0.23) |
| 16 | 1002 (909-1019) | 15.8 (15.5-17.4) | 1.94 (1.81-2.03) | 0.17 (0.17-0.18) |
| 64 | 1017 (965-1043) | 62.5 (61.1-65.5) | 1.82 (1.78-1.91) | 0.17 (0.16-0.17) |

The third formula explains the ceiling. One write costs the two servers 1.82 + 0.17 = 1.99 ms of CPU, and they had two CPUs: 2 / 0.00199 = 1,005 per second. I had predicted 2,500 to 3,000, because I had guessed the cost of a write. Your API server has more CPUs, so your ceiling is higher. It also serves everybody else, so your *share* may be lower.

**Little's law** connects the columns: the number of requests in flight is the rate times the time of each. For 64 workers, 1,017 x 0.0625 s = 64. All workers are always waiting for the server. From that point on, a new worker only makes the queue in front of the server longer. This gives a rule that needs no model:

> [!tip] When to stop adding workers
> Double the workers. If the rate rises and the time of a request stays the same, the workers were the limit. If the time of a request doubles and the rate stays the same, the workers are not the limit any more, and you should go back.

**For normal operation** you need far fewer workers than for the start. The number of busy workers is the arrival rate times the time of one reconcile. The next section shows how much room to leave.

### How long a change waits in the queue

A controller can keep up on average and still react slowly. Changes come at random times, so sometimes several come together. For random arrivals and a constant time *t* for each reconcile, queueing theory gives the average wait for one worker, which is busy for the share *b* of the time:

```text
average wait = t x b / (2 x (1 - b))
```

The queue of controller-runtime was fed at random times, with reconciles that only sleep for 10 ms. The busy share was measured, not assumed:

| Workers | Busy, measured | Average wait in units of *t*, measured | Model | 99 of 100 keys wait less than |
|---|---|---|---|---|
| 1 | 0.55 (0.53-0.56) | 0.57 (0.53-0.71) | 0.60 (0.56-0.65) | 3.59 (3.40-5.04) |
| 1 | 0.76 (0.73-0.76) | 1.57 (1.46-1.70) | 1.55 (1.35-1.56) | 8.33 (7.43-9.24) |
| 1 | 0.86 (0.84-0.89) | 2.79 (2.67-3.93) | 2.97 (2.65-4.17) | 14.1 (10.2-15.0) |
| 1 | 0.98 (0.96-0.98) | 13.3 (7.54-23.8) | 25.1 (12.1-29.9) | 47.8 (24.0-66.2) |
| 4 | 0.53 (0.53-0.54) | 0.06 (0.06-0.06) | 0.06 (0.05-0.06) | 0.80 (0.71-0.80) |
| 4 | 0.76 (0.75-0.76) | 0.28 (0.26-0.30) | 0.27 (0.25-0.27) | 2.11 (1.81-2.41) |
| 4 | 0.86 (0.86-0.87) | 0.69 (0.57-0.72) | 0.63 (0.61-0.70) | 3.36 (3.29-4.21) |
| 4 | 0.97 (0.96-0.97) | 2.74 (2.45-3.65) | 3.45 (2.73-4.32) | 11.6 (8.70-14.3) |

The model for several workers is the same idea with one more factor, the chance that all of them are busy (half of the Erlang C result, a known approximation; `queue/model.go` in my code). It fits up to 86 percent within the spread. At 98 percent it is wrong by almost a factor of two, because the formula describes a queue that has run for ever, and a run of a few seconds never gets there.

Two things matter for you:

- **The wait explodes near full load.** From 55 to 86 percent, the average wait of one worker grows from half a reconcile to three. At 98 percent it is 13 and still growing. With one worker, one key in a hundred waits about four to six times as long as the average.
- **Several workers help more than the arithmetic suggests.** At the same busy share of 86 percent, 4 workers wait 0.69 *t* and one worker 2.79 *t*. A slow key blocks one of four, not the only one. So even a controller with little work should have more than one worker.

**Rule of thumb:** keep the workers busy for at most 70 percent of the time at your normal peak. Check it with `controller_runtime_active_workers / controller_runtime_max_concurrent_reconciles`. To test it, compare `workqueue_queue_duration_seconds` with the time of a reconcile.

> [!example] The second benchmark that misled me
> The first version of this program did not measure the busy share. It fed the queue for "95 percent" and compared the result with the formula for 95 percent, which is 9.5 *t*. It measured 109 *t* (67 to 158). The queue was innocent. `time.Sleep(10 * time.Millisecond)` sleeps a little longer than 10 ms, and the bookkeeping around it takes time as well. A few percent more turned 95 into 100, and at 100 percent the queue grows for as long as the test runs. The result was the length of the test, not a property of the queue. The nearer you are to a limit, the more exactly you must know where you are.

### The client's own limiter

client-go can limit its own requests with a token bucket: `Burst` tokens at once, and `QPS` new ones per second ([[02 - Programming Against the API - client-go and Friends]]). The defaults differ by the way you get your configuration:

| Source of the `rest.Config` | QPS and burst |
|---|---|
| client-go, both fields left at 0 | 5 and 10 (`DefaultQPS` and `DefaultBurst` in `rest/config.go`) |
| `ctrl.GetConfig` of controller-runtime v0.25.3 | QPS -1, so no limiter (`pkg/client/config/config.go`) |
| Default of kube-controller-manager | 20 and 30 for each client ([[08 - Scale Limits and Performance]]) |
| envtest | 1,000 and 2,000 (`pkg/envtest/server.go`) |

The last line is a trap for benchmarks. A test that sends fewer than 2,000 requests never meets this limiter, and one that sends more does.

With 20 and 30, the number of workers stops to matter:

| Workers | QPS, burst | Predicted per second | Measured per second | Wait in the limiter for each write, ms |
|---|---|---|---|---|
| 16 | 20, 30 | (30 + 6 x 20) / 6 = 25 | 25.3 (25.3-26.4) | 565 (541-565) |
| 64 | 20, 30 | 25 | 25.3 (25.3-35.7) | 1786 (1253-1788) |
| 64 | 200, 200 | 233 | 235 (235-238) | 236 (230-238) |

More workers only wait longer. All of them count as active, the queue grows, and the CPU is idle. This looks exactly like a slow server. The section on priority and fairness shows how to tell them apart.

**Which value is right?** In v1.38 the server can protect itself, so the default of controller-runtime is reasonable. A client limit is still useful as a circuit breaker against your own bugs: a hot loop on one object ran at about 590 writes per second in these tests, and `QPS: 50` would have cut it to 50. If you set a limit, calculate it from the start: objects x requests for each / the time in which you want to be done.

### Many keys that fail

There are two delays for a key that failed. The per-key delay starts at 5 ms and doubles. The shared bucket of client-go lets 10 retries per second pass, after 100 free ones. The priority queue of controller-runtime has only the first one ([[04 - Writing Controllers with controller-runtime]]). Suppose an outside system is down, and 1,000 keys fail each time:

| Limiter | Attempts in the first second | Attempts in 30 s |
|---|---|---|
| Per key only (priority queue, default) | 8000 (8000-8000) | 13000 (13000-13000) |
| Per key and shared bucket (client-go default) | 1109 (1109-1109) | 1399 (1399-1399) |

The first row was predicted exactly and the second within one attempt, because this is pure arithmetic. A key is tried at 5 ms x (2^n - 1), so 8 times in the first second and 13 times in 30 s, and 1,000 keys do that together. With the shared bucket, there are 1,000 first attempts, then 100 free retries and 10 for each second.

Neither is right for everybody. Without the bucket, a broken outside system receives 8,000 calls in the first second, limited only by your workers. With it, the system can be healthy again after one second, and the last of the 1,000 keys still waits a minute and a half for its turn. If all your keys depend on *one* outside system, a limiter around the calls to that system is better than both ([[05 - Advanced Controller Design]]).

### The start: a storm that you cause yourself

After every start, all objects are in the queue once. This has two costs: the CPU for looking at everything, and the time in which a real change has to wait.

**The CPU is small if nothing is to do.** For 5,000 Sites of 3 kB, filling the cache cost 106 us (microseconds) of CPU for each Site. Reconciling each of them once, with a cached read and a comparison, added 22 us. So a no-op pass over 100,000 objects costs about two seconds of CPU. What makes a start expensive is one *request* for each object. 100,000 status writes at 1,000 per second are 100 seconds in which the API server does little else.

**The waiting time is solved by priorities.** 2,000 Sites, 10 ms for each, 4 workers: the pass takes 5 s. During it, 15 Sites were changed:

| Queue | Median time until a change was handled, s | Longest, s | Whole pass, s |
|---|---|---|---|
| Priority queue (default) | 0.01 (0.01-0.01) | 0.01 (0.01-0.02) | 5.22 (5.20-5.24) |
| client-go queue | 2.11 (1.29-2.96) | 4.71 (4.22-4.79) | 5.22 (5.21-5.26) |

The pass takes the same time. Only the order differs: objects of the initial list have the priority -100, real changes have 0. This needs no code from you. But a key loses this advantage in one case that is described under failover: a change made while *no* controller was running is part of the next initial list.

**Resync and periodic requeue** are the same storm on a timer. A resync hands every cached object to your handlers again. controller-runtime does it every 10 hours. If somebody sets `SyncPeriod` to one minute "to be safe", 100,000 objects give 1,667 reconciles per second for ever. If each sends one request, that alone is more than the API server of this test could do. `RequeueAfter` has the same arithmetic: objects / period = rate. Add a random part to the period, or all objects of one start come back together:

```text
100,000 objects, RequeueAfter 5 min:  333 per second
100,000 objects, RequeueAfter 1 h:     28 per second
```

## Write amplification

**Write amplification** is the number of writes that follow from one real change. Your controller pays for a write once. Everybody else pays as well: etcd stores it, the API server sends it to every watcher, and every watcher decodes it.

### How many writes one change causes

The spec of one Site was changed 20 times, once every 100 ms. The table counts what followed from one change. A **revision** is one committed write in etcd, and the change itself is the first:

| Controller | Reconciles | Status writes | Revisions |
|---|---|---|---|
| None | | | 1.00 (1.00-1.00) |
| Writes the status every time, same content | 2.00 (2.00-2.00) | 2.00 (2.00-2.00) | 2.00 (2.00-2.15) |
| Compares first | 2.00 (2.00-2.00) | 1.00 (1.00-1.00) | 2.00 (2.00-2.15) |
| Compares first, `GenerationChangedPredicate` | 1.00 (1.00-1.00) | 1.00 (1.00-1.00) | 2.00 (2.00-2.00) |
| Writes a time stamp, `GenerationChangedPredicate` | 1.00 (1.00-1.00) | 1.00 (1.00-1.00) | 2.00 (2.00-2.00) |
| **Writes a time stamp, no predicate** | **59.7 (58.9-60.4)** | **58.7 (57.9-59.4)** | **59.6 (59.0-60.5)** |

Four lessons:

- **A write without a change costs less than you may think, but it is not free.** The API server compares the new object with the stored one. If they are equal, it answers 200 and writes nothing to etcd, so nobody is woken (second row: two writes, but only one new revision). You still pay for the request, and the server for decoding, admission and comparing.
- **Every status write wakes its own author.** That is the second reconcile in rows two and three. A predicate on the generation removes it, because status writes do not change `metadata.generation`. The price is that you do not see foreign changes of labels, annotations and status either.
- **A value that is different each time makes a loop.** The last row has no error in its log. It ran as fast as the API server answered, 590 times per second for *one* object, for as long as the process lived. The table would show 590 instead of 59.7 if the changes had come once per second. The usual sources are a time stamp, a counter, a random name, and a list built from a Go map, whose order is random.
- **The predicate hides the loop. It does not repair it.** In the row above, everything looks healthy. But each resync and each restart still writes every object once. "Last checked at" belongs in a metric, not in a status.

In the loop, 20 writes were answered with 409 Conflict, one for each change of the spec. A conflict is not only an error. It is a wasted request and a repeated reconcile. If conflicts are common, two writers share an object, or the reconciler works with an old copy.

### What one write costs everybody else

The number of watchers is not visible to you when you write. So this series wrote to one small and one large object, always one changed time stamp in the status, while other clients watched:

| Watchers | Small object (1.5 kB as an event): CPU of the API server for each write, ms | Sent for each write, kB | Large object (23 kB): CPU, ms | Sent, kB |
|---|---|---|---|---|
| 0 | 2.43 (2.38-2.60) | 0 | 8.13 (8.02-8.85) | 0 |
| 50 | 3.00 (2.70-3.12) | 73.2 (73.2-73.2) | 9.55 (9.05-9.88) | 1169 (1169-1169) |
| 100 | 3.90 (3.67-3.90) | 146 (146-146) | 10.5 (10.2-10.9) | 2339 (2339-2339) |
| 200 | 5.37 (5.02-5.93) | 293 (293-293) | 13.3 (12.7-13.6) | 4678 (4678-4678) |

Both are straight lines, `CPU = base + watchers x cost of one`:

- **One more watcher costs little CPU:** about 15 us for the small object and 26 us for the large one. The object is 16 times as large, but the cost is not even twice as high, because the API server encodes an event once and sends the same bytes to all. Most of the cost is the delivery itself.
- **The bytes are the real price.** 200 watchers of a 23 kB object receive 4.7 MB for one changed time stamp. A watch always sends the whole object, however small the change was.
- **The base depends on the size.** 8.1 ms against 2.4 ms, before anybody watches: the object is decoded, patched, validated and encoded again.
- **etcd does not see the watchers.** Its CPU stayed at about 0.5 ms. The API server watches etcd once and distributes from its own cache ([[03 - Storage, Resource Versions and the Watch Cache]]).

**The consequence for your design:** put things that change often and things that are large into different objects. A Lease exists for exactly this reason: it moved the heartbeat of a node out of the large Node object. If 200 agents need one number that changes every second, it does not belong next to 20 kB of configuration.

### What one write costs etcd

etcd never changes an object in place. Each write stores a complete new version, and the old one stays until the next compaction, usually 5 to 10 minutes ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]). So the price of a write is the size of the *whole object*, not of the change. 4,000 writes of one time stamp gave this:

| Object | Growth of etcd's file for each write, kB | CPU of etcd for each write, ms |
|---|---|---|
| Small (1.5 kB as an event) | 1.27 (0.00-2.19) | 0.30 (0.30-0.34) |
| Large (23 kB) | 26.0 (26.0-26.1) | 0.44 (0.41-0.46) |

The large object behaves as predicted: a little more than its own size for each write. The small one has a strange range, down to zero. The reason is compaction. It frees pages *inside* the file, and later writes fill them, so the file does not grow. The first round, with a fresh file, shows the full price of 2.19 kB. An average over the five runs would have hidden this.

### Events

An Event is an object too. `Eventf` for each reconcile doubles your writes. client-go combines equal Events into one object with a counter ([[03 - Events, Audit Logs and Tracing]]), but a text that differs each time defeats this. An Event is for something that a person should know. The test is simple. If the same Event would be correct for every reconcile, it should be a metric.

## Priority and fairness, seen from your controller

The API server has its own queue in front of its workers, [[04 - API Priority and Fairness]]. What does your controller see of it?

**Where you land.** A controller with a service account in any namespace except `kube-system` matches the FlowSchema `service-accounts` and lands in the priority level `workload-low`. This was checked here: with no FlowSchema of its own, all requests of the test controller were counted there. It shares this level with every other service account in the cluster, and each account is one flow. A program that uses a kubeadm `admin.conf` lands in `global-default` instead, so a test from your laptop is not in the same queue as the deployed controller.

**What throttling looks like.** The same work, 64 workers that write one status each, ran in four ways. For the last two, the controller got a priority level of its own with one share. That is ceil(600 x 1 / 246) = 3 seats, and it could not borrow:

| Variant | Writes per second | Wait in the client's limiter, ms | Time of a PUT seen by the client, ms | Wait in the server's queue, ms | Answers 429 |
|---|---|---|---|---|---|
| No limit | 1065 (997-1178) | 0 | 59.7 (53.9-63.6) | not collected | 0 |
| Client: QPS 100, burst 100 | 113 (113-113) | 535 (532-536) | 542 (541-543) | not collected | 0 |
| Server: 3 seats, long queue | 929 (830-941) | 0 | 68.3 (67.2-76.1) | 62.7 (61.7-69.9) | 0 |
| Server: 3 seats, a queue for 10 requests | 883 (565-902) | 0 | 14.5 (14.3-93.1) | 8.42 (7.77-8.69) | 51.0 (51.0-161) |

Look at the second row. The client says that a PUT takes 542 ms. The server needed 7 ms. **`rest_client_request_duration_seconds` includes the time in the client's own limiter**, so it blames the server for a wait that never left your process. Only the second metric, `rest_client_rate_limiter_duration_seconds`, shows the truth. Both must be registered first. The log is no help here either: client-go reports a wait at the default level only from one second on, and 535 ms is less.

| | Throttled by yourself | Queued by the server | Rejected by the server |
|---|---|---|---|
| `rest_client_rate_limiter_duration_seconds` | High | 0 | 0 |
| `rest_client_requests_total{code="429"}` | 0 | 0 | Rises |
| `apiserver_flowcontrol_request_wait_duration_seconds` | 0 | High | Low, only accepted requests wait long |
| `apiserver_flowcontrol_rejected_requests_total` | 0 | 0 | Rises |
| Log of the client | `Waited before sending request`, with the reason `client-side throttling, not priority and fairness`, above 1 s | Nothing | Only at `-v=4` |
| Errors in the reconciler | None | None | None, until ten retries have failed |

**The third row is a lesson about seats.** Three seats sound like a disaster, and they cost 13 percent. A seat is occupied only while a request is *executed*. Three requests at a time were enough to keep the two CPUs of this API server busy. The waiting moved from the CPU's queue into the server's queue, and the total hardly changed. In a real cluster, the seat is also held during the wait for etcd's disk and for webhooks, so there three seats are much less.

**The fourth row looks harmless and is the worst.** My prediction was "less than a third of the rate". Instead, the rate was nearly normal, and the time of a PUT was the *best* of all. The reason: 64 workers sent at once, 3 requests were executed, 10 waited, and 51 were rejected. client-go does not return an error for that. It waits for the time in the `Retry-After` header and tries again, *inside your worker*. In the typical run, 51 of the 64 workers were asleep, and the 13 others did all the work with short queues.

The 51 keys were still not done when the run ended after 8 seconds. The API server doubles `Retry-After` while it keeps rejecting, from 1 up to 32 seconds (`dropped_requests_tracker.go`), and the rejections of earlier runs had probably raised it already. (This is read from the source. I did not record the header.) No error was counted, no log line was written at the default level, and the average latency was excellent. Only two things show the problem: the count of 429, and `workqueue_longest_running_processor_seconds`.

**What to do when it is the server:**

1. **Send less.** Look for writes that change nothing, live reads in a loop, and lists. A list counts as up to 10 seats from the cache, and more from etcd.
2. **Lower your number of workers.** Requests that wait in the server's queue instead of yours do not get faster. In your own queue, priorities work and equal keys merge. In the server's queue they do not.
3. **Then ask for a level of your own**, if your controller is really important. The administrator decides that, because the seats are taken from others. How to write the two objects is shown in the chapter on priority and fairness.

## The Go runtime

Your process shares its CPU between three jobs: decoding events, your own code, and the garbage collector. The first is often the largest, and nobody plans for it.

### What an event costs

500 times per second, the status of one of 500 Pods was changed. The controller only cached the Pods and reconciled nothing:

| What the controller caches | Its CPU for one change of a Pod, us |
|---|---|
| Pods, typed | 248 (230-250) |
| Pods, typed, reduced to nine fields | 258 (232-262) |
| Pods, metadata only | 160 (155-160) |
| Pods, `Unstructured` | 772 (762-780) |
| Pods, typed, selector for one in ten | 55.0 (52.5-57.5) |

- **A transform does not save CPU.** The object is decoded completely before the transform sees it.
- **Metadata only saves a third,** and `Unstructured` costs three times as much as the typed form.
- **A selector is the only real saving,** because events that do not arrive cost nothing. In the last row, the CPU is divided by *all* changes, also those that the controller did not receive.

At 500 changes per second, the typed cache needs 0.12 CPUs without a single reconcile. A large cluster with many Jobs can produce such a rate. This is a cost that no profile of your `Reconcile` function will show.

I had predicted 95 us for the typed row, the cost of one object in the initial list. It was 2.6 times as much. So I measured the cost of an event at several rates, and recorded the clock of the CPUs as well:

| Changes per second | CPU for each, us | Average clock of the two CPUs, GHz | Million clock cycles for each |
|---|---|---|---|
| 50 | 500 (500-533) | 1.43 (1.41-1.56) | 0.75 (0.71-0.78) |
| 200 | 417 (392-433) | 2.02 (1.92-2.14) | 0.84 (0.79-0.91) |
| 500 | 253 (250-253) | 2.42 (2.39-2.46) | 0.61 (0.60-0.61) |
| 700 | 210 (202-214) | 2.35 (2.29-2.39) | 0.49 (0.48-0.50) |

**The same event costs 500 us in a quiet cluster and 210 us in a busy one.** A good part of the difference is not your program. The CPU runs slowly when it has little to do, and "CPU seconds" become longer. Counted in clock cycles, the factor shrinks from 2.4 to 1.5. The rest is probably the wake-up of the process for each single event, which many events share when they arrive together. I did not test this explanation.

For your sizing this means: a CPU cost that was measured at a low rate is too high for a high rate. That is the safe direction. The opposite, to measure at full speed and to calculate for a quiet cluster, gives a request that is too small.

### The collector: CPU against memory

Go's garbage collector does not free memory at once. It lets garbage grow until the heap reaches a target, then it looks at everything that is alive and reuses the rest. The Go documentation gives the formula:

```text
target heap = live heap + (live heap + GC roots) x GOGC / 100
```

**GC roots** are the stacks and global variables, usually small. `GOGC` is 100 by default, so the heap may double before the next collection. The work of one collection grows with the *live* heap, not with the garbage. So a controller with a large cache pays for its whole cache each time, and how often it pays depends on how fast it makes garbage and how much room it has:

```text
collections per second = garbage per second / room for garbage
```

`GOMEMLIMIT` is a second rule. It is a soft limit for all memory that the Go runtime manages. When the total comes near it, the collector runs earlier than `GOGC` says. It is soft, because the runtime prefers to go beyond it rather than to stop your program: a collection may take at most about half of the CPU that the program could use.

To see both, the controller held 10,000 typed Pods and also listed 50 of them from its cache 200 times per second. Each list is a deep copy, so this makes garbage:

| Setting | Collections per second | CPU of the collector, in CPUs | CPU of the whole process, in CPUs | Highest RSS, MB |
|---|---|---|---|---|
| `GOGC=200` | 0.47 (0.40-0.47) | 0.03 (0.03-0.03) | 0.17 (0.17-0.17) | 494 (493-495) |
| `GOGC=100` (default) | 0.87 (0.87-0.87) | 0.06 (0.06-0.07) | 0.20 (0.20-0.20) | 341 (339-343) |
| `GOGC=50` | 1.80 (1.80-1.80) | 0.13 (0.12-0.13) | 0.27 (0.27-0.27) | 265 (264-267) |
| `GOMEMLIMIT=300MiB` (315 MB) | 1.00 (1.00-1.07) | 0.07 (0.07-0.07) | 0.21 (0.21-0.21) | 321 (319-321) |
| `GOMEMLIMIT=220MiB` (231 MB) | 2.67 (2.60-2.73) | 0.20 (0.18-0.20) | 0.33 (0.33-0.34) | 245 (242-248) |
| `GOMEMLIMIT=190MiB` (199 MB) | 6.13 (5.93-6.40) | 0.42 (0.41-0.45) | 0.59 (0.56-0.61) | 217 (214-223) |
| `GOMEMLIMIT=170MiB` (178 MB) | 19.1 (17.5-19.9) | 1.37 (1.33-1.40) | 1.62 (1.56-1.66) | 202 (202-203) |
| `GOMEMLIMIT=150MiB` (157 MB) | 23.6 (22.3-23.9) | 1.66 (1.64-1.66) | 1.93 (1.92-1.94) | 205 (203-205) |

The live heap was 148 MB in every row. The first three rows follow the formula: half of `GOGC` means twice the collections and twice the CPU for them. I had predicted 330, 250 and 470 MB for the peaks and was about 5 percent too low.

The rows with `GOMEMLIMIT` show a curve that everybody should know who sets this variable:

- **Far above the live heap, it does nothing** except to cut the highest peaks. This is what you want.
- **Close to the live heap, the CPU explodes.** From 220 to 170 MiB, you save 43 MB and pay with seven times the CPU for the collector. The room for garbage shrinks towards zero, and it stands in the denominator.
- **Below what is needed, the limit is not kept.** With 157 MB allowed, the process used 205, and it used both of its CPUs. This is the worst place to be. The controller is alive, probably even passes its health check, and does almost nothing but collect.
- **RSS is always more than `GOMEMLIMIT`,** by 6 to 24 MB in the rows where the limit was kept or nearly kept. The limit covers the memory that the Go runtime manages, but not the program file itself, which is mapped into memory too.

> [!info] "At most half of the CPU", and yet 1.66 of 2
> In the last row the collector used 86 percent of the process's CPU time, and 83 percent of the two CPUs, although the runtime limits itself to half. Both are true. The limit does not count CPU time that your program leaves idle, and the collector takes that as well (`runtime/mgclimit.go`). The metric `go_cpu_classes_gc_mark_idle_cpu_seconds_total` is this part. Subtract it before you call a collector expensive. (Derived from the source. My program recorded only the sum.) But your node, your CPU limit and your bill see the whole sum.

### Memory limits: what is killed, and what survives

GOMEMLIMIT does not know the container's limit. The Go runtime reads the CPU limit of its container, but not the memory limit. If you do not set the variable, the collector lets the heap double, and the kernel ends the process at the limit. The same controller was started under real limits of the kernel (a cgroup without swap), five times each:

| Memory limit | Without `GOMEMLIMIT` | With `GOMEMLIMIT` at 90 percent | CPU used in about 15 s, with `GOMEMLIMIT`, s |
|---|---|---|---|
| 160 MiB (168 MB) | Killed at the start, 5 of 5 | Killed at the start, 5 of 5 | |
| 180 MiB (189 MB) | Killed at the start, 4 of 5, later, 1 of 5 | Survived, 5 of 5 | 30.5 (30.4-30.8) |
| 200 MiB (210 MB) | Killed later, 5 of 5 | Survived, 5 of 5 | 14.3 (13.9-14.9) |
| 240 MiB (252 MB) | Killed later, 5 of 5 | Survived, 5 of 5 | 6.29 (6.11-6.30) |
| 280 MiB (294 MB) | Killed later, 5 of 5 | Survived, 5 of 5 | 4.68 (4.66-4.73) |

**Without the variable, a limit of almost twice the live heap was not enough.** The controller with 148 MB of live heap was killed even at 294 MB. From 200 MiB on it always survived the start, and died seconds later from ordinary garbage. In a cluster you would see a controller that restarts again and again, and each restart begins with a new storm.

**With the variable, 180 MiB "work", but look at the last column.** 30 s of CPU in 15 s means that both CPUs were busy all the time. That is not a cure, it only changes the symptom. At 280 MiB the same work needed a sixth of it.

**So both rules belong together:** a limit of about twice the live heap plus the base of the process, *and* `GOMEMLIMIT` at about 90 percent of the limit. The variable is the safety net for peaks. It is not a way to save memory.

### CPU limits and GOMAXPROCS

`GOMAXPROCS` is the number of threads that run Go code at the same time. Since Go 1.25 its default respects the CPU limit of the container: the limit is rounded up, but the value is never below 2 if the machine has two CPUs. The runtime checks it again up to once per second. A module whose `go.mod` names Go 1.24 or older keeps the old behaviour, which is the number of CPUs of the *node*.

A CPU limit is enforced in periods of 100 ms ([[08 - Resource Requests, Limits and Quality of Service]]). With a limit of 1 CPU and 8 running threads, the 100 ms are used up after 12.5 ms, and the process stands still for the rest of the period. The start of the same controller:

| CPU limit | `GOMAXPROCS` | Time until 10,000 Pods are cached, s | CPU used, s | Periods in which it was stopped |
|---|---|---|---|---|
| 0.5 | 2 (default) | 1.70 (1.50-1.80) | 0.82 (0.76-0.86) | 16.0 (14.0-16.0) |
| 0.5 | 8 (as before Go 1.25) | 2.40 (2.30-2.50) | 1.18 (1.13-1.25) | 23.0 (22.0-25.0) |
| 1 | 2 | 0.80 (0.70-0.90) | 0.79 (0.73-0.87) | 7.00 (6.00-8.00) |
| 1 | 8 | 1.20 (1.10-1.30) | 1.22 (1.12-1.25) | 12.0 (11.0-12.0) |
| 2 | 2 | 0.50 (0.50-0.60) | 0.78 (0.77-0.89) | 0.00 (0.00-2.00) |
| 2 | 8 | 0.60 (0.50-0.80) | 1.23 (1.13-1.24) | 6.00 (5.00-6.00) |

- **The new default helps in two ways.** The start is about a third faster at a limit of 0.5 and 1. And it needs a third less CPU in total, probably because eight threads that share one CPU disturb each other (not measured). Check the `go` line in your `go.mod`: this improvement depends on it, not only on the version of the compiler.
- **With a small limit, the start is simple arithmetic:** CPU needed / CPU limit. 0.82 s / 0.5 = 1.6 s, and 1.7 s were measured. A controller that needs 20 s of CPU for its start needs 40 s with a limit of 0.5, and nothing in its log says why.
- **The CPU limit does not lower the memory peak.** It was between 211 and 249 MB in all runs.

**Rule of thumb:** give a controller a CPU request from its steady state and no CPU limit, unless your platform demands one. The start needs many times the steady CPU, and a limit makes exactly this phase longer. To test it, delete the Pod of the controller and measure the time until the queue is empty, once with the limit and once without.

### Profiles

Where the CPU and the heap go is a question for `pprof`, and [[06 - Testing and Debugging Controllers]] shows how to read the output. For questions of size, look for these names:

| In the profile | Meaning | Section of this chapter |
|---|---|---|
| `runtime.gcBgMarkWorker` high in the CPU profile | The collector looks at your cache again and again | The collector |
| `Unmarshal` of a type in the CPU profile | Events or live reads of this type | What an event costs |
| `DeepCopy` in the CPU or allocation profile | Reads from the cache, usually a `List` that is too wide | Reads |
| `Unmarshal` of a type in the heap profile | The cache holds this type | Memory |

## Failover and sharding

### The gap when the leader changes

Only one replica works. When it goes away, the others need three steps, and each has its own cure:

```text
gap = time until the Lease is free + time to fill the cache + time to work through the queue
```

The first part comes from the Lease and is derived in [[02 - Leader Election and Leases]]: 13 to 23.8 s after a crash with the default times, and at most 4.4 s if the old leader releases the Lease. The second and third part grow with your cluster. This was measured with 2,000 Sites, 10 ms for each reconcile and 4 workers, so one whole pass needs 5 s. Five Sites were changed directly after the old leader had stopped:

| How the old leader ends | First reconcile after, s | The five edits are handled after, s | All objects seen after, s |
|---|---|---|---|
| Crash (SIGKILL) | 18.3 (15.2-20.4) | 21.3 (17.6-22.4) | 23.5 (20.4-25.6) |
| Crash, `EnableWarmup` on the standby | 17.3 (15.6-19.9) | 17.3 (15.6-19.9) | 22.6 (20.8-25.2) |
| Clean stop, Lease not released | 15.9 (15.8-18.6) | 19.0 (17.6-21.4) | 21.2 (21.0-23.8) |
| Clean stop, Lease released | 2.13 (1.61-3.77) | 4.72 (3.76-6.05) | 7.34 (6.86-8.99) |
| Clean stop, released, `EnableWarmup` | 1.53 (0.05-2.29) | 1.52 (0.04-2.28) | 6.77 (5.27-7.52) |

- **A clean stop without a release is as slow as a crash.** This is the default of controller-runtime. `LeaderElectionReleaseOnCancel` changes it. Every rollout of your controller uses this path, a crash is rare.
- **A cold standby hides real changes in the storm.** Its controller connects to its informers only after it has won. The edits of the gap are then part of its initial list, with the low priority of all other objects. Within each run, they waited 2.1 to 2.5 s longer than the first reconcile (medians), which is about half of the pass. With a pass of ten minutes it would be five minutes. (An index does not help here. `IndexField` starts the informer of its type before the election, so the cache is warm, but the event handlers still get the whole list after the win, with low priority. Derived from `pkg/cache/informer_cache.go` and `pkg/manager/internal.go`, not measured.)
- **A warm standby has seen the edits as ordinary changes.** With `EnableWarmup`, the informers and the queue run before the Lease is won. The initial list waits with low priority, the edits with normal priority. So they are the first keys that the new leader handles.
- **The price of the warm standby** is a second full cache in memory and a second watch stream, all the time. The option is beta in v0.25.3 and off by default.

With a large cluster, a cold standby also has to fill its cache before its first reconcile. With 2,000 objects this part is too small to see in the first column. The last column is the pass, and only more workers or a faster reconcile shorten it.

### Sharding is the last step

Leader election gives you a spare, not more power. If one process is not enough, you divide the objects between several, which is called **sharding**. How to do it safely is the subject of [[05 - Advanced Controller Design]]. Here is only the question *when*. Sharding helps against exactly two of the limits: the memory of one process, and its CPU for decoding. It does nothing against a slow API server, a small priority level or a slow outside system, because all shards share them.

Go through this list first. Every step before the last one is cheaper than running shards:

1. Stop writes that change nothing.
2. Cache fewer objects, then smaller ones.
3. Find the number of workers at which the rate stops to rise.
4. Give the process more memory and CPU. One process with 4 GiB is easier to operate than four with 1 GiB.
5. Split by *kind*: two controllers with different caches in two Deployments.
6. Shard.

## Worked examples

> [!info] How these examples were built
> Example 1 was calculated first and then run in envtest, with the versions from "What was run". Examples 2 and 3 are calculations with assumed clusters. They use the costs measured in this chapter. Nothing ran on a real cluster.

### Example 1: from a model to requests and limits

A controller manages `Site` objects and needs to know on which nodes their Pods run. The cluster has 100,000 Pods, of which 60,000 carry the controller's label, and 20,000 Sites. One reconcile waits 20 ms for an outside system.

**Step 1: choose what to cache.** Pods with a label selector and a transform to nine fields, Sites without `managedFields`.

**Step 2: measure two points for each kind.** From the memory section, a reduced Pod costs 2.24 kB. The same measurement with 2,500 and 5,000 Sites gave 17.5 and 31.4 MB of live heap, so 5.6 kB for each. The base is 3.6 MB.

**Step 3: calculate.**

```text
live heap     = 3.6 MB + 60,000 x 2.24 kB + 20,000 x 5.6 kB   = 250 MB
highest point = 2 x live heap + 36 MB for the process          = 536 MB
CPU to start  = 80,000 objects x 80 to 100 us                  = 6 to 8 s
first pass    = 20,000 x 20.5 ms / workers                     = 41 s with 10 workers
steady CPU    = 100 changes per second x 0.35 ms               = 0.04 CPUs
```

The 36 MB are the difference between the peak and twice the live heap in the start-up table (87.9 - 2 x 26.0). The 100 changes per second are an assumption. In your cluster, the watch metrics of the API server show the number.

**Step 4: test the model on a small scale.** A quarter of this fits on the test machine: 25,000 Pods, of which 15,000 match, and 5,000 Sites. The same formulas gave the predictions, before the run:

| Quantity | Predicted | Measured without limits | With 160 MiB and `GOMEMLIMIT=144MiB` |
|---|---|---|---|
| Live heap, MB | 65 | 66.7 (66.7-66.8) | 66.8 (66.7-66.8) |
| Highest RSS, MB | 166 | **185 (182-195)** | 175 (175-176) |
| First pass with 10 workers, s | 10.3 | 10.3 (10.3-10.3) | 10.3 (10.3-10.3) |
| CPU until the end of the pass, s | 2 | **2.99 (2.94-3.10)** | 3.02 (2.95-3.50) |
| CPUs at 300 changes of Sites per second | 0.10 | 0.14 (0.13-0.14) | 0.14 (0.13-0.14) |
| Survived the start under this limit | 5 of 5 | | 5 of 5 |

The live heap and the pass are right. The peak was up to 17 percent higher than predicted, and the CPU was 50 percent higher. My model had added up two kinds that were measured alone. Together, their streams fill the heap at the same time, and more full objects are garbage at once. This is my explanation, not a measurement. What counts is that the test corrects the model: from now on, the peak gets a factor of 1.17 and the CPU a factor of 1.5.

The limit of 160 MiB was chosen from the *uncorrected* model and still survived five starts of five, thanks to `GOMEMLIMIT`. RSS can be above the limit here, because it includes the pages of the program file, and the kernel can drop those.

**Step 5: write the manifest.** The corrected peak is 536 MB x 1.17 = 627 MB, or 598 MiB. A quarter on top for growth gives 748 MiB, rounded up to 768 MiB. `GOMEMLIMIT` is 90 percent of it:

```yaml
# not-validated: fragment of a Deployment, checked as YAML only
containers:
  - name: manager
    image: registry.example.com/site-controller:1.0.0
    env:
      - name: GOMEMLIMIT
        value: 690MiB
    resources:
      requests:
        cpu: 100m
        memory: 768Mi
      limits:
        memory: 768Mi
```

The CPU request covers twice the steady state, and a bit more. There is no CPU limit, so the start can use what is free. With the correction it needs about 12 s of CPU. A limit of 100m would turn these into two minutes. Two alerts complete it: working set above 80 percent of the limit, and more than 80,000 watched Pods. The second one is the better alert. It fires earlier, because it watches the input of the model and not its result.

### Example 2: which limit is it?

A controller is 10 minutes behind. You read these averages over five minutes. Assume one PUT for each reconcile:

| Metric | Value |
|---|---|
| Active workers / maximum | 20 / 20 |
| Reconciles | 40 per second |
| Time of one reconcile | 500 ms |
| `rest_client_request_duration_seconds`, PUT | 480 ms |
| `rest_client_rate_limiter_duration_seconds`, PUT | 470 ms |
| CPU of the process | 0.05 CPUs |

1. **Do the numbers fit?** Little's law: 40 x 0.5 s = 20 busy workers. Yes, so no other work is hidden.
2. **All workers are busy, but the CPU is idle.** They wait.
3. **480 ms of 500 ms are the PUT.** It looks like a slow API server.
4. **470 ms of these are the limiter.** The server needs about 10 ms. The configured value is probably `QPS: 40`.
5. **The cure is not more workers.** With 40 workers, each PUT would wait for a second. Without the limit, the time of a reconcile falls to 30 ms, and 20 workers could reach 20 / 0.03 = 667 per second. This is an upper bound: at that rate a PUT becomes slower. So choose the limit deliberately. For a backlog of 24,000 keys and `QPS: 200`, two minutes are enough.

### Example 3: the price of a heartbeat

Somebody proposes to write `status.lastChecked` once a minute. There are 10,000 objects of 23 kB, because each contains a large configuration. An agent on each of 50 nodes watches them all.

| Cost | Calculation | Result |
|---|---|---|
| Writes | 10,000 / 60 s | 167 per second |
| CPU of the API servers | 167 x 9.55 ms (the row with 50 watchers) | 1.6 CPUs |
| Network | 167 x 1.17 MB | 195 MB per second |
| etcd, new data | 167 x 26 kB | 4.3 MB per second |
| etcd, history of 5 to 10 minutes | 4.3 MB x 300 to 600 s | 1.3 to 2.6 GB |

The last line ends the discussion. etcd's default quota is 2 GiB, and when it is full, the whole cluster refuses writes ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]). One field with a time, and no user has changed anything.

**Better:** a metric with the time of the last check. If it must be in the API, a Lease for each controller, not for each object. If it must be for each object, a small separate object, which costs 2 kB instead of 26 for each write, and which the 50 agents do not watch.

## Good practice

- **Compare before you write.** The API server does not store an update that changes nothing (`staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go`, and the table under "Write amplification"), but you still pay for the request. **Rule of thumb**: use `equality.Semantic.DeepEqual` before each status write. To test it, let the cluster rest for ten minutes and count the writes. The right number is zero, apart from the Lease.
- **Use a cache for what many reconciles read, and a live read for what one reads rarely.** **Documented**: the API Priority and Fairness page recommends to replace list requests with watches. **Rule of thumb** for the boundary: compare live reads for each second with changes of the type for each second. If the changes are more, the cache costs you more than it saves. Test it by counting both for a day.
- **Set `GOMEMLIMIT` to about 90 percent of the container's memory limit.** **Documented**: the Go garbage collector guide advises to leave 5 to 10 percent for memory that the Go runtime does not know. **Rule of thumb** for the limit itself: at least twice the live heap plus the base of the process. Test it with a start at full size.
- **Set the memory request equal to the limit.** **Rule of thumb**: a cache cannot give memory back when the node needs it. If the request is lower, the controller is an early candidate for eviction ([[08 - Resource Requests, Limits and Quality of Service]]). Test: compare the request with the working set after a week.
- **Prefer priorities to more workers for the start.** **Rule of thumb**: if a real change overtakes the storm, the length of the storm hardly matters. Test it by changing one object directly after a restart.
- **Raise one limit at a time, and write down what you expect.** **Rule of thumb**: two changes at once cannot be told apart. The prediction shows you whether you understood the system.
- **Benchmark each release with the same script.** **Rule of thumb**: absolute numbers from envtest say little, but the *ratio* between two versions on the same machine says a lot. Useful quantities are the heap for each object, reconciles for each change, and writes for each change. They hardly depend on the machine, so a CI job can check them.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `OOMKilled` some seconds after each start, never later | The peak at the start: garbage on top of the cache, or a LIST that decodes everything at once | `GOMEMLIMIT`, a smaller cache, a higher limit |
| `OOMKilled` when *users* create many objects, although the controller has no leak | The cache grows with the cluster | Selector, metadata only, transform. Calculate the size for the expected number |
| CPU at the limit, throughput falls, no kill | `GOMEMLIMIT` too close to the live heap. The collector runs all the time | Raise both limits, or shrink the cache |
| The CPU use is low, but a start takes minutes | CPU limit and throttling, or the client's own limiter | Look at the throttled periods and at the limiter metric |
| Changes are late, all workers active, CPU idle | Workers wait: limiter, API server, or an outside system | Goroutine dump, then the table under "Debugging" |
| More workers, same rate, slower requests | The ceiling behind the workers is reached | Go back. Send fewer requests for each reconcile |
| The API server's CPU rises after you installed the controller | A status that changes by itself, or a list in a loop | Count writes and reads for one change |
| The etcd file grows quickly, but the number of objects does not | Frequent writes to large objects | Compare first, move the changing field into a small object |
| Every few hours a wave of reconciles and requests | Resync, or `RequeueAfter` without a random part | Longer periods with a random part |
| The benchmark was fine, production is slow | The test ran as administrator, without fsync, webhooks, or other clients | Measure the time of a request in production, and use the model |
| `Get` returns "not found" for an object that exists | A filtered cache | Read this object live with `APIReader` |

## Debugging

### From the symptom to the limit

Work in this order. Each question splits the chain in two.

1. **Is a worker free?** Compare `controller_runtime_active_workers` with `controller_runtime_max_concurrent_reconciles`. If workers are free and changes are still late, the delay is *before* the queue: the watch, or the decoding in your process.
2. **All workers busy: is your CPU busy too?** Compare `rate(process_cpu_seconds_total[5m])` with the CPU limit, and look at the throttled periods. If it is, take a CPU profile ([[06 - Testing and Debugging Controllers]]).
3. **Workers busy, CPU idle: what do they wait for?** Take a goroutine dump and look at the lines under `Reconcile`. `tryThrottle` in the stack is the client's limiter. `roundTrip` is a server: the API server, or an outside system.
4. **It is the API server: does the request wait or work?** Compare the client's time with `apiserver_flowcontrol_request_wait_duration_seconds` for your level and with `apiserver_request_duration_seconds`.

### Metrics by limit

The client metrics marked with * are not collected until you call `metrics.RegisterRESTClientMetrics` ([[04 - Writing Controllers with controller-runtime]]). The metrics exist on `/metrics` of every controller-runtime manager, unless the table says where else.

| Limit | Metric | The limit is reached when | Cure |
|---|---|---|---|
| Memory | `go_gc_heap_live_bytes`, `process_resident_memory_bytes`; `container_memory_working_set_bytes` (kubelet) | Live heap grows with the cluster and not with your objects | Selector, metadata only, transform, `DisableFor` |
| Garbage collector | `go_cpu_classes_gc_total_cpu_seconds_total` minus `go_cpu_classes_gc_mark_idle_cpu_seconds_total`, as rates, against `process_cpu_seconds_total` | More than a quarter of the CPU (rule of thumb) | Raise the limit and `GOMEMLIMIT`, or make less garbage |
| CPU limit | `container_cpu_cfs_throttled_periods_total` (kubelet), `go_sched_gomaxprocs_threads` | Throttled periods rise while the average use is low | Raise or remove the CPU limit |
| Workers | `controller_runtime_active_workers`, `workqueue_queue_duration_seconds` | Active is at the maximum, and the time in the queue is longer than a reconcile | More workers, or a faster reconcile |
| One slow key | `workqueue_longest_running_processor_seconds` | It rises steadily | `ReconciliationTimeout`, timeouts for outside calls |
| Client limiter | `rest_client_rate_limiter_duration_seconds`* | Its average is not close to 0 | Raise `QPS`, or send less |
| Priority and fairness | `apiserver_flowcontrol_request_wait_duration_seconds`, `..._rejected_requests_total` (API server) | Waits or rejections in your priority level | Send less. Then a level of your own. |
| Own writes | `rest_client_requests_total{method=~"PUT\|PATCH\|POST"}` against `controller_runtime_reconcile_total` | Writes per change are higher than your design says | Compare before writing |
| Fan-out | `apiserver_watch_events_total`, `apiserver_watch_events_sizes` (API server) | Your resource is at the top of the list | Fewer writes, smaller objects |
| etcd | `apiserver_storage_size_bytes`, `etcd_request_duration_seconds` (API server) | Size grows between two compactions | Fewer writes, smaller objects |

> [!tip] The buckets of the queue metric are coarse
> The classic buckets of `workqueue_queue_duration_seconds` grow by a factor of 10: 1 ms, 10 ms, 100 ms, 1 s. A quantile between them is an interpolation and can be wrong by several times. Use the average (`_sum / _count`) for calculations, or let Prometheus scrape native histograms, which controller-runtime also provides.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means |
|---|---|---|---|
| `rest_client_request_duration_seconds` | "Request latency in seconds" (Kubernetes Metrics Reference) | The clock starts before the client-side limiter and stops after the last retry (`request()` in `staging/src/k8s.io/client-go/rest/request.go`) | A high value does not prove a slow server. Subtract `rest_client_rate_limiter_duration_seconds`. |
| Stripping `managedFields` | It "can lead to a significant reduction in memory usage" (comment on `TransformStripManagedFields` in controller-runtime v0.25.3) | With `k8s.io/apimachinery` v0.38, equal texts are stored once for each process (`pkg/apis/meta/v1/fieldsv1_string.go`) | 10 percent for the typed Pods of this chapter, not half. Still 54 percent for `Unstructured`. |

## Checklist

**Memory**
- [ ] Every cached type is one that the reconciler needs, and each has the narrowest selector that works.
- [ ] No type is cached as `Unstructured`, and no type twice in two forms.
- [ ] The heap for each object was measured with real objects, at two different counts.
- [ ] Nobody writes back an object that a transform has reduced.

**Throughput**
- [ ] The time of one reconcile and its number of requests are known, for a change and for a no-op.
- [ ] The number of workers was chosen by doubling, not by guessing, and the time of a request did not double with it.
- [ ] The client limit is a decision and not a default, and it fits the start.
- [ ] No resync and no `RequeueAfter` period is shorter than the arithmetic allows, and periods have a random part.

**Writes**
- [ ] With no change in the cluster, the controller sends no writes, apart from its Lease.
- [ ] One change of a spec leads to the number of reconciles and writes that the design says.
- [ ] No status contains a time, a counter or an order that changes by itself.

**Process**
- [ ] The memory limit was tested with a start at full size, not derived from the average.
- [ ] `GOMEMLIMIT` is set below the container's limit and well above the live heap.
- [ ] There is a CPU request. A CPU limit, if any, was tested with a start.
- [ ] A failover was measured from the kill to the last object.

## Try it yourself

These need a throwaway cluster that you can afford to break, or envtest.

1. **Two points and a line.** Goal: size your own controller's cache. Measure its live heap with two different numbers of your real objects. Predict a third number, then measure it. Observe how far off you are, and find out why if it is more than a few percent.
2. **Count one change.** Goal: know your write amplification. Change the spec of one object once. Observe the number of reconciles, of writes, and of watch events for this object. Explain each of them.
3. **Find the ceiling.** Goal: learn what limits a start. Restart the controller with 1, 2, 4, 8 and more workers. Observe the rate and the time of a request together, and name the station that is full in each run.
4. **Mislead yourself on purpose.** Goal: distrust a benchmark. Change one property of the test data that seems unimportant, such as making all objects equal or making each unique. Observe which of your numbers move.

## Sources

Official Kubernetes documentation (kubernetes.io):

- Kubernetes API Concepts ("Streaming lists", "Efficient detection of changes"): /docs/reference/using-api/api-concepts/
- API Priority and Fairness: /docs/concepts/cluster-administration/flow-control/
- Server-Side Apply (`managedFields`): /docs/reference/using-api/server-side-apply/
- Kubernetes Metrics Reference: /docs/reference/instrumentation/metrics/
- Considerations for large clusters: /docs/setup/best-practices/cluster-large/
- Resource Management for Pods and Containers: /docs/concepts/configuration/manage-resources-containers/

KEPs:

- KEP-3157: Allow informers for getting a stream of data instead of chunking
- KEP-5958: Client Opt-out for managedFields in API Response
- KEP-5866: Server-side Sharded List and Watch
- KEP-1040: Priority and Fairness for API Server Requests

Source code:

- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `staging/src/k8s.io/client-go/rest/config.go` and `rest/request.go` (limiter, retries, metrics), `tools/cache/reflector.go`, `features/known_features.go`, `staging/src/k8s.io/apimachinery/pkg/apis/meta/v1/fieldsv1_string.go`, `staging/src/k8s.io/apiserver/pkg/util/flowcontrol/`, `CHANGELOG/CHANGELOG-1.38.md` (the change of `FieldsV1`)
- The GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3: `go.mod`, `pkg/client/config/config.go`, `pkg/cache/cache.go`, `pkg/cache/internal/cache_reader.go`, `pkg/controller/priorityqueue/`, `pkg/internal/controller/metrics/metrics.go`, `pkg/internal/metrics/workqueue.go`, `pkg/metrics/client_go_adapter.go`, `pkg/envtest/server.go`, `pkg/internal/testing/controlplane/etcd.go`

Go documentation: "A Guide to the Go Garbage Collector" (go.dev/doc/gc-guide), the packages `runtime`, `runtime/debug` and `unique`, and the release notes of Go 1.25, 1.26 and 1.27.

All measurements are my own, made with the setup in "What was run".

## Self-check questions

1. The live heap of a controller is 40 MB with 5,000 objects and 76 MB with 10,000. How much does it need for 30,000 objects, and what is the base?
2. Why does a transform lower the peak at the start with a streaming list, but not with LIST?
3. A colleague strips `managedFields` from a typed Pod cache, built with `k8s.io/apimachinery` v0.38, and saves only 10 percent. Why so little, and why does the same step save more than half with `Unstructured`?
4. 16 workers do 500 reconciles per second, and each sends one write that takes 32 ms. You double the workers. What do you expect?
5. The metrics show an average of 600 ms for a PUT. Which second metric do you look at first, and what do its two possible answers mean?
6. A controller writes `lastSyncTime` into the status and uses `GenerationChangedPredicate`. The cluster is quiet, and the controller does nothing. Why is it still wrong?
7. Why can a process be killed for its memory although its live heap is only 60 percent of the limit? Name two ways to prevent it.
8. envtest measures 1,000 status writes per second. Give three reasons why this number says nothing about your production cluster, and one thing from the same test that you can use.

> [!success]- Answers
> 1. The slope is 36 MB / 5,000 = 7.2 kB for each object. The base is 40 - 36 = 4 MB. For 30,000 objects: 4 + 216 = 220 MB of live heap. The process needs more, because garbage and the runtime come on top.
> 2. With a stream, each object is decoded, transformed and stored before the next one, so the full objects are garbage at once. With LIST, all full objects are decoded before the first one is transformed.
> 3. Since v0.38 the texts are interned: each different text exists once in the process, and many Pods share the same long one. In an `Unstructured` object, `managedFields` are ordinary nested maps, and every object has its own.
> 4. Little's law: 500 x 0.032 s = 16, so all workers wait for the server all the time. If the server is at its limit, 32 workers still give about 500 per second, and each write takes 64 ms. If the server has room, the time stays at 32 ms and the rate doubles. Only the measurement decides.
> 5. `rest_client_rate_limiter_duration_seconds`. If it is also near 600 ms, the client holds its own requests back, and the server is innocent. If it is near 0, the time is spent after the limiter: in the network, in the server's queue, in the work itself or in retries.
> 6. The predicate hides the loop only for update events. Each restart and each resync still writes every object once, and every watcher receives all these writes.
> 7. The collector lets garbage grow, with `GOGC=100` up to about the size of the live heap again. And the start needs more than the steady state. Set `GOMEMLIMIT` below the limit, raise the limit, or make the cache smaller.
> 8. For example: etcd runs without fsync, there is no network, nobody else uses the API server, there are no webhooks and few watchers, and the number of CPUs differs. You can use the number of writes for each change, the heap for each object, or the shape of the curve.

**Next:** [[08 - Operators - Patterns, Pitfalls and Lifecycle]]
