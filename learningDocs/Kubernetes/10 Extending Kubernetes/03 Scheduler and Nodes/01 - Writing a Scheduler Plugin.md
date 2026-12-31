#kubernetes #extending #scheduling

# Writing a Scheduler Plugin

> [!abstract] What you will learn
> - How to recognise a placement rule that the built-in controls cannot express, shown by trying three of them first.
> - How to turn that rule into a plugin in seven stages, and what goes wrong without each method.
> - Why the data of a scheduling cycle must be cloneable, and how preemption meets your Filter.
> - Why a pod can wait more than 5 minutes for a place that is free, and how a queueing hint shortens that to a tenth of a second.
> - How to hold a group of pods until all of them have a node, without a group that blocks everybody else.
> - How to give the plugin a versioned configuration, build the scheduler binary, and keep the module pinned to one Kubernetes release.
> - How to test all of it against a real API server without a single kubelet.
> - What a plugin costs per node and per pod, with measured numbers, and when you should not write one.

## Summary

A **scheduler plugin** is Go code that is compiled into kube-scheduler and called at fixed moments, the **extension points**. [[01 - The Scheduler - Queue, Cycle and Framework]] explains the frame around it: the queue, the scheduling cycle, the binding cycle. [[02 - Scheduler Plugins One by One]] shows what the built-in plugins do. This chapter builds one more, from a requirement to a deployed binary.

The interfaces are small. The difficulty lies in five rules that the compiler does not check:

1. **Say the right kind of no.** `Unschedulable` means that evicting pods could help. `UnschedulableAndUnresolvable` means that it could not. Preemption relies on the difference.
2. **Compute once, read many times.** Work that is done in Filter is multiplied by the number of nodes.
3. **Keep the scheduler's "what if" separate from its "what is".** Preemption tries out changes on copies of your data. If the copy shares memory with the original, the real decision is wrong.
4. **Whatever can reject a pod must also say what wakes it.** A forgotten event does not cause an error. It causes a pod that waits for minutes beside a free node.
5. **Whatever takes something must give it back.** Every place that is reserved in memory needs a path back, for the timeout, the deletion and the failed binding.

You also take on a duty: from now on you build kube-scheduler yourself, again for every minor release. The last part of the chapter lists the cases in which another tool is the better answer. One of them can meet most of the requirement used here.

### What was run

Everything in this chapter was compiled and tested. Output is real. Where it is shortened, the text says so.

| Item | Version or value |
|---|---|
| Scheduler library | `k8s.io/kubernetes` v1.38.0 with all `k8s.io/*` staging modules at v0.38.0 |
| API server and etcd | kube-apiserver v1.38.0, started by the envtest package of controller-runtime v0.25.3 on 127.0.0.1 |
| Go | 1.27.4 |
| Machine | Laptop, AMD Ryzen 7 7445HS (12 hardware threads), 14 GiB of memory, Linux 6.12, shared with other work |
| Tests | 15 test functions without an API server, 19 with one, all passing. The race detector was on, except for the rate measurement and the test that waits for the 5-minute timer |

**Not run:** a real cluster. There was no kubelet and no controller. Nodes were objects without a machine behind them, which is enough, because a binding is only a write to the API server. The container image was not built, and the Deployment was only accepted by the API server, not started. The scheduler binary itself was started as a process, with the rights of its ServiceAccount.

## The requirement

A company runs GPU servers. Each rack hangs on one power feed, and a rack may draw 4,000 W. One older rack may draw only 3,000 W. The numbers are small here so that they are easy to follow. Three rules follow:

- **Hard rule:** the pods in one rack must not declare more watts than the budget of the rack.
- **Preference:** use the rack with the most power left, so that no rack runs at its limit while another is idle.
- **Jobs:** a training job of several pods starts completely or not at all. Half a job draws power and produces nothing.

The first rule is about a **quantity shared by a group of nodes**. That is the part that is missing in Kubernetes.

### What the built-in controls can do

Before you write code, try to do without. I gave the default scheduler racks with a budget of 4,000 W and three different controls:

| Attempt | Test | Result |
|---|---|---|
| Each of the 4 nodes advertises a quarter of the budget as an extended resource | The rack is empty, one pod asks for 1,500 W | Rejected: `4 Insufficient power.example.com/watts` |
| Each of the 4 nodes advertises the whole budget | 4 pods of 3,000 W | All bound in the same rack: 12,000 W |
| Topology spread over racks, `maxSkew: 1`, `DoNotSchedule` | 4 pods of 2,500 W, 2 racks | 5,000 W in each rack |

The reasons are the same as in the plugin descriptions. `NodeResourcesFit` compares a request with **one node**. A share per node wastes power, and the full amount per node counts it several times. `PodTopologySpread` works on groups of nodes, but it counts **pods**, not watts. Pod affinity asks whether a matching pod exists, not how much it uses. A ResourceQuota adds up watts, but per namespace and not per rack.

So the rule needs code. The default scheduler has all the information for it, and only the sum is missing.

### How a pod declares its draw

The plugin needs a number on each pod. An annotation would be the quick solution. I use an **extended resource** instead, a resource name of your own under `resources`:

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: train
  namespace: ai
spec:
  completions: 2
  parallelism: 2
  template:
    metadata:
      labels:
        power.example.com/job: train
      annotations:
        power.example.com/job-size: "2"
    spec:
      schedulerName: rack-scheduler
      restartPolicy: Never
      containers:
        - name: train
          image: registry.example.com/train:2.0.1
          resources:
            requests:
              cpu: "8"
              memory: 32Gi
            limits:
              power.example.com/watts: "1500"
```

| Question | Annotation | Extended resource |
|---|---|---|
| Who checks that it is a number? | Your plugin, at scheduling time | The API server, on creation. Only whole numbers are allowed |
| Can it change after the pod has a node? | Yes, by anyone who may update the pod | No |
| Can a namespace have a limit? | No | Yes, a ResourceQuota on `requests.power.example.com/watts` |
| Is there a sum per node? | No | Yes, the scheduler keeps it in its cache |
| What does another scheduler profile do with it? | Ignores it without a word | Rejects the pod, because no node advertises the resource |

The last row matters most. A pod that declares watts and forgets the `schedulerName` must not slip past the budget. With the extended resource it stays `Pending` with a clear message. The test for profiles below shows it.

In the profile that runs the plugin, `NodeResourcesFit` must leave this resource alone. It has an argument for that, `ignoredResources`. The kubelet needs no setting. It removes extended resources that its node does not know before it checks the pod, and the source comment gives exactly this purpose: cluster-level resources (`pkg/kubelet/lifecycle/predicate.go`).

> [!info] The plugin trusts the declaration
> Nothing here measures power. A pod that declares nothing is not limited at all, and one that declares too little is believed. To make the declaration mandatory for GPU pods, use an admission policy ([[05 - Admission Control, Webhooks and CEL Policies]]).

### Which extension points

I start from questions, not from the list of interfaces:

| Question | Extension point | Without it |
|---|---|---|
| Can this node take the pod? | Filter | The budget is not kept |
| What do I need to know once per pod? | PreFilter | Every node repeats the same sum |
| What if that pod were gone? | PreFilterExtensions | Preemption never helps a pod that lacks power |
| Which of the possible nodes is best? | Score, NormalizeScore | Racks fill up in an uneven way |
| Which pods of a job already have a place? | Reserve, Unreserve | The count is wrong after a failure |
| May this pod be bound now? | Permit | Half a job starts |
| Is it too early to try? | PreEnqueue | Attempts are wasted, and incomplete jobs hold power |
| What could turn a no into a yes? | EventsToRegister | The pod waits for the 5-minute timer |

```mermaid
flowchart LR
  PE["PreEnqueue: are all pods of the job there?"] --> PF["PreFilter: sum per rack"]
  PF --> F["Filter: rack has room?"]
  F --> S["Score: most power left"]
  S --> R["Reserve: note the place"]
  R --> P["Permit: wait for the job"]
  P --> B["Bind, by the default plugin"]
  F -- "no" --> Q["Pool of rejected pods"]
  P -- "timeout" --> U["Unreserve: give the place back"]
  U --> Q
  Q -- "EventsToRegister: power is free" --> PE
```

PostFilter, PreBind, Bind and PostBind are not needed. The default plugins keep doing that work, because a custom plugin is added to the defaults and does not replace them.

## The module, and the problem with it

The code imports `k8s.io/kubernetes`, the repository of Kubernetes itself. That repository is not made to be a library. Its `go.mod` requires the staging modules (`k8s.io/api`, `k8s.io/client-go` and 33 more) at version `v0.0.0` and replaces them with local folders. `replace` lines count only in the main module. In your module they do not exist, and Go looks for a version that was never published:

```text
k8s.io/cloud-provider@v0.0.0: reading k8s.io/cloud-provider/go.mod at revision v0.0.0: unknown revision v0.0.0
```

The cure is to write the `replace` lines again, with the published versions. Kubernetes v1.38.0 has 35 staging modules, and they are tagged v0.38.0. This is a shortened view of the file:

```text
require (
	k8s.io/kube-scheduler v0.38.0
	k8s.io/kubernetes v1.38.0
	...
)

replace (
	k8s.io/api => k8s.io/api v0.38.0
	k8s.io/apiextensions-api => k8s.io/apiextensions-api v0.38.0
	... 33 more
)
```

The list changes between releases, so do not maintain it by hand. This script reads it from the `go.mod` of the release that you name:

```bash
#!/bin/bash
# usage: hack/pin.sh v1.38.0
# Points every staging module at the version that belongs to one release of k8s.io/kubernetes.
set -eu
release=$1
staging=v0.${release#v1.}
gomod=$(go mod download -json "k8s.io/kubernetes@$release" | grep '"GoMod"' | cut -d'"' -f4)
args=(-require "k8s.io/kubernetes@$release")
for module in $(awk '$2 == "=>" && $3 ~ /^\.\/staging\// {print $1}' "$gomod"); do
	args+=(-replace "$module=$module@$staging")
	if grep -q "^	$module v" go.mod; then args+=(-require "$module@$staging"); fi
done
go mod edit "${args[@]}"
go mod tidy
```

List all staging modules, not only the ones that you import. A missing one does no harm until some package pulls it in, and then the error above names a module that you have never heard of. The project `kubernetes-sigs/scheduler-plugins` keeps the same kind of list.

> [!warning] No promise of compatibility
> Only the published staging modules are meant for import by others. Packages under `k8s.io/kubernetes/pkg` can change in any release. The plugin interfaces themselves are in a staging module, `k8s.io/kube-scheduler/framework`. Import from there whatever you can, and keep the use of `pkg/scheduler` small.

The layout of the project:

| Folder | Content |
|---|---|
| `apis/config`, `apis/config/v1`, `apis/config/scheme` | The arguments: internal type, versioned type, registration |
| `rackpower` | The plugin, one file for each stage |
| `stage1` | The first, naive version |
| `cmd/scheduler` | The binary |
| `internal/lab`, `e2e`, `bench` | Test helpers, tests with an API server, benchmarks |

## Stage 1: Filter

The smallest version of the plugin has a name, a constructor and one method:

```go
func (p *RackPower) Filter(_ context.Context, _ fwk.CycleState, pod *v1.Pod, node fwk.NodeInfo) *fwk.Status {
	request := resource.PodRequests(pod, resource.PodResourcesOptions{})[watts]
	if request.IsZero() {
		return nil
	}
	rack, ok := node.Node().Labels[rackLabel]
	if !ok {
		return fwk.NewStatus(fwk.UnschedulableAndUnresolvable, "node(s) had no rack label")
	}
	all, err := p.handle.SnapshotSharedLister().NodeInfos().List()
	if err != nil {
		return fwk.AsStatus(err)
	}
	used := int64(0)
	for _, n := range all {
		if n.Node().Labels[rackLabel] == rack {
			used += n.GetRequested().GetScalarResources()[watts]
		}
	}
	if used+request.Value() > budget {
		return fwk.NewStatus(fwk.Unschedulable, "node(s) in a rack without enough power left")
	}
	return nil
}
```

It is correct, and it already shows three habits:

- **A pod without the feature costs almost nothing.** The first check returns before any loop.
- **`nil` means success.** `Code`, `Message`, `IsSuccess` and the other questions about the result accept a nil pointer. `Reasons` and `Plugin` do not, so ask them only after a failure.
- **The code says whether eviction could help.** A node without a rack label will not get one because pods leave, so the status is `UnschedulableAndUnresolvable`. In a full rack a pod can be evicted, so the status is `Unschedulable`.

The data comes from the **snapshot**, the copy of the cluster that the scheduler takes at the start of the cycle. `GetRequested()` contains the sum of all requests on a node, including pods that are assumed but not yet bound. That is important: the plugin needs no list of its own of what it has placed a moment ago.

There are two faults. Each call walks over **all** nodes, so with 5,000 nodes the plugin does up to 25 million steps for one pod. And it reads the other nodes from the snapshot even when the scheduler asks a "what if" question. The interface comment demands that Filter looks at the `nodeInfo` that it was passed, because during preemption this is a copy from which pods have been removed. A rule for a whole rack cannot be answered from one node. It needs the next stage.

### Reasons are counted, so keep them constant

The text in the status is the message that users see. The scheduler groups equal texts and counts them:

```text
0/5 nodes are available: 1 node(s) had no rack label, 4 node(s) in a rack without enough power left. preemption: 0/5 nodes are available: 1 Preemption is not helpful for scheduling, 4 No preemption victims found for incoming pod.
```

If the reason contained the number of watts left, every rack would have its own text. With 200 racks the message would have 200 parts, and the event is cut off at 1,024 characters. Write reasons that fit behind a number: `4 node(s) in a rack ...`.

## Stage 2: PreFilter and the state of a cycle

PreFilter runs once per pod, before the first Filter call. It can prepare what Filter needs. The result goes into the **CycleState**, a store that lives for one attempt of one pod.

```go
// state is what PreFilter works out once and Filter and Score read for every node.
type state struct {
	watts int64            // the request of the pod
	used  map[string]int64 // the requests of all pods, by rack
}

// Clone copies the map, because AddPod and RemovePod change it.
func (s *state) Clone() fwk.StateData {
	return &state{watts: s.watts, used: maps.Clone(s.used)}
}

func readState(cs fwk.CycleState) (*state, error) {
	data, err := cs.Read(stateKey)
	if err != nil {
		return nil, fmt.Errorf("reading %q from the cycle state: %w", stateKey, err)
	}
	return data.(*state), nil
}
```

```go
// PreFilter adds up the watts of every rack.
func (p *RackPower) PreFilter(_ context.Context, cs fwk.CycleState, pod *v1.Pod, nodes []fwk.NodeInfo) (*fwk.PreFilterResult, *fwk.Status) {
	s := &state{watts: watts(pod), used: map[string]int64{}}
	if s.watts == 0 {
		return nil, fwk.NewStatus(fwk.Skip)
	}
	for _, n := range nodes {
		if rack, ok := p.rack(n); ok {
			s.used[rack] += n.GetRequested().GetScalarResources()[Watts]
		}
	}
	cs.Write(stateKey, s)
	return nil, p.wholeJobFits(s, pod)
}
```

Two things happen besides the sum:

- **`Skip`.** For a pod without watts, PreFilter returns `Skip`. The framework then leaves out the Filter of this plugin for the whole cycle. `Skip` in PreFilter does not cover Score, which has its own switch in PreScore.
- **`wholeJobFits`** belongs to stage 4. Until then it always answers yes.

Filter becomes a lookup:

```go
// Filter accepts a node if its rack can carry the pod.
func (p *RackPower) Filter(_ context.Context, cs fwk.CycleState, _ *v1.Pod, n fwk.NodeInfo) *fwk.Status {
	s, err := readState(cs)
	if err != nil {
		return fwk.AsStatus(err)
	}
	rack, ok := p.rack(n)
	if !ok {
		return fwk.NewStatus(fwk.UnschedulableAndUnresolvable, reasonNoRack)
	}
	budget := p.args.Budget(rack)
	if s.watts > budget {
		return fwk.NewStatus(fwk.UnschedulableAndUnresolvable, reasonTooSmall)
	}
	if s.used[rack]+s.watts > budget {
		return fwk.NewStatus(fwk.Unschedulable, reasonExhausted)
	}
	return nil
}
```

A pod that asks for more than the whole budget gets `UnschedulableAndUnresolvable`. No eviction can change that, and preemption must not even try.

If the state is missing, Filter returns an **error**, not a rejection. This happens if somebody disables only the PreFilter part of the plugin in the configuration. The test shows what the user sees then: the condition reason is `SchedulerError` and the message is `running "RackPower" filter plugin: reading "RackPower" from the cycle state: not found`. That is better than a silent yes.

### Why the state needs Clone

`Clone` is required by the interface `StateData`. The reason is preemption. If no node fits, the plugin `DefaultPreemption` asks for each candidate node: "would the pod fit if these pods were gone?" It does so for many nodes **in parallel**, and each worker gets `state.Clone()`. It removes the pods with a lower priority from its copy of the node and from its copy of your state, and runs all filters again.

To take part, a plugin implements `AddPod` and `RemovePod`:

```go
// PreFilterExtensions says that the state can be adjusted pod by pod.
func (p *RackPower) PreFilterExtensions() fwk.PreFilterExtensions { return p }

// AddPod is called when the scheduler asks "and if this pod were there too?".
func (p *RackPower) AddPod(_ context.Context, cs fwk.CycleState, _ *v1.Pod, added fwk.PodInfo, n fwk.NodeInfo) *fwk.Status {
	return p.adjust(cs, n, watts(added.GetPod()))
}
```

```go
// RemovePod is called when the scheduler asks "and if this pod were gone?".
func (p *RackPower) RemovePod(_ context.Context, cs fwk.CycleState, _ *v1.Pod, removed fwk.PodInfo, n fwk.NodeInfo) *fwk.Status {
	return p.adjust(cs, n, -watts(removed.GetPod()))
}
```

```go
func (p *RackPower) adjust(cs fwk.CycleState, n fwk.NodeInfo, by int64) *fwk.Status {
	s, err := readState(cs)
	if err != nil {
		return fwk.AsStatus(err)
	}
	if rack, ok := p.rack(n); ok {
		s.used[rack] += by
	}
	return nil
}
```

These two methods **change** the map `used`. If `Clone` returned the same pointer, or copied the struct but not the map, a victim that was removed for node `a1` would also be missing in the question about `a2`. The scheduler would see power that does not exist. With several workers it would also be a data race on a map, which can end the Go process.

The comment in the interface gives the rule from the other side: for speed, share whatever `AddPod` and `RemovePod` do not touch. A test for `Clone` is short and worth having:

```go
	trial := cs.Clone()
	if s := bench.RunPreFilterExtensionRemovePod(t.Context(), trial, pod, info, a1); !s.IsSuccess() {
		t.Fatal(s)
	}
	if s := bench.RunFilterPlugins(t.Context(), trial, pod, a1); !s.IsSuccess() {
		t.Error("without the victim the pod must fit:", s)
	}
	if s := bench.RunFilterPlugins(t.Context(), cs, pod, a1); s.Code() != fwk.Unschedulable {
		t.Error("the original state must not have changed, got", s.Code())
	}
```

The scheduler uses the same two methods for a second purpose. If pods are **nominated** to a node, meaning that they wait there for their victims to end, Filter runs with these pods added ([[04 - Priority and Preemption]]).

### Preemption meets the Filter

Three cases against the API server. The rack has nodes `a1` and `a2` and a budget of 4,000 W. The pod `urgent` has a higher priority than the others.

| Case | On `a1` | On `a2` | `urgent` asks for | Result |
|---|---|---|---|---|
| One victim is enough | 3,000 W | 1,000 W | 2,500 W | The pod on `a1` is evicted, `urgent` is bound to `a1` |
| Two victims on two nodes | 2,000 W | 2,000 W | 3,000 W | Nothing is evicted, `urgent` stays pending |
| Case 1 again, but `PreFilterExtensions` returns nil | 3,000 W | 1,000 W | 2,500 W | Nothing is evicted, `urgent` stays pending |

Case 3 is the bug that you get if you forget these methods. Everything seems to work, only priorities have no effect.

Case 2 is a **limit of the scheduler**. The default preemption looks for victims on one node at a time. Evicting both pods would help, but no single node offers that. For rules that cover several nodes this is documented: the scheduler does not perform cross-node preemption (Pod Priority and Preemption). The user sees the reason of the plugin twice, once for the filter and once for the attempt to preempt:

```text
0/2 nodes are available: 2 node(s) in a rack without enough power left. preemption: 0/2 nodes are available: 2 node(s) in a rack without enough power left.
```

One more gap follows from the source (derived from `addGENominatedPods` in `pkg/scheduler/framework/runtime/framework.go`). For each node, only the pods nominated to **this** node are added. So while `urgent` waits for its victim on `a1`, another pod of the same priority that is checked on `a2` does not see the claim on the rack. It can take the freed watts first. `urgent` then has to try again. The budget itself still holds.

## Stage 3: Score and its weight

Filter says which nodes are possible. Score orders them. The plugin prefers the rack that has the most power left after the pod has started:

```go
// PreScore leaves pods that declare no draw out of the scoring.
func (p *RackPower) PreScore(_ context.Context, _ fwk.CycleState, pod *v1.Pod, _ []fwk.NodeInfo) *fwk.Status {
	if watts(pod) == 0 {
		return fwk.NewStatus(fwk.Skip)
	}
	return nil
}
```

```go
// Score returns the watts that would be left in the rack.
func (p *RackPower) Score(_ context.Context, cs fwk.CycleState, _ *v1.Pod, n fwk.NodeInfo) (int64, *fwk.Status) {
	s, err := readState(cs)
	if err != nil {
		return 0, fwk.AsStatus(err)
	}
	rack, _ := p.rack(n)
	return p.args.Budget(rack) - s.used[rack] - s.watts, nil
}
```

```go
// NormalizeScore brings watts into the range 0 to 100. The rack with the most power left gets 100.
func (p *RackPower) NormalizeScore(_ context.Context, _ fwk.CycleState, _ *v1.Pod, scores fwk.NodeScoreList) *fwk.Status {
	return helper.DefaultNormalizeScore(fwk.MaxScore, false, scores)
}
```

Score may return any number, here watts. NormalizeScore gets the numbers of all nodes at once and must bring them into the range 0 to 100. The helper divides by the highest value. Without this step the attempt fails with an error, and no pod with watts is placed any more:

```text
applying score defaultWeights on Score plugins: plugin "RackPower" returns an invalid score 3200, it should in the range of [0, 100] after normalizing
```

Dividing by the highest value is a choice. Racks with 2,000 W and 2,200 W left get 90 and 100, so a small difference stays small. Stretching the lowest to 0 and the highest to 100 would turn the same difference into 100 points. Take the first form if "about equal" should stay about equal.

### The effect of the weight, computed

The test builds a framework with all default plugins, three racks and a pod of 800 W. The pod also has a **preferred node affinity** for an SSD that only `b1` has. The scores of the default plugins that differ from zero are shown.

| Node | Budget | In use | Left with the pod | Normalised |
|---|---|---|---|---|
| `a1` | 4,000 | 1,000 | 2,200 | 100 |
| `b1` | 3,000 | 500 | 1,700 | 77 |
| `c1` | 4,000 | 3,000 | 200 | 9 |

| Plugin | `a1` | `b1` | `c1` |
|---|---|---|---|
| TaintToleration, weight 3 | 300 | 300 | 300 |
| NodeAffinity, weight 2 | 0 | 200 | 0 |
| NodeResourcesFit, weight 1 | 97 | 97 | 97 |
| NodeResourcesBalancedAllocation, weight 1 | 74 | 74 | 74 |
| Sum without RackPower | 471 | **671** | 471 |
| With RackPower, weight 1 | 571 | **748** | 480 |
| With weight 3 | 771 | **902** | 498 |
| With weight 8 | 1,271 | **1,287** | 543 |
| With weight 9 | **1,371** | 1,364 | 552 |

RackPower favours `a1` over `b1` by 23 points per unit of weight. The affinity favours `b1` by 200. So the plugin wins from 200 / 23 = 8.7 on, which means weight 9. Such a calculation is the only way to choose a weight. "3 because it is important" says nothing.

Which weight is right depends on the policy. With weight 3 an explicit wish of the user beats the balance of the racks, and I consider that sensible, since the hard limit is kept by Filter in any case.

### A method for speed: SignPod

The scheduler can reuse a ranking of nodes for the next, equal pod ([[01 - The Scheduler - Queue, Cycle and Framework]] calls this opportunistic batching). It needs the consent of every plugin that filters or scores. If one of them does not implement `SignPlugin`, the function is off for all pods of the profile. The log of the stage 1 version says so: `Disabling signatures for profile because plugins do not support it.`

```go
// SignPod lets the scheduler reuse a ranking of nodes for the next pod only if the pod declares no draw.
func (p *RackPower) SignPod(_ context.Context, pod *v1.Pod) ([]fwk.SignFragment, *fwk.Status) {
	if watts(pod) > 0 {
		return nil, fwk.NewStatus(fwk.Unschedulable, "the watts left in a rack change with every pod")
	}
	return nil, nil
}
```

Pods without watts get no additional mark, so they stay eligible. For pods with watts the plugin refuses, because every placement changes the sums.

## Stage 4: Reserve and Unreserve

For single pods the plugin is complete. It has no memory of its own, and that is a strength: after a restart there is nothing to rebuild. Resist the urge to count the watts yourself in Reserve. The scheduler already adds an assumed pod to its cache before Reserve is called, so the next cycle sees it.

Jobs need memory. The question "how many pods of the job `train` have a node?" has no answer in the API while these pods wait, because they are not bound yet. The plugin keeps a **ledger**: for every job, the pods that exist and the ones that have a place.

```go
// ledger knows the pods of every job, and which of them have a node, bound or only reserved.
type ledger struct {
	mu   sync.Mutex
	jobs map[types.NamespacedName]*job
}
```

```go
type job struct {
	pods   map[types.UID]*v1.Pod
	placed sets.Set[types.UID]
}
```

```go
// Reserve notes that this pod of the job has a node.
func (p *RackPower) Reserve(_ context.Context, _ fwk.CycleState, pod *v1.Pod, _ string) *fwk.Status {
	if key, _, _ := jobOf(pod); key.Name != "" {
		p.jobs.place(key, pod.UID)
	}
	return nil
}
```

```go
// Unreserve takes the note back and sends the waiting pods of the job home too.
func (p *RackPower) Unreserve(_ context.Context, _ fwk.CycleState, pod *v1.Pod, _ string) {
	key, _, _ := jobOf(pod)
	if key.Name == "" {
		return
	}
	p.jobs.unplace(key, pod.UID)
	p.handle.IterateOverWaitingPods(func(w fwk.WaitingPod) {
		if other, _, _ := jobOf(w.GetPod()); other == key {
			w.Reject(Name, fmt.Sprintf("job %s lost the place of pod %s", key.Name, pod.Name))
		}
	})
}
```

**Reserve** runs after a node was chosen and before the binding. It is the right moment to take something that belongs to your plugin.

**Unreserve** is the way back. It runs if any later step fails: another Reserve plugin, Permit, a volume, the binding itself. Two properties are required by the interface, and the unit test checks both:

- It must be **idempotent**, meaning that a second call changes nothing.
- It may be called although `Reserve` of the same plugin was never called.

If Unreserve is missing or incomplete, the ledger keeps a place that nobody has. The job then starts with one pod too few, and nothing in the cluster shows why.

Here Unreserve also rejects the other waiting pods of the job. If one place is lost, the others hold power for nothing.

### Two sources for one ledger

The scheduler can restart while a job is running. Then Reserve was never called in the new process, and the ledger must learn from the API which pods have a node. So it is fed by the pod informer too:

```go
	add := func(pod *v1.Pod) {
		key, size, err := jobOf(pod)
		if key.Name == "" {
			return
		}
		p.jobs.put(key, pod)
		if known, _ := p.jobs.count(key); err == nil && known >= size && pod.Spec.NodeName == "" {
			p.handle.Activate(logger, p.jobs.waiting(key))
		}
	}
```

It is the scheduler's own informer, taken from the `Handle`, the object with which the framework gives a plugin its tools. A second informer for pods would double the memory and could be ahead of or behind the first.

Two sources can contradict each other. These are the orders that the ledger must survive:

| Order of events | Danger | Rule in the ledger |
|---|---|---|
| The pod is deleted, then Reserve is called for it | An entry that nobody removes | `place` ignores pods that it does not know |
| The API server has bound the pod, but the answer was lost, and Unreserve is called | A pod with a node is counted as homeless | `unplace` ignores pods whose stored copy has a node |
| A pod changes its job label | It is counted twice | The update handler removes the old entry first |
| A job is deleted and created again with the same name, and the old pods are still ending | They stand in for pods of the new job, which then starts with too few | A pod with a `deletionTimestamp` is removed at once |

```go
// place notes a reservation. A pod that was deleted in the meantime is not brought back.
func (l *ledger) place(key types.NamespacedName, uid types.UID) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if j := l.jobs[key]; j != nil && j.pods[uid] != nil {
		j.placed.Insert(uid)
	}
}
```

```go
// unplace takes a reservation back, unless the API server already knows the node.
func (l *ledger) unplace(key types.NamespacedName, uid types.UID) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if j := l.jobs[key]; j != nil && j.pods[uid] != nil && j.pods[uid].Spec.NodeName == "" {
		j.placed.Delete(uid)
	}
}
```

The lock is necessary. The informer, the scheduling cycle and many binding cycles call the ledger at the same time. The race detector (`go test -race`) is the right tool for this kind of code.

> [!warning] One ledger per profile
> The framework creates one instance of the plugin **for each profile** that enables it (`NewFramework` is called per profile). All profiles share the scheduler's cache, but not your memory. Pods of one job that use two different profiles would never add up. If you need this, keep the ledger in a variable that both instances share.

### Look at the whole before you take the first part

A job of four pods that takes three places and then waits for power that will never come blocks 3 × 1,500 W for everybody else. PreFilter therefore checks the whole job first:

```go
// wholeJobFits refuses the first pod of a job if the racks together cannot carry the rest of it.
func (p *RackPower) wholeJobFits(s *state, pod *v1.Pod) *fwk.Status {
	key, _, _ := jobOf(pod)
	if key.Name == "" {
		return nil
	}
	need, left := int64(0), int64(0)
	for _, other := range p.jobs.waiting(key) {
		need += watts(other)
	}
	for rack, used := range s.used {
		left += max(0, p.args.Budget(rack)-used)
	}
	if need > left {
		return fwk.NewStatus(fwk.UnschedulableAndUnresolvable,
			fmt.Sprintf("the pods of job %s that have no node need %d W, all racks together have %d W left", key.Name, need, left))
	}
	return nil
}
```

The check is **necessary but not sufficient**. The power may be split over two racks in a way that suits no pod, or a node may lack CPU. It only removes the hopeless cases early. My first version calculated how many pods *like this one* fit into the racks. It refused a job with one large and one small pod for ever, and a test with unequal pods found that.

The status is `UnschedulableAndUnresolvable`, so a job never starts to evict other pods one after another before it is clear that all of it can run. The coscheduling plugin of the scheduler-plugins project makes the same choice in its PreFilter.

## Stage 5: Permit

Permit is the last word before the binding. It can approve, refuse, or say "wait". A waiting pod keeps its place in the scheduler's cache, and the scheduler continues with the next pod.

```go
// Permit holds the pods of a job until the last one has a node, then releases all of them.
func (p *RackPower) Permit(ctx context.Context, _ fwk.CycleState, pod *v1.Pod, _ string) (*fwk.Status, time.Duration) {
	key, size, err := jobOf(pod)
	if key.Name == "" || err != nil {
		return nil, 0
	}
	if _, placed := p.jobs.count(key); placed < size {
		p.handle.Activate(klog.FromContext(ctx), p.jobs.waiting(key))
		return fwk.NewStatus(fwk.Wait, fmt.Sprintf("job %s has nodes for %d of %d pods", key.Name, placed, size)), p.args.JobTimeout
	}
	p.handle.IterateOverWaitingPods(func(w fwk.WaitingPod) {
		if other, _, _ := jobOf(w.GetPod()); other == key {
			w.Allow(Name)
		}
	})
	return nil, 0
}
```

With the last pod of the job, all places are taken. The plugin lets the current pod through and releases the others with `Allow`. Every plugin that asked to wait must allow the pod, so a second Permit plugin can still hold it back.

Two parts deserve a closer look.

**The timeout.** Every wait has an end. The framework limits it to 15 minutes, whatever the plugin returns. When it runs out, the pod is rejected and Unreserve gives the place back. The user reads:

```text
0/1 nodes are available: 1 rejected due to timeout after waiting 3s at plugin RackPower.
```

The timeout is a trade. While `t1` waits for a partner that fits on no node, it holds 3,000 W. In the test, another pod that needed 2,000 W had to wait for exactly the rest of the 4 seconds that were configured. A long timeout blocks others, and a short one gives up although the partner was about to get its node. Rule of thumb: choose a little more than the time that the scheduler needs to place a whole job, measured with `scheduler_permit_wait_duration_seconds`.

**Activate.** Suppose `t2` cannot be placed because a node label is missing. `t1` waits, times out and goes back to the pool of rejected pods. Then the label is corrected. That wakes `t2`, because `NodeAffinity` rejected it. Now `t2` waits at Permit, and nobody wakes `t1`: no event that concerns it has happened. `t2` times out as well, and the two can miss each other again and again. `Activate` puts the missing pods of the job back into the active queue, as soon as one of them has a place.

| `Activate` in Permit | After the label was corrected |
|---|---|
| Yes | `t1` is bound within a tenth of a second |
| Switched off in the test | `t1` is still pending after 20 seconds |

> [!info] "All or nothing" has a small hole
> The pods of a job are bound by separate requests. After Permit has released them, a single binding can still fail, or the scheduler can crash between two bindings. The job then runs partly until the last pod gets its place again. The API server has no transaction over several pods. Permit makes a half-started job rare, not impossible.

## Stage 6: PreEnqueue

Without a check at the front, the first pod of a job would be scheduled as soon as it exists, and it would hold power until the other pods have been created. PreEnqueue runs before a pod enters the queue:

```go
// PreEnqueue keeps the pods of a job out of the queue until all of them exist.
func (p *RackPower) PreEnqueue(_ context.Context, pod *v1.Pod) *fwk.Status {
	key, size, err := jobOf(pod)
	if key.Name == "" {
		return nil
	}
	msg := ""
	if err != nil {
		msg = err.Error()
	} else if known, _ := p.jobs.count(key); known < size {
		msg = fmt.Sprintf("job %s has %d of %d pods", key.Name, known, size)
	}
	if msg == "" {
		return nil
	}
	p.handle.EventRecorder().Eventf(pod, nil, v1.EventTypeNormal, "WaitingForJob", "Scheduling", "%s", msg)
	return fwk.NewStatus(fwk.UnschedulableAndUnresolvable, msg)
}
```

A pod that is refused here is **gated**. It costs no attempt, and it holds no place. It also has a useful side effect. When two jobs are created at the same time and their pods arrive in turns, the pods of each job enter the queue together, as soon as the job is complete. In the test with interleaved jobs `x` and `y`, job `x` started completely and `y` waited completely.

There are four traps.

**The method runs under the lock of the queue.** The interface comment asks for a lightweight function, and calls to other services are out of the question. For the same reason the method must not call `Activate`. This needs the same lock, and the scheduler would stand still (derived from `backend/queue/scheduling_queue.go`). Here it reads a counter from the ledger and nothing more. Listing all pods of the namespace would work too, but the cost would grow with the namespace.

**Nobody sees the reason.** The documentation says that a gated pod does not get an `Unschedulable` condition. There is no `FailedScheduling` event either. After three seconds the test pod had no conditions at all. A user would have no hint. That is why the plugin writes an event of its own:

```text
Normal WaitingForJob: job train has 1 of 3 pods
```

**The wake-up is your job.** This is the most surprising part of the chapter. When the last pod of the job is created, the pods before it must be checked again. The framework has an event for that, `UnscheduledPod` with the action `Add`, and the comment in the source says that a newly created pod can trigger an add event. I registered it, switched off my own `Activate`, and created the second pod. After 15 seconds the first one was still waiting.

The reason is in `addPodToSchedulingQueue` (`pkg/scheduler/eventhandlers.go`): v1.38.0 sends this event only if the feature gate `GenericWorkload` is on, and it is off by default. So the plugin calls `Activate` itself, in the informer handler shown in stage 4. With this call, all three pods of the test job were bound about a tenth of a second after the third one had been created.

`Activate` also works for gated pods. PreEnqueue is checked again on the way, so a call too many does no harm. But do not call it on every pod **update**. `Activate` skips the backoff, and each failed attempt can write to the pod's status, which is an update again.

**A finished pod no longer counts.** The scheduler's pod informer leaves out pods that are `Succeeded` or `Failed` (`NewInformerFactory` in `pkg/scheduler/scheduler.go`). In the test, one pod of a job of two succeeded, the other was deleted, and its replacement stayed gated with `job train has 1 of 2 pods`. It waits until somebody corrects the annotation or creates another pod. So this plugin suits jobs whose pods start and end together. For other jobs, a pod that arrives after the start needs a rule of its own, for example a label that says "do not wait".

## Stage 7: EventsToRegister and queueing hints

A rejected pod is not tried again until something happens that could help. Each plugin that can reject a pod has to name these events. If it does not implement `EnqueueExtensions` at all, the scheduler assumes that almost every event could help, which is correct but wasteful. If it implements the interface and **forgets** an event, nobody notices.

```go
// EventsToRegister lists every change that can turn a "no" of this plugin into a "yes".
func (p *RackPower) EventsToRegister(context.Context) ([]fwk.ClusterEventWithHint, error) {
	return []fwk.ClusterEventWithHint{
		{Event: fwk.ClusterEvent{Resource: fwk.AssignedPod, ActionType: fwk.Delete}, QueueingHintFn: p.afterPodGone},
		{Event: fwk.ClusterEvent{Resource: fwk.Node, ActionType: fwk.Add | fwk.UpdateNodeLabel}, QueueingHintFn: p.afterNodeChange},
		{Event: fwk.ClusterEvent{Resource: fwk.TargetPod, ActionType: fwk.Update}, QueueingHintFn: p.afterOwnUpdate},
	}, nil
}
```

To find the events, go through every "no" of the plugin and ask what would reverse it:

| Rejection | What can change it | Event |
|---|---|---|
| The rack has no power left | A pod with watts leaves a node | `AssignedPod`, Delete |
| The rack has no power left | A new rack, or a node that is moved to another rack or loses its label, so that its pods no longer count in the old one | `Node`, Add and UpdateNodeLabel |
| The node has no rack label | The label is set | `Node`, UpdateNodeLabel |
| The job is incomplete | Another pod of the job is created | `Activate`, see stage 6 |
| The size annotation is wrong, or the label names the wrong job | The user corrects the pod | `TargetPod`, Update |
| The pod asks for more than any budget | Only another configuration, so a restart | None |

`AssignedPod` is a pod with a node, `UnscheduledPod` is another pod without one, and `TargetPod` is the rejected pod itself. The general resource `Pod` stands for all three. The narrow names are cheaper, because the scheduler asks your function less often.

### A forgotten event, measured

I filled both racks with four pods of 1,500 W. The fifth pod was rejected. Ten seconds later I deleted one of the four.

| `AssignedPod`, Delete in the list | The fifth pod got the free place |
|---|---|
| Yes | After 0.1 seconds |
| Left out in the test | After 5 minutes and 20 seconds |

In the second case the power was free all the time. The pod was found by the safety net of the queue, a timer that looks for pods which have been in the pool for more than 5 minutes. Every functional test with a fresh cluster would pass with this bug. Only a test that **frees** something finds it. So write one for each row of the table above.

### The hint function

The event says "a pod has left a node". The hint decides whether *this* waiting pod should care:

```go
// afterPodGone: a pod has left its node, or has given up the place it only reserved.
func (p *RackPower) afterPodGone(_ klog.Logger, pod *v1.Pod, oldObj, newObj any) (fwk.QueueingHint, error) {
	gone, _, err := util.As[*v1.Pod](oldObj, newObj)
	if err != nil {
		return fwk.Queue, err
	}
	if watts(gone) == 0 || p.ownPlace(pod, gone) {
		return fwk.QueueSkip, nil
	}
	return fwk.Queue, nil
}
```

```go
// ownPlace reports whether the power was given back by the pod itself or by a waiting pod of its own job.
func (p *RackPower) ownPlace(pod, gone *v1.Pod) bool {
	if gone.UID == pod.UID {
		return true
	}
	key, _, _ := jobOf(pod)
	if its, _, _ := jobOf(gone); key.Name == "" || its != key {
		return false
	}
	now, err := p.handle.SharedInformerFactory().Core().V1().Pods().Lister().Pods(gone.Namespace).Get(gone.Name)
	return err == nil && now.UID == gone.UID // it still exists, so it was not deleted
}
```

If in doubt, answer `Queue`. A needless attempt costs about a millisecond, a missing one costs minutes. An error counts as `Queue` as well. Do not use the snapshot in a hint: the interface comment forbids it, because the snapshot belongs to the last cycle and may be stale. Informers are allowed. That is why the function does not try to calculate whether the freed watts are enough.

The second function exists because of something that the tests showed. "Delete" is also sent when a pod only **gives up a place** that it had reserved, and even when its own `status.nominatedNodeName` is cleared. With the simple hint "watts were freed, so `Queue`", a job that cannot start wakes itself:

1. `t1` and `t2` take places and wait for `t3`, which fits nowhere.
2. The timeout ends. Both give their power back.
3. Giving back is an event. The hint says `Queue`, for the same two pods.
4. They take the places again.

| Hint | Places taken by a blocked job of three pods in 20 seconds, timeout 2 s |
|---|---|
| Watts were freed: `Queue` | 20, so the power is blocked nearly all the time |
| The same, but not if the job itself gave them back | 2, then the job waits for a real change |

`ownPlace` tells the two cases apart. If the pod still exists, it was not deleted, it only lost its reservation. If it is really gone, a replacement pod of the same job may need exactly this power, and the answer must be `Queue`.

This stops a job from waking *itself*. Two blocked jobs still wake each other: in the same test with two jobs that compete for one rack, places were taken 10 times in 20 seconds.

### Events from your own kinds

The budgets are part of the scheduler's configuration here. They could also be objects, for example a custom resource with one entry per rack. The scheduler can watch such a kind: register an event whose resource is written as `<plural>.<version>.<group>`, for example `racks.v1.power.example.com`, and it starts a dynamic informer for it (`addAllEventHandlers` in `pkg/scheduler/eventhandlers.go`). The advantage is that a changed budget takes effect without a restart. The price is a CRD, another informer that must be in sync before the scheduler starts, and the rights to read it. I did not build this variant.

## Arguments with a version

The plugin takes four settings. In the scheduler's configuration file they stand under `pluginConfig`:

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
clientConnection:
  kubeconfig: /etc/kubernetes/scheduler.conf
leaderElection:
  leaderElect: true
  resourceNamespace: kube-system
  resourceName: rack-scheduler
profiles:
  - schedulerName: rack-scheduler
    plugins:
      multiPoint:
        enabled:
          - name: RackPower
            weight: 3
    pluginConfig:
      - name: RackPower
        args:
          defaultBudgetWatts: 4000
          budgets:
            rack-b: 3000
          jobTimeout: 30s
      - name: NodeResourcesFit
        args:
          ignoredResources:
            - power.example.com/watts
```

For these arguments you write a small API type, with the same machinery as the types of the API server ([[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]). It has two forms. The **versioned** type is what administrators write. It uses pointers, so that "not set" and "0" stay different:

```go
// RackPowerArgs configures the RackPower plugin.
type RackPowerArgs struct {
	metav1.TypeMeta `json:",inline"`

	// RackLabel is the node label that names the rack. Default: topology.example.com/rack.
	RackLabel string `json:"rackLabel,omitempty"`
	// DefaultBudgetWatts is the budget of every rack without an entry in Budgets. Required.
	DefaultBudgetWatts *int64 `json:"defaultBudgetWatts"`
	// Budgets are the exceptions, by rack.
	Budgets map[string]int64 `json:"budgets,omitempty"`
	// JobTimeout is how long the pods of a job hold their places while they wait for the rest. Default: 30s.
	JobTimeout *metav1.Duration `json:"jobTimeout,omitempty"`
}
```

The **internal** type is what the plugin works with. Every field has a value there. Three functions connect them:

```go
// SetDefaults fills in what has a safe default. A budget has none.
func SetDefaults(a *RackPowerArgs) {
	if a.RackLabel == "" {
		a.RackLabel = "topology.example.com/rack"
	}
	if a.JobTimeout == nil {
		a.JobTimeout = &metav1.Duration{Duration: 30 * time.Second}
	}
}
```

```go
func toInternal(in *RackPowerArgs, out *config.RackPowerArgs) error {
	if in.DefaultBudgetWatts == nil {
		return errors.New("defaultBudgetWatts: Required value")
	}
	*out = config.RackPowerArgs{
		RackLabel: in.RackLabel, DefaultBudgetWatts: *in.DefaultBudgetWatts,
		Budgets: maps.Clone(in.Budgets), JobTimeout: in.JobTimeout.Duration,
	}
	return nil
}
```

Not everything should have a default. A wrong label or timeout is an inconvenience, and a wrong power budget can trip a breaker. So the budget is required, and a missing one stops the scheduler with `defaultBudgetWatts: Required value`.

The scheduler finds the type by its **name**. For the plugin `RackPower` it looks for the kind `RackPowerArgs` in the group `kubescheduler.config.k8s.io`. `apiVersion` and `kind` inside `args` are optional for this reason. The registration has a trap, because the scheduler uses **two schemes**: one decodes the file, the other fills in the defaults and converts the arguments.

```go
func init() {
	for _, s := range []*runtime.Scheme{schedscheme.Scheme, schedconfigv1.GetPluginArgConversionScheme()} {
		utilruntime.Must(config.AddToScheme(s))
		utilruntime.Must(v1.AddToScheme(s))
	}
}
```

If nothing is registered, the scheduler does not complain. It passes the raw bytes to your constructor as `*runtime.Unknown`. That is why `New` checks the type first:

```go
// New is called once per profile, before the informers start.
func New(ctx context.Context, obj runtime.Object, h fwk.Handle) (fwk.Plugin, error) {
	args, ok := obj.(*config.RackPowerArgs)
	if !ok {
		return nil, fmt.Errorf("want args of type RackPowerArgs, got %T", obj)
	}
	if err := args.Validate(); err != nil {
		return nil, err
	}
	p := &RackPower{args: args, handle: h, jobs: newLedger()}
	return p, p.watchJobs(ctx)
}
```

Validation belongs into the constructor, because an error there stops the start. These messages come from the tests:

| Mistake | Message (shortened at the front) |
|---|---|
| A field name with a typing error | `decoding args for plugin RackPower: strict decoding error: unknown field "defaultBudgetWats"` |
| No budget | `converting .Profiles[0].PluginConfig[0].Args into internal type: defaultBudgetWatts: Required value` |
| Timeout of 20 minutes | `initializing plugin "RackPower": jobTimeout: Invalid value: "20m0s": must be above 0 and at most 15m` |
| The plugin is listed twice | `plugin "RackPower" already registered as "PreFilterPlugin"` |
| The configuration is given to the normal kube-scheduler | `PreFilterPlugin "RackPower" does not exist` |

The third check prevents a silent surprise. The framework would shorten 20 minutes to 15 without a message.

I wrote the conversion and copy functions by hand, since there are only two types. For more of them use the generators, as scheduler-plugins does ([[03 - Code Generation and Typed Clients]]).

## The binary

```go
package main

import (
	"os"

	"k8s.io/component-base/cli"
	"k8s.io/kubernetes/cmd/kube-scheduler/app"

	_ "example.com/rackpower/apis/config/scheme"
	"example.com/rackpower/rackpower"
)

func main() {
	os.Exit(cli.Run(app.NewSchedulerCommand(app.WithPlugin(rackpower.Name, rackpower.New))))
}
```

That is all. `NewSchedulerCommand` is the complete kube-scheduler with all its flags, plugins, metrics and leader election. `WithPlugin` adds one entry to the registry. The import with the underscore registers the arguments, and forgetting it leads to the `*runtime.Unknown` case above. The binary has 111 MB in this build, with debug information.

A plugin in the registry does nothing by itself. It runs only in profiles that enable it. `multiPoint` enables it at every extension point that it implements, after the default plugins. For this plugin the position is good: cheap filters such as taints and node affinity run first and remove nodes before it is asked.

## Testing against a real API server

Unit tests cover the logic. They build a framework with all default plugins over a fixed picture of nodes and pods. In v1.38 two functions of `pkg/scheduler` do this without copying code from Kubernetes: `NewFrameworkComponents` and `NewFrameworkMap`. The latter accepts a snapshot of your own. The package `pkg/scheduler/testing` has builders for pods and nodes.

The queue, the events and the interplay with other plugins need the real scheduler. The tests start an API server and etcd, and run kube-scheduler **inside the test process**:

```go
// RunScheduler starts kube-scheduler inside the test, with the plugin, and stops it when the test ends.
func (c *Cluster) RunScheduler(t testing.TB, config string, plugin factory) {
	t.Helper()
	file := filepath.Join(t.TempDir(), "scheduler.yaml")
	config = strings.TrimSpace(config) + "\nclientConnection: {kubeconfig: " + c.Kubeconfig + ", qps: 5000, burst: 5000}\nleaderElection: {leaderElect: false}\n"
	if err := os.WriteFile(file, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	opts := options.NewOptions()
	opts.ConfigFile, opts.SecureServing = file, nil

	ctx, cancel := context.WithCancel(context.Background())
	cc, sched, err := app.Setup(ctx, opts, app.WithPlugin("RackPower", plugin))
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	cc.EventBroadcaster.StartRecordingToSink(ctx.Done())
	cc.InformerFactory.Start(ctx.Done())
	cc.DynInformerFactory.Start(ctx.Done())
	cc.InformerFactory.WaitForCacheSync(ctx.Done())
	cc.DynInformerFactory.WaitForCacheSync(ctx.Done())
	if err := sched.WaitForHandlersSync(ctx); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { defer close(done); sched.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		<-done
		cc.InformerFactory.Shutdown()
		cc.DynInformerFactory.Shutdown()
		cc.EventBroadcaster.Shutdown()
	})
}
```

This is the same `Setup` function that the binary uses, so the configuration file, the defaults and the plugin registration are tested too. Some details cost me time:

- **`app.Setup`, not `app.Run`.** `Run` registers its configuration under a fixed name once per process, so a second test in the same process fails. It also opens the port 10259.
- **New nodes have a taint.** The API server adds `node.kubernetes.io/not-ready:NoSchedule` to each Node that is created (admission plugin `TaintNodesByCondition`). In a cluster the node lifecycle controller removes it. Without that controller, the test must do it, or all pods stay pending.
- **Deleted pods stay.** A pod with a node is removed only after the kubelet has confirmed the end. Without a kubelet, set `terminationGracePeriodSeconds: 0`, or preemption never finishes.
- **Tests share the cluster.** The scheduler sees all nodes, so each test must remove its nodes and pods, and the tests run one after another.
- **Test bugs with changed copies.** In Go, a type that embeds `*RackPower` and replaces one method is a plugin with exactly one fault. All "left out in the test" rows in this chapter were made in this way:

```go
// deaf is RackPower with the pod event forgotten in EventsToRegister.
type deaf struct{ *rackpower.RackPower }

func (d deaf) EventsToRegister(ctx context.Context) ([]fwk.ClusterEventWithHint, error) {
	all, err := d.RackPower.EventsToRegister(ctx)
	return all[1:], err
}
```

The normal case, five pods of 1,500 W, one after another (which node of a rack is taken varies from run to run):

```text
p1 is on "a1", watts by rack: map[rack-a:1500]
p2 is on "b2", watts by rack: map[rack-a:1500 rack-b:1500]
p3 is on "a2", watts by rack: map[rack-a:3000 rack-b:1500]
p4 is on "b1", watts by rack: map[rack-a:3000 rack-b:3000]
p5: Unschedulable: 0/5 nodes are available: 1 node(s) had no rack label, 4 node(s) in a rack without enough power left. preemption: 0/5 nodes are available: 1 Preemption is not helpful for scheduling, 4 No preemption victims found for incoming pod.
```

`p1` goes to rack-a, because it has more power left. The fifth pod would fit into neither rack: 3,000 + 1,500 is more than 4,000, and more than 3,000.

## Profiles, and a second scheduler

One scheduler process can offer several profiles, and the pod chooses with `schedulerName`. The test adds an empty profile `default-scheduler` beside `rack-scheduler` and creates four pods:

| Pod | `schedulerName` | Watts | Result |
|---|---|---|---|
| `power` | `rack-scheduler` | 1,500 | Bound, budget respected |
| `web` | `default-scheduler` | none | Bound to the node without a rack label |
| `escape` | `default-scheduler` | 1,500 | Rejected: `5 Insufficient power.example.com/watts` |
| `nobody` | `rack-schedular` (typing error) | 1,500 | `Pending` without any condition and without any event |

`escape` shows the value of the extended resource. `nobody` is a general property of `schedulerName`: no scheduler feels responsible, so nobody writes anything.

### Two schedulers for the same nodes

You can also leave the default scheduler alone and run your binary beside it. The documentation is clear about the limits: separate instances do not coordinate and may make conflicting decisions such as overcommitting a node, and each instance should therefore work on its own set of nodes (Running multiple schedulers). Profiles in one process share the queue and the cache, and do not have this problem.

For a plugin with a budget of its own, the difference is easy to show. One rack has 4,000 W. A pod `t1` of 3,000 W has been placed by the first scheduler and waits at Permit. Then a pod `other` of 3,000 W arrives, for the second name:

| Second name served by | `other` | The rack carries in the end |
|---|---|---|
| A second scheduler process with the same plugin | Bound at once | 6,000 W |
| A second profile in the same process | Rejected | 3,000 W |

The place of `t1` exists only in the memory of the first scheduler. For CPU and memory, the kubelet checks again and refuses one of the pods. **For your own rule nobody checks again.** So the rule for a separate scheduler with this plugin is: every pod with watts goes through the same scheduler, and the racks belong to it alone. Pods without watts from other schedulers do not disturb the budget, but they compete for CPU, and that is why the documentation asks for separate nodes.

| | Replace the default scheduler | Second scheduler beside it |
|---|---|---|
| Decisions | One queue, one cache, no conflicts | Conflicts, unless the nodes are separate |
| Risk | A crash stops all scheduling | A crash stops only its own pods |
| Managed control planes | Usually impossible | Possible, it is an ordinary Deployment |
| Good for | The final state on clusters that you run yourself | The introduction, and separate GPU nodes |

## What the plugin costs

Scheduling cycles run one after another. Every microsecond in PreFilter or Score is therefore paid by all pods behind the current one.

### Per call

The benchmark calls the methods directly. Racks have 20 nodes, and each node has 10 pods. Values are medians of three runs of half a second each, on the machine named at the top:

| Method | 100 nodes | 1,000 nodes | 5,000 nodes |
|---|---|---|---|
| Stage 1 Filter, per node | 2.7 µs | 13.3 µs | 80.2 µs |
| PreFilter, once per pod | 4.0 µs | 47.1 µs | 343 µs |
| Filter, per node | 94 ns | 83 ns | 99 ns |
| Score, per node | 41 ns | 41 ns | 58 ns |
| Clone, per candidate in a preemption | 0.35 µs | 0.65 µs | 2.8 µs |

In stage 1 the cost **per node** grows with the number of nodes, so the cost per pod grows with its square. Afterwards Filter and Score are constant, and the only part that grows is one loop per pod.

### Per pod, calculated

With 5,000 nodes and default settings, the scheduler stops after 500 suitable nodes. If all of them fit:

```text
stage 1:    500 × 80.2 µs                         = 40.1 ms of CPU time per pod
RackPower:  343 µs + 500 × (99 ns + 58 ns)        =  0.42 ms of CPU time per pod
```

The calls per node are spread over up to 16 workers, so in the best case the 40 ms become 2.5 ms of waiting. PreFilter is not parallel. Its 343 µs count in full.

What does that mean for the rate? The project's own benchmark demands at least 680 simple pods per second on 5,000 nodes, which is 1.47 ms per pod. A scheduler that just reaches this would need 1.47 + 0.34 + 0.08 / 16 = 1.82 ms with the plugin, or about **550 pods per second**. That is a fifth less. It is an estimate: the reference machine is not mine.

### Per pod, measured

The second measurement runs the whole scheduler against the API server: 1,000 pods of 100 W, 1,000 nodes, client limits raised to 5,000 requests per second. The middle column is from the scheduler's own metric `scheduler_scheduling_algorithm_duration_seconds`. Six runs each, median and range:

| Scheduler | Decision per pod | All 1,000 pods bound in |
|---|---|---|
| Default plugins only | 0.94 ms (0.87 to 1.22) | 1.2 s |
| With stage 1 | 3.03 ms (2.70 to 3.71) | 3.4 s |
| With RackPower | 1.24 ms (1.03 to 1.42) | 1.6 s |

The plugin adds about 0.3 ms, which is more than the 0.1 ms that the single calls would suggest. The rest is work around the calls: one more plugin in each loop, one more list to normalise, memory that is no longer in the CPU's cache. I did not split it up further. The lesson is to measure the whole scheduler and not only your functions.

Whether this matters depends on your cluster. With the default client limit of 50 requests per second, the scheduler binds at most about 50 pods per second in the long run, and both versions of the plugin are far from being the bottleneck ([[01 - The Scheduler - Queue, Cycle and Framework]] has the calculation).

### If it is too slow

1. **Return `Skip`** for every pod that does not use the feature.
2. **Move work from Filter to PreFilter.** This was the step from stage 1 to stage 2.
3. **Let PreFilter name the nodes.** It may return a set of node names, and then only these are filtered. Nodes outside the set count as unresolvable, so preemption no longer considers them. For this plugin that would be wrong.
4. **Keep running sums** in an informer handler instead of adding them up in PreFilter. This would remove the 343 µs. But then you maintain a second copy of the scheduler's cache, with assumed pods and all their ways back. Do it only after a measurement demands it.

## Deploying it

The scheduler runs as a Deployment with its own ServiceAccount. The first three bindings follow the documentation (Configure Multiple Schedulers):

| Binding | To | Without it |
|---|---|---|
| ClusterRoleBinding | `system:kube-scheduler` | Cannot read pods and nodes, cannot bind |
| ClusterRoleBinding | `system:volume-scheduler` | Cannot work with volumes |
| RoleBinding in `kube-system` | Role `extension-apiserver-authentication-reader` | Cannot check client certificates of callers of its own port |
| Role and RoleBinding in `kube-system` | `get` and `update` on its own Lease | Never becomes leader |

The fourth one is specific to leader election. `system:kube-scheduler` allows changes only to the Lease named `kube-scheduler`. The documentation suggests adding your name to that ClusterRole. A Role of your own does the same without editing an object that Kubernetes manages:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: rack-scheduler-leader
  namespace: kube-system
rules:
  - apiGroups: ["coordination.k8s.io"]
    resources: ["leases"]
    resourceNames: ["rack-scheduler"]
    verbs: ["get", "update"]
```

The start of the binary under this ServiceAccount, first without this Role, gave the following log line (shortened). No pod was scheduled, and `/readyz` still answered `200 ok`:

```text
leases.coordination.k8s.io "rack-scheduler" is forbidden: User "system:serviceaccount:kube-system:rack-scheduler" cannot get resource "leases" in API group "coordination.k8s.io" in the namespace "kube-system"
```

With the Role, the waiting pod was bound about two seconds later. No other right was missing in the log. If your plugin reads further kinds, add rights to `list` and `watch` them. A scheduler that may not list a kind for which it has an informer does not start to schedule at all, because it waits for all informers first (derived from `cmd/kube-scheduler/app/server.go`).

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: rack-scheduler
  namespace: kube-system
spec:
  replicas: 2
  selector:
    matchLabels:
      app: rack-scheduler
  template:
    metadata:
      labels:
        app: rack-scheduler
    spec:
      serviceAccountName: rack-scheduler
      priorityClassName: system-cluster-critical
      affinity:
        podAntiAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            - topologyKey: kubernetes.io/hostname
              labelSelector:
                matchLabels:
                  app: rack-scheduler
      containers:
        - name: scheduler
          image: registry.example.com/rack-scheduler:v1.38.0-1
          args:
            - --config=/etc/rack-scheduler/scheduler.yaml
            - --v=2
          readinessProbe:
            httpGet:
              path: /readyz
              port: 10259
              scheme: HTTPS
          livenessProbe:
            httpGet:
              path: /livez
              port: 10259
              scheme: HTTPS
            initialDelaySeconds: 15
          resources:
            requests:
              cpu: 200m
              memory: 256Mi
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            runAsUser: 65532
            capabilities:
              drop: ["ALL"]
            seccompProfile:
              type: RuntimeDefault
          volumeMounts:
            - name: config
              mountPath: /etc/rack-scheduler
              readOnly: true
      volumes:
        - name: config
          configMap:
            name: rack-scheduler
```

- **Two replicas** with leader election. Only the leader schedules. `leaderElection.resourceName` must be your own name. With the default name `kube-scheduler`, your scheduler and the default one would compete for one Lease, and only one of them would work.
- **The failover was tested.** After a clean stop of the leader (SIGTERM), a new pod was bound by the second process about 2 seconds later. The old leader releases the Lease when it stops cleanly. After a crash the Lease has to expire first, 15 seconds by default ([[02 - Leader Election and Leases]]).
- **The configuration** comes from a ConfigMap with the key `scheduler.yaml`. In a Pod, leave out `clientConnection.kubeconfig`, and the scheduler uses its ServiceAccount. It reads the file only at the start, so a changed ConfigMap needs a restart of the Deployment.
- **Its own pods** use the default scheduler. Do not give them your `schedulerName`: after a total failure nobody could place the pod that repairs it.

The image contains only the binary:

```dockerfile
FROM golang:1.27.4 AS build
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -o /rack-scheduler ./cmd/scheduler

FROM scratch
COPY --from=build /rack-scheduler /rack-scheduler
ENTRYPOINT ["/rack-scheduler"]
```

If you **replace** the default scheduler of a kubeadm cluster instead, change the image in its static Pod manifest and mount the configuration file there ([[02 - Building a Cluster with kubeadm]]). A kubeadm upgrade writes this manifest again, so keep the change as a patch and pass it at every upgrade.

### Introducing it step by step

1. Deploy it as a second scheduler, for new nodes that only it uses. Keep other pods away with a taint.
2. Send a few pods to it, and watch the metrics below.
3. Move the remaining GPU pods. A running pod is not touched, only new pods are scheduled by the new rules.
4. The way back is the `schedulerName` in the pod templates. Pods that are already pending keep the old name, because the field cannot be changed. They must be created again.

## Upgrading with every minor release

kube-scheduler must not be newer than the API server, and it may be at most one minor version older (documented in the Version Skew Policy). So your build has a deadline: rebuild it for each minor release, after the control plane was upgraded and before the next upgrade.

To see how much changes, I pointed this module, written for v1.38.0, at the two releases before:

| Release | The plugin | The test helper |
|---|---|---|
| v1.37.4 | Compiles without a change | `undefined: scheduler.NewFrameworkComponents` |
| v1.36.8 | `undefined: fwk.AssignedPod`, `undefined: fwk.TargetPod` | The same as above |

Compile errors are the pleasant kind. A change of behaviour only shows in tests. The changelog of v1.38 has examples of both. Plugins that call `NominatedPodsForNode` must pass a logger now. And custom plugins are skipped when a deferred in-place resize is evaluated, unless they implement the new interface `RelevancePlugin`. For this plugin the default is right, since a resize cannot change watts.

The procedure:

1. Read the parts about scheduling in the changelog, and search it for "scheduler plugin" and "framework".
2. Run `hack/pin.sh v1.39.0` on a branch, then build and `go vet`.
3. Run all tests with the API server of the new version. The tests for wake-ups, preemption and timeouts matter most.
4. Compare the default plugins and weights. A new default Score plugin changes the balance that you calculated in stage 3.
5. Name the image after the Kubernetes version, for example `v1.38.0-1`. Then everybody can see whether it fits the cluster.

Patch releases matter too. A security fix in kube-scheduler reaches you only when you rebuild.

## When not to write one

A plugin is code in the control plane, with a release every few months. Go through this list first:

| Need | Use | Why not a plugin |
|---|---|---|
| Certain nodes for certain pods, or not together, or spread out | Affinity, taints, topology spread ([[03 - Placement - Affinity, Taints and Topology Spread]]) | It exists |
| Fuller nodes, or other weights | A profile with other arguments | Configuration is enough |
| A countable thing on **one** node | Extended resource, device plugin or DRA ([[08 - Devices, GPUs and Dynamic Resource Allocation]]) | The scheduler counts per node already |
| "Not yet": approval, quota, a licence | A scheduling gate and a controller | The decision needs no node, and the stock scheduler remains |
| Batch jobs with quota, queues, all-or-nothing | Kueue and similar ([[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]) | Fairness between teams is a much larger topic than Permit |
| The scheduler binary cannot be replaced, but its configuration can | An extender | See below |
| A finished plugin fits | `kubernetes-sigs/scheduler-plugins`, for example coscheduling | Less code to own, but its newest build is for Kubernetes v1.36 |

**Kubernetes itself** has gang scheduling behind the gate `GenericWorkload` (beta, off by default in v1.38). When it is on by default one day, stages 4 to 6 of this plugin should go.

**An extender** is an HTTP service that the unchanged scheduler calls. KEP-624 lists its limits: few points where it can act, JSON for every call, no notice when a pod is given up, and no access to the scheduler's cache. For our rule this means a second copy of all sums, and no Unreserve. [[01 - API Aggregation and Other Extension Points]] describes the interface.

**A gate and a controller** deserve a serious look, because they could meet most of our requirement with the stock scheduler. A controller watches gated pods, chooses the **rack**, adds a node affinity for it and removes the gate. The documentation allows this step: while a pod is gated, its node selector and node affinity may be made stricter (Pod Scheduling Readiness). One controller makes all decisions, so there is no race.

| | Gate and controller | Plugin |
|---|---|---|
| Binary and upgrades | An ordinary controller, any supported version | A build of kube-scheduler for each release |
| The rack is chosen | Before anyone knows whether a node there fits | Together with all other rules |
| If no node in the rack fits | The pod is stuck. Its affinity cannot be loosened, so it must be created again | Another rack is tried in the same cycle |
| Preemption for power | You write it yourself | Works, for victims on one node |
| Pods without watts | Not affected | Not affected |

If the racks are large and rarely full, I would start with the controller. The plugin is worth its price if power, CPU and GPUs are scarce at the same time and have to be weighed against each other. This is my judgement, not a documented rule.

> [!question] Verify your node autoscaler
> Node autoscalers simulate the scheduler to decide whether a new node would help. Cluster Autoscaler has a flag to change the settings of *in-tree* PreFilter and Filter plugins (`--scheduler-config-file` in its FAQ), and its image does not contain your plugin. Test what it does with a pod that waits for power or requests an extended resource that no node advertises, before you combine the two.

## Worked examples

> [!info] How these examples were built
> The steps follow tests that were run against the API server, with the plugin of this chapter. The internal steps between the visible results come from the source and from the scheduler's log at verbosity 5.

### Example 1: a job of three pods

Racks `rack-a` (4,000 W) and `rack-b` (3,000 W) are empty. The job `train` has three pods of 1,500 W.

| Step | What happens | Known / placed |
|---|---|---|
| 1 | `t1` is created. PreEnqueue: 1 of 3 pods. Gated, event `WaitingForJob` | 1 / 0 |
| 2 | `t2` is created. The same | 2 / 0 |
| 3 | `t3` is created. The informer handler counts 3 of 3 and calls `Activate` for all three | 3 / 0 |
| 4 | First pod. The job needs 4,500 W, and 7,000 W are left. It gets a node in `rack-a` (2,500 W left with the pod, against 1,500 W). Reserve. Permit: 1 of 3, wait | 3 / 1 |
| 5 | Second pod. The rest needs 3,000 W, and 5,500 W are left. `rack-b` has 1,500 W left with the pod, `rack-a` has 1,000 W. It gets `rack-b`. Permit: wait | 3 / 2 |
| 6 | Third pod. It needs 1,500 W. `rack-a` would keep 1,000 W, `rack-b` 0 W. It gets `rack-a` | 3 / 3 |
| 7 | Permit counts 3 of 3 and allows the two waiting pods. Three binding cycles write three bindings | 3 / 3 |

The result is 3,000 W in `rack-a` and 1,500 W in `rack-b`. In steps 4 to 6 the power balance decides, because the nodes are almost equal for the default plugins.

### Example 2: preemption, step by step

`low1` draws 3,000 W on `a1`, `low2` draws 1,000 W on `a2`, and the budget is 4,000 W. `urgent` asks for 2,500 W and has a higher priority.

1. PreFilter: `used[rack-a]` = 4,000. Filter: 4,000 + 2,500 is above 4,000 on both nodes. Both statuses are `Unschedulable`.
2. PostFilter runs `DefaultPreemption`. Both nodes are candidates, because the plugin said that eviction could help.
3. Node `a1`, on a copy: `RemovePod(low1)`, so `used` = 1,000. Filter: 1,000 + 2,500 = 3,500. It fits.
4. Node `a2`, on another copy: `RemovePod(low2)`, so `used` = 3,000. Filter: 5,500. It does not fit.
5. `a1` is nominated for `urgent`, and `low1` is deleted.
6. The deletion is an `AssignedPod` Delete event. The hint says `Queue`.
7. The next attempt tries the nominated node first and binds.

If the copies in steps 3 and 4 shared one map, both removals would apply to both nodes. The scheduler could then choose `a2`, evict `low2`, and find that 5,500 W still do not fit.

### Example 3: which weight?

A new rule says that racks should be balanced even against a preferred affinity, but never against a `PreferNoSchedule` taint, which is worth 300 points. The affinity is worth 200. For two racks with 2,200 W and 1,700 W left, one unit of weight is worth 23 points.

```text
beat the affinity:       weight > 200 / 23 =  8.7   so at least 9
stay below the taint:    weight < 300 / 23 = 13.04  so at most 13
largest possible gap:    100 points per unit of weight
```

With weight 9, a full rack against an empty one gives up to 900 points, far more than the taint. No single weight meets both conditions for every situation. If the taint must always win, it has to be `NoSchedule`, or the plugin must take part in the decision only as a tie-breaker with a small weight. This is the general limit of weights: they express strength, not order.

## Good practice

- **Keep the hard rule in Filter and the wish in Score.** Rule of thumb. A wish in Filter makes pods pending, a rule in Score is broken as soon as the cluster is full. Test: fill the cluster and see which of the two still holds.
- **Take the facts from the scheduler's cache.** Rule of thumb. Your own copy needs all paths of assumed, forgotten, terminating and restarted pods. Test: restart the scheduler with running pods and compare your numbers.
- **Write one test per event that must wake a pod.** Documented: plugins that can reject pods should implement `EnqueueExtensions`. Test: reject a pod, wait longer than the longest backoff (10 s), change one thing, and demand a binding within a second.
- **Treat `Unreserve` as the most important method.** Documented: it must be idempotent and may not fail. Test: delete a waiting pod, let the timeout run out, and let a binding fail.
- **Never block.** Documented for PreEnqueue. For the other methods of the scheduling cycle it follows from the serial loop. Network calls belong into PreBind, or better into a controller.
- **Return reasons that a user can act on**, without numbers that change per node. Rule of thumb. Test: read the event in a cluster with several full racks.
- **Run a plugin in exactly one place.** Rule of thumb, from the test with two schedulers. Two processes with the same budget add up to twice the budget.
- **Watch the timer metric.** Rule of thumb: an alert on any increase of `scheduler_pod_scheduled_after_flush_total` finds forgotten events in production.

## Failure modes

| Symptom or message | Cause | Fix |
|---|---|---|
| `PreFilterPlugin "RackPower" does not exist`, the scheduler does not start | The configuration is used with a binary without the plugin | Check the image. It also happens after a rollback to the stock image |
| `want args of type RackPowerArgs, got *runtime.Unknown` | The package that registers the arguments is not imported | Add the import with the underscore |
| `defaultBudgetWatts: Required value` | The plugin is enabled without arguments | Add `pluginConfig` |
| `unknown revision v0.0.0` during a build | A staging module without a `replace` line | `hack/pin.sh` |
| Condition reason `SchedulerError`, `reading "RackPower" from the cycle state: not found` | Only a part of the plugin is disabled | Enable or disable it with `multiPoint` |
| `returns an invalid score 3200, it should in the range of [0, 100] after normalizing` | NormalizeScore is missing | Implement ScoreExtensions |
| `N Insufficient power.example.com/watts` in your own profile | `ignoredResources` is missing | Add the argument of `NodeResourcesFit` |
| The same message in another profile | The pod has the wrong `schedulerName` | Intended. Correct the pod |
| `node(s) in a rack without enough power left`, although a high priority should evict pods | The victims would be on several nodes, or `PreFilterExtensions` is nil | The first is a limit of preemption, the second is a bug |
| A pod gets its place only after 5 minutes | An event is missing | Go through the table of rejections in stage 7 |
| `rejected due to timeout after waiting 30s at plugin RackPower`, again and again | A pod of the job fits nowhere | Look at the *other* pods of the job. One of them has the real reason |
| A job is `Pending` with only the event `WaitingForJob` | Fewer pods exist than the annotation says | Compare the annotation with the replicas of the job. A quota may prevent the rest. Pods that have already finished do not count |
| A pod is `Pending` with no event and no condition | Nobody serves its `schedulerName`, or a PreEnqueue plugin holds it silently | Check the name, then the metric for gated pods |
| `leases.coordination.k8s.io "rack-scheduler" is forbidden` | The Role for the Lease is missing | See the table of bindings |
| A rack is over its budget | Two schedulers, pods with a preset `nodeName`, or a lowered budget | The plugin only decides about new pods. It never evicts for a rule |

The last row is a property of all scheduler plugins. They act once, before the pod starts. If a budget is lowered afterwards, nothing happens until pods end. Evicting pods for a changed rule is the work of a controller or of the descheduler ([[04 - Cluster Add-ons - cert-manager, external-dns and Friends]]).

## Debugging

### Is it my plugin?

1. **Read the condition** `PodScheduled` of the pod. Reason `Unschedulable` with your text means that the plugin works and says no. Reason `SchedulerError` means a fault in a plugin or in an API call.
2. **No condition at all**: look at the events. If there is only `WaitingForJob`, it is PreEnqueue. If there is nothing, compare `schedulerName` with the profiles.
3. **`status.nominatedNodeName` is set, but the pod has no node**: it waits at Permit or in PreBind. In the test, a waiting pod had it at once.
4. **Raise the verbosity.** At `-v=5` the log shows each move between the queues with the event that caused it, for example `"Entity moved to an internal scheduling queue" ... event="AssignedPodDelete" queue="Backoff"`. I found the job that woke itself in these lines.

### Metrics that show your plugin

These lines are real, from the tested binary after five pods, with a token for the ClusterRole `system:monitoring`:

```text
scheduler_pending_pods{queue="unschedulable"} 1
scheduler_plugin_evaluation_total{extension_point="PreFilter",plugin="RackPower",profile="rack-scheduler"} 4
scheduler_plugin_evaluation_total{extension_point="Filter",plugin="RackPower",profile="rack-scheduler"} 20
scheduler_plugin_evaluation_total{extension_point="Score",plugin="RackPower",profile="rack-scheduler"} 10
scheduler_unschedulable_pods{plugin="RackPower",profile="rack-scheduler"} 1
```

The first pod was scheduled by the other replica, so this process counts four. The numbers can be checked: 4 pods × 5 nodes are 20 filter calls. Three pods were placed and scored on 4, 4 and 2 nodes, which makes 10.

| Metric (prefix `scheduler_`) | Stability | Question |
|---|---|---|
| `unschedulable_pods{plugin}` | Beta | How many pods does my plugin hold back now? |
| `plugin_evaluation_total{plugin,extension_point}` | Beta | How often is it called? Only for PreFilter, Filter, PreScore and Score |
| `plugin_execution_duration_seconds{plugin,extension_point}` | Beta | How long does it take? Sampled in about 10% of the cycles |
| `permit_wait_duration_seconds{result}` | Beta | How long do pods wait at Permit, and how does it end? |
| `queueing_hint_execution_duration_seconds{plugin,event,hint}` | Alpha | Which events reach my hints, and what do they answer? |
| `pod_scheduled_after_flush_total` | Alpha | Has the 5-minute timer rescued a pod? Should stay at 0 |

For numbers about your own rule, such as watts per rack, register further metrics in the plugin, or calculate them outside from the pods. The second way needs no new scheduler build.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Plugin interfaces | An example with `PreFilter(context.Context, *framework.CycleState, *v1.pod) error` (Scheduling Framework) | `PreFilter(ctx, CycleState, *Pod, []NodeInfo) (*PreFilterResult, *Status)`, and `CycleState` is an interface (`staging/src/k8s.io/kube-scheduler/framework/interface.go`) | Take the signatures from the source of your version |
| A new pod as an event | Hints run "every time a certain kind of event or change happens" (Scheduling Framework). The source comment on the resource `Pod` says that a newly created pod can trigger an add event | `UnscheduledPod` Add is sent only with the gate `GenericWorkload` (`pkg/scheduler/eventhandlers.go`). Tested | Call `Activate` from your own informer handler |
| Rights for leader election | Add your scheduler's name to the rule for `endpoints` and `leases` in `system:kube-scheduler` (Configure Multiple Schedulers) | The role has no rule for `endpoints` any more (`plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`) | A separate Role for the Lease is enough. Tested |

## Checklist

- [ ] I tried the built-in controls, a gate with a controller, and existing plugins, and I can say why they are not enough.
- [ ] Every rejection has the right code: could evicting pods help, or not?
- [ ] Filter and Score only read what PreFilter has prepared.
- [ ] `Clone` copies everything that `AddPod` and `RemovePod` change, and a test proves it.
- [ ] A test with priorities shows that preemption works with my Filter.
- [ ] The weight was calculated on an example with the default plugins.
- [ ] For each rejection there is an event, and for each event a test that frees something.
- [ ] A blocked job does not wake itself and take its places again and again.
- [ ] Everything that Reserve takes comes back after a timeout, a deletion and a failed binding.
- [ ] PreEnqueue tells the user what it is waiting for.
- [ ] Wrong arguments stop the start with a clear message.
- [ ] Only one scheduler process enforces the rule, and its nodes are its own.
- [ ] The build is pinned to one Kubernetes release, and the next rebuild has a date and an owner.
- [ ] Somebody gets an alert when the scheduler has no leader or the 5-minute timer rescues pods.

## Try it yourself

These need a throwaway cluster that you can afford to break, or only the test set-up of this chapter.

1. **A power reserve.** Add an argument that keeps a percentage of each budget free for pods above a certain priority. Decide which status code a low-priority pod gets, and observe what preemption does with your choice.
2. **Give up early.** In this chapter a waiting job keeps its places until the timeout, even if one of its pods has just been rejected for good. Use PostFilter to release it at once. Observe how much shorter other pods wait, and find a case in which giving up early is wrong.
3. **Budgets as objects.** Move the budgets into a custom resource and register its events. Raise a budget while pods are waiting, and measure how long they need. Then remove the scheduler's right to list the new kind, and observe the start.
4. **Break the copy.** Let `Clone` share the map. Run the unit tests, then the preemption tests with the race detector. Note which of them notice the fault.

## Sources

Kubernetes documentation, kubernetes.io, source of 2026-12-27:

- Scheduling Framework: `/docs/concepts/scheduling-eviction/scheduling-framework/`
- Running multiple schedulers: `/docs/concepts/scheduling-eviction/running-multiple-schedulers/`
- Configure Multiple Schedulers: `/docs/tasks/extend-kubernetes/configure-multiple-schedulers/`
- Pod Scheduling Readiness: `/docs/concepts/scheduling-eviction/pod-scheduling-readiness/`
- Pod Priority and Preemption: `/docs/concepts/scheduling-eviction/pod-priority-preemption/`
- kube-scheduler Configuration (v1): `/docs/reference/config-api/kube-scheduler-config.v1/`
- Resource Management for Pods and Containers: `/docs/concepts/configuration/manage-resources-containers/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Version Skew Policy: `/releases/version-skew-policy/`

Kubernetes Enhancement Proposals:

- KEP-624: Scheduling Framework
- KEP-4247: Per-plugin callback functions for efficient requeueing in the scheduling queue
- KEP-3521: Pod Scheduling Readiness
- KEP-5598: Opportunistic batching

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/kube-scheduler/framework/interface.go`, `types.go`, `cycle_state.go`; `staging/src/k8s.io/kube-scheduler/config/v1/types.go`
- `cmd/kube-scheduler/app/server.go`, `cmd/kube-scheduler/app/options/options.go`
- `pkg/scheduler/scheduler.go`, `schedule_one.go`, `algorithm.go`, `eventhandlers.go`, `framework_init.go`, `backend/queue/scheduling_queue.go`
- `pkg/scheduler/framework/runtime/framework.go`, `waiting_pods_map.go`, `registry.go`; `pkg/scheduler/framework/preemption/preemption.go`; `pkg/scheduler/framework/plugins/helper/normalize_score.go`
- `pkg/scheduler/apis/config/scheme/scheme.go`, `pkg/scheduler/apis/config/v1/conversion.go`, `defaults.go`
- `pkg/scheduler/metrics/metrics.go`, `pkg/kubelet/lifecycle/predicate.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`, `test/integration/scheduler_perf/misc/performance-config.yaml`
- `CHANGELOG/CHANGELOG-1.38.md`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects: the GitHub repository `kubernetes-sigs/scheduler-plugins` at tag v0.36.8 (`cmd/scheduler/main.go`, `apis/config/`, `pkg/coscheduling/`, `go.mod`); the FAQ of Cluster Autoscaler in the GitHub repository `kubernetes-sigs/cluster-autoscaler` (read 2026-12-28); the GitHub repository `kubernetes-sigs/controller-runtime` at tag v0.25.3 (`pkg/envtest`).

## Self-check questions

1. A Filter plugin returns `Unschedulable` for a pod that asks for more than the whole budget of any rack. The pod still cannot run. What is wrong with that?
2. Why does `Clone` copy the map `used`, but could share a map with the budgets?
3. Your plugin gives its favourite node 100 and the others 60. A preferred node affinity (weight 2) speaks for one of the others. Which weight does your plugin need to win?
4. A pod is rejected by your Filter. Two minutes later the obstacle disappears, and the pod is placed after another three and a half minutes. What do you suspect, which metric confirms it, and which test would have found it?
5. Why does the plugin count watts from the scheduler's cache, but the pods of a job in a ledger of its own?
6. The first pod of a job waits at Permit, and the scheduler crashes. What happens to its place, and to the ledger?
7. You run your scheduler beside the default one on the same nodes. Both respect CPU requests. Which mistake is corrected by somebody, and which one is not?
8. A team wants pods to start only after a budget approval by the finance department. Plugin or gate?

> [!success]- Answers
> 1. `Unschedulable` tells the scheduler that evicting pods could help. Preemption then examines nodes for nothing in every attempt. The code must be `UnschedulableAndUnresolvable`.
> 2. `AddPod` and `RemovePod` change `used` during the "what if" questions of preemption, which run in parallel. Nobody changes the budgets during a cycle, and sharing them is faster.
> 3. The affinity gives the other node 200 points. Your plugin gains 40 points per unit of weight. 5 × 40 = 200 is only a tie, so it needs 6, if all other scores are equal.
> 4. The event that removes the obstacle is not registered, or its hint answers `QueueSkip`. The 5-minute timer rescued the pod, and `scheduler_pod_scheduled_after_flush_total` has increased. A test that removes the obstacle and demands a quick binding would have found it.
> 5. The cache contains the requests of all bound and assumed pods, so the watts are complete. Which pods of a job have a reserved place could be read from it only by walking over all nodes. The ledger answers it at once, but it must be kept correct on every path.
> 6. The place existed only in memory, so it is free. The new process builds the ledger from the pod informer. The pod has no node, so it counts as existing but not placed, and the job is scheduled from the beginning.
> 7. If both fill the same CPUs, the kubelet refuses one of the pods. If your own rule is broken, for example the budget of a rack, no component checks it again.
> 8. A gate. The decision does not depend on a node, it can take days, and a gated pod costs no attempts. A plugin would add a build of the scheduler and gain nothing.

**Next:** [[02 - Writing Device Plugins and DRA Drivers]]
