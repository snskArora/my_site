#kubernetes #extending #internals

# Writing a Cloud Controller Manager

> [!abstract] What you will learn
> - What stops working in a cluster without a cloud controller manager (CCM), and when a smaller tool is the better answer.
> - What every method of the `k8s.io/cloud-provider` interface must return, who calls it, how often, and what the caller does with each answer.
> - How to write a complete provider in Go for an infrastructure of your own, in three stages.
> - Why one wrong "not found" deletes healthy nodes, and how to make that answer hard to give.
> - How to build load balancers that survive a kill after any step, without duplicates and without leftovers.
> - How to protect the cloud's API: 8 calls a minute instead of 2,400 for the same 100 nodes.
> - How to build the binary, add and disable controllers, limit its rights, and start it on a cluster where no node is usable yet.
> - What happens in an outage, at a change of leader, with two clusters of the same name, and during a migration.

## Summary

A cloud controller manager connects Kubernetes to the place where its machines live. You do not write the loops. The library `k8s.io/cloud-provider` brings four finished controllers, and you write the Go type that they ask: does this machine exist, what is its zone, build a load balancer, list the routes.

The first version is short. Stage 2 of this chapter has fewer than 140 lines, sets up nodes and gives Services an address. It also has these faults, all measured below:

1. **It deletes healthy nodes.** With a token for the wrong project, all 10 nodes of a test cluster were gone within 8 seconds.
2. **It builds a second load balancer at each restart**, and the Service gets a new address each time.
3. **It leaves paid objects behind** when it is killed at the wrong moment.
4. **It asks too much.** 100 nodes that are not ready cost 2,400 calls a minute.

Three rules remove these faults, and most of this chapter is about them:

- **"Not found" is a verdict, not an error code.** It needs proof. Every doubt must be an error, because an error makes the controllers wait and a "no" makes them delete.
- **Names carry the memory.** The provider remembers nothing. It finds each cloud object again by a name that it can compute from the Service.
- **The cloud's API is a shared and limited resource.** Ask once for many nodes, wait when told to wait, and end every call yourself.

What the four controllers do from the operator's side is in [[04 - The Built-in Controllers and the Cloud Controller Manager]]. The user's side of load balancers is in [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]. This chapter is the author's side.

## Do you need one?

Without a CCM, a cluster runs. It lacks the following:

| Missing | Effect | Smaller answer |
|---|---|---|
| Node data: provider ID, zone, region, instance type | No spreading over zones. Tools that compare provider IDs find no match | `--node-labels` and `--provider-id` on the kubelet, or a small controller that sets labels |
| Removal of Nodes whose machine is gone | They stay as `NotReady`, and their Pods wait for the slow path | Delete the Node in the script that deletes the machine |
| The shutdown taint | Kubernetes cannot tell "switched off" from "unreachable" | The `out-of-service` taint, set by hand |
| Services of type `LoadBalancer` | They stay pending | MetalLB, kube-vip, or a controller of your own with a `loadBalancerClass` |
| Routes for pod addresses | Pods on different nodes cannot talk, if the network plugin relies on such routes | Almost any network plugin, see [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] |

> [!tip] When is a provider worth it?
> **Rule of thumb:** write a CCM if machines come and go by an API that you control, and at least two rows of the table hurt. If you only need load balancers, write a normal controller for Services with a `loadBalancerClass` ([[04 - Writing Controllers with controller-runtime]]). It cannot delete a node by mistake. If machines are placed by hand and rarely change, set the labels at the kubelet and stop there.

One warning applies to half a solution. If the kubelets run with `--cloud-provider=external` and no CCM runs, every new node keeps the taint `node.cloudprovider.kubernetes.io/uninitialized`, and nearly nothing can be placed on it. The flag and the manager belong together.

### What was run

The cloud of this chapter is called Meadow. It is invented, and its HTTP API is part of the module as a program in memory. Everything else is real.

| Part | Tested with | Result |
|---|---|---|
| The provider alone | Wrong project (Nodes, balancers and the claim), interrupted deletion, 40 calls at the same time, foreign objects, long rate limits, with the race detector | Pass |
| The compiled manager against a real API server v1.38.0 | Life of a node and of a Service, false "not found" in five forms, a kill after every change in the cloud, an outage, a rate limit | Pass |
| Two managers | Leader stopped with `SIGTERM`, leader frozen in the middle of a creation | Pass |
| Rights | A whole life of a node and a Service with the shipped roles only, in both credential modes | Pass |
| Webhook in the library | Real API server, gate and flag on and off | Pass |

Go was 1.27.4, and all `k8s.io` modules were at v0.38.0. **Not run:** a kubelet, a scheduler, any container, a real cloud, and the Deployment as a Pod. The tests create the Nodes themselves and set their conditions. So the tests show what the manager does with a Node. They do not show that a kubelet would produce exactly this Node.

## The interface, read as an author

`cloudprovider.Interface` has ten methods. Six of them return another interface and a boolean. `false` means "I cannot do this", and the matching controller is then not started.

| Method | In v1.38 | Return |
|---|---|---|
| `Initialize(clientBuilder, stop)` | Called once, only in the leader, before any controller (a second time with `--enable-leader-migration`, for the second Lease). It must not block | Start your own goroutines here |
| `InstancesV2()` | The current form | Your nodes |
| `Instances()`, `Zones()` | The old form. `Zones` is marked as deprecated. Neither is asked if `InstancesV2` is supported | `nil, false` in new code |
| `LoadBalancer()` | Current | Your load balancers |
| `Routes()` | Current | Only if the network needs routes in the cloud |
| `Clusters()` | No controller of the library calls it | `nil, false` |
| `ProviderName()` | Used to build provider IDs in the old form | The name of `--cloud-provider` |
| `HasClusterID()` | Checked by the `main.go` that you copy, not by the library | `true` if your cloud objects carry the name of the cluster |

**Why was `Instances` replaced?** It asks for one fact at a time: ID, addresses, type, zone, each by name or by ID. Each question can be a call to the cloud. `InstanceMetadata` returns all of it at once.

There is one optional interface that you will want: `InformerUser`. If your type has a method `SetInformers`, the library hands you its shared informers, which are local copies of API objects that stay up to date. The provider can then look at Nodes without asking the API server.

> [!info] The client builder changed in v1.38
> `Initialize` receives a builder for Kubernetes clients. Its methods `Config` and `ConfigOrDie` are deprecated since v1.38. Use `Client` or `ClientOrDie` with a name of your own. With `--use-service-account-credentials` this name becomes a ServiceAccount.

### InstancesV2: who asks, and what your answer does

| Method | Caller | When | Workers |
|---|---|---|---|
| `InstanceMetadata` | `cloud-node-controller` | Once for each Node with the uninitialized taint, and after each error again with growing delays | `--concurrent-node-syncs`, 1 |
| `InstanceMetadata` | the same | **For every node** without the taint, at the start and then every `--node-status-update-frequency` (5 min), to refresh addresses | `--concurrent-node-status-updates`, same as above by default |
| `InstanceExists` | `cloud-node-lifecycle-controller` | Every `--node-monitor-period` (5 s) for each Node that is not `Ready: True` | `--concurrent-node-lifecycle-syncs`, 1 |
| `InstanceShutdown` | the same | Right after an `InstanceExists` that said `true` | the same |

Now the important part. The return values are instructions:

| Method | You return | The controller does |
|---|---|---|
| `InstanceExists` | `true, nil` | Asks `InstanceShutdown` |
| | `false, nil` | **Deletes the Node at once.** No second question, no waiting time |
| | any error | Logs it and asks again in 5 s |
| `InstanceShutdown` | `true, nil` | Adds the taint `node.cloudprovider.kubernetes.io/shutdown` with the effect `NoSchedule` |
| | `false, nil` | Nothing. The taint goes when the node is `Ready` again |
| | any error, also `NotImplemented` | Logs it and asks again |
| `InstanceMetadata` | data | Sets the provider ID, labels and addresses, and removes the taint |
| | data without a provider ID, and the Node has none | Error, the taint stays |
| | data without addresses | The labels are set. The addresses of the Node stay as they are |
| | any error, also `InstanceNotFound` | Tries again. During the address round: logs it, changes nothing |
| | `nil, nil` | New node: skipped without an error, the taint stays. **Address round: the manager crashes** |

`InstanceNotFound` has no special effect in `InstancesV2`. The old `Instances` interface used it to say that a machine is gone. In the new one only the boolean says so.

> [!danger] `false, nil` is a delete command
> Deleting the Node also removes the Pods of that node from the API after a short time, even if the machine runs. And a kubelet that is running does not create its Node again before it is restarted ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). So one wrong answer costs a node and a manual repair.

> [!warning] Never return `nil, nil` from `InstanceMetadata`
> `updateNodeAddress` in the node controller reads the addresses without checking for `nil`. A test of this chapter shows the result: `runtime error: invalid memory address or nil pointer dereference`. In a real manager this ends the process, and the address round runs again right after the restart, so it crashes again. Return an error, or an empty `InstanceMetadata`.

### LoadBalancer: who asks, and what your answer does

| Method | Called | What the answer means |
|---|---|---|
| `EnsureLoadBalancer` | For each new or changed Service of type `LoadBalancer`, and **for every one after each start of the manager** | Status: written to the Service. Error: event `SyncLoadBalancerFailed`, retry after 5 s, 10 s, up to 300 s. An `api.RetryError`: retry after exactly the time that it names. `nil` status without an error counts as an error |
| `UpdateLoadBalancer` | For every such Service when the set of usable nodes changes | Error: the controller calls `GetLoadBalancer`. After `exists=false` it drops the matter. Otherwise the Service goes back into the queue and is done with `EnsureLoadBalancer` |
| `GetLoadBalancer` | Before a deletion, and after a failed update | `exists=false`: **nothing is left to delete.** Before a deletion, the finalizer is removed |
| `EnsureLoadBalancerDeleted` | At a deletion or a change of the type, only if `GetLoadBalancer` said `true` | `nil`: the finalizer is removed. Error: retry |
| `GetLoadBalancerName` | Not called by the controllers of the library | For your own use |

Four consequences follow for your code:

- **`GetLoadBalancer` must say `true` as long as anything exists.** The comment in the interface suggests that `EnsureLoadBalancerDeleted` cleans up parts that a "get" does not see. Normally the controller never lets it: it asks first, and after a "no" it does not call the deletion. (It skips the question only for a Service that vanished without its finalizer while it still waited in the queue, or came back with a new UID.) If your load balancer is made of an address and a balancer, and only the address is left, the honest answer is `true`.
- **`UpdateLoadBalancer` must not create.** It runs in another goroutine than the work on Services, with a copy of the Service that may be old. The Service may be in the middle of its deletion.
- **`UpdateLoadBalancer` gets a context without an end** (`context.TODO()`). A cloud that never answers would block all node updates for ever. Set your own timeout.
- **`ImplementedElsewhere` must be returned bare.** The controller compares it with `==`. Wrapped in `fmt.Errorf`, it is an ordinary error.

A `RetryError` works only in `EnsureLoadBalancer`. On the way of a deletion the library puts the error into a new one as plain text, so the fixed time is lost and the growing delays apply.

### Routes: who asks, and what your answer does

The route controller calls `ListRoutes` every `--route-reconciliation-period` (10 s) and compares. It calls `CreateRoute` for each pod range of a Node without a route, and `DeleteRoute` for each route that lies inside `--cluster-cidr` and matches no Node. It makes up to 200 such calls at the same time. With the feature gate `CloudControllerManagerWatchBasedRoutesReconciliation` (beta since v1.38, off) it ignores this period and works when Nodes change, at most every 10 seconds.

- **What you list, it may delete.** Return only routes of this cluster. The filter must be a mark on the route in the cloud, not a guess.
- A route whose machine does not exist any more is returned with `Blackhole: true`. The controller then deletes it.
- A list that is cut short makes it create routes that exist. An empty list by mistake makes it try to create all of them.
- The result ends in the Node condition `NetworkUnavailable`.

## Stage 1: a manager for a cloud that can do nothing

A provider is a type, a name and a factory. This is a complete program:

```go
type cloud struct{}

func (cloud) Initialize(cloudprovider.ControllerClientBuilder, <-chan struct{}) {}
func (cloud) LoadBalancer() (cloudprovider.LoadBalancer, bool)                  { return nil, false }
func (cloud) Instances() (cloudprovider.Instances, bool)                        { return nil, false }
func (cloud) InstancesV2() (cloudprovider.InstancesV2, bool)                    { return nil, false }
func (cloud) Zones() (cloudprovider.Zones, bool)                                { return nil, false }
func (cloud) Clusters() (cloudprovider.Clusters, bool)                          { return nil, false }
func (cloud) Routes() (cloudprovider.Routes, bool)                              { return nil, false }
func (cloud) ProviderName() string                                              { return "meadow" }
func (cloud) HasClusterID() bool                                                { return true }

func init() {
	cloudprovider.RegisterCloudProvider("meadow", func(io.Reader) (cloudprovider.Interface, error) { return cloud{}, nil })
}

func main() {
	opts, err := options.NewCloudControllerManagerOptions()
	if err != nil {
		klog.Fatal(err)
	}
	cmd := app.NewCloudControllerManagerCommand(opts, open, app.DefaultInitFuncConstructors, names.CCMControllerAliases(), cliflag.NamedFlagSets{}, wait.NeverStop)
	os.Exit(cli.Run(cmd))
}
```

[`open` calls `cloudprovider.InitCloudProvider`. That function looks up the name of `--cloud-provider` and gives your factory the open file of `--cloud-config`, or `nil` if the flag is missing. A real `open` should also refuse a `nil` cloud, which is what an empty name returns.]

It starts, serves `/healthz` on its port, and says what it cannot do (test output, date and process ID cut):

```text
W core.go:55] failed to start cloud node controller: cloud provider does not support instances
W controllermanager.go:349] Skipping "cloud-node-controller"
W core.go:75] failed to start cloud node lifecycle controller: cloud provider does not support instances
W controllermanager.go:349] Skipping "cloud-node-lifecycle-controller"
E core.go:96] Failed to start service controller: the cloud provider does not support external load balancers
W controllermanager.go:349] Skipping "service-lb-controller"
W core.go:114] --configure-cloud-routes is set, but cloud provider does not support routes. Will not configure cloud provider routes.
W controllermanager.go:349] Skipping "node-route-controller"
```

This is a useful first step for two reasons. It proves that the build and the flags work. And it shows a trap: a manager that supports nothing is healthy, holds the Lease and does nothing. **Skipped controllers are only a warning in the log.** Look for them after each change of the provider.

## Stage 2: a provider for good days

### The cloud on the other side

Meadow has servers, addresses, balancers and routes behind a small HTTP API. It has the habits of real ones:

- Lists come in pages.
- Creating a load balancer needs two calls, first an address and then the balancer. The balancer is in the state `creating` for a while.
- Names of addresses and balancers are unique in a project. A second object with the same name is refused with 409.
- Each balancer has a version. A change can say "only if the version is still 4". Otherwise it is refused with 412.
- Too many calls are refused with 429 and the header `Retry-After`.
- An error of the API itself has a code in its body. An error page from a proxy in front of it has none.

If your infrastructure lacks unique names or conditional changes, you need a replacement, for example a lock on a tag. Find that out before you write the provider.

### The code

The part for nodes:

```go
func (c *Cloud) InstanceExists(ctx context.Context, node *v1.Node) (bool, error) {
	_, err := c.server(ctx, node)
	var e *meadow.Error
	if errors.Is(err, cloudprovider.InstanceNotFound) || errors.As(err, &e) && e.Status == http.StatusNotFound {
		return false, nil
	}
	return err == nil, err
}
```

And the part for load balancers, which keeps what it built in the map `c.lbs`:

```go
func (c *Cloud) EnsureLoadBalancer(ctx context.Context, cluster string, svc *v1.Service, nodes []*v1.Node) (*v1.LoadBalancerStatus, error) {
	name := fmt.Sprintf("%s-%s-%d", svc.Namespace, svc.Name, time.Now().UnixNano()) // names must be unique
	ip, err := c.api.CreateAddress(ctx, &meadow.Address{Name: name})
	if err != nil {
		return nil, err
	}
	lb := &meadow.Balancer{Name: name, AddressID: ip.ID}
	for _, p := range svc.Spec.Ports {
		lb.Rules = append(lb.Rules, meadow.Rule{Protocol: string(p.Protocol), Port: p.Port, TargetPort: p.NodePort})
	}
	for _, n := range nodes {
		lb.Targets = append(lb.Targets, strings.TrimPrefix(n.Spec.ProviderID, "meadow://"))
	}
	if lb, err = c.api.CreateBalancer(ctx, lb); err != nil {
		return nil, err
	}
	c.lbs[string(svc.UID)] = lb
	return &v1.LoadBalancerStatus{Ingress: []v1.LoadBalancerIngress{{IP: ip.IP}}}, nil
}
```

On a good day this works: nodes become usable, Services get an address, a deleted Service takes its balancer with it.

### Read it with what goes wrong

| Line of thought | What happens |
|---|---|
| "404 means that the server is gone" | It also means: wrong project, wrong path after an upgrade of the API, a proxy that lost its backend, a server so new that the API does not show it yet |
| "I keep the balancer in a map" | After a restart the map is empty. `EnsureLoadBalancer` is called for each Service and builds everything again |
| "The name needs a time stamp, because names must be unique" | This switches off the one thing that could have prevented the duplicate |
| "First the address, then the balancer, then remember both" | A kill between two steps leaves an object that nobody knows |
| "`GetLoadBalancer` looks into the map" | After a restart and before the next "ensure" it says `false`. The finalizer goes, the balancer stays |
| "An update is the same as an ensure" | Each new node builds at least one more balancer for each Service |

Measured with a Service that nobody touched, over three starts of the manager:

```text
RESULT stage2      address after each start [203.0.113.1 203.0.113.2 203.0.113.3], balancers in the cloud: 3
RESULT meadow-ccm  address after each start [203.0.113.1 203.0.113.1 203.0.113.1], balancers in the cloud: 1
```

`meadow-ccm` is the final version. The rest of the chapter builds it.

## The final provider

### Configuration that refuses to guess

```go
type Config struct {
	URL       string `json:"url"`
	TokenFile string `json:"tokenFile"`
	Project   string `json:"project"`
	Cluster   string `json:"cluster"`

	// Timeout ends one call. CallsPerSecond limits all of them together.
	Timeout        metav1.Duration `json:"timeout"`
	CallsPerSecond float64         `json:"callsPerSecond"`
	// CacheFor is how old an answer about a server may be.
	CacheFor metav1.Duration `json:"cacheFor"`
	// GoneAfter is how long a server must be missing before its Node may be deleted.
	// If more than ManyGone percent of the nodes are missing, GoneAfterMany counts instead.
	GoneAfter     metav1.Duration `json:"goneAfter"`
	GoneAfterMany metav1.Duration `json:"goneAfterMany"`
	ManyGone      int             `json:"manyGone"`
	// PendingRetry is the pause between two looks at a balancer that is being created.
	PendingRetry metav1.Duration `json:"pendingRetry"`
}
```

[The regular expression for the cluster name and the function that reads the file follow.] The file is read strictly: an unknown field is an error. Three choices matter:

- **`project` is written down although the token already decides it.** Two sources that must agree are the protection against the wrong token. With such a token every list is empty, so the provider would build all balancers again in the wrong project and forget the real ones. The method `rightProject` compares the two before every "no", before a server is matched by its name, and before the first change.
- **`cluster` must equal `--cluster-name`.** The library passes `--cluster-name` to your load balancer and route methods, and its default is `kubernetes`. Two clusters that both forget the flag share a name. The `main.go` below stops if the two values differ.
- **The factory makes no call and changes nothing.** It runs in every replica, also in those that never become leader. A cloud that is down must not keep the process from starting either.

> [!info] The token is read once
> This provider reads the token file at the start. After a change of the Secret, the Pods must be restarted. A provider for daily use should read the file again when the API answers 401.

### A client that waits in the right place

All calls pass through one function. It decides about time, limits and repetition, so that no method of the provider has to.

```go
// do repeats a call only after a 429, because then the API has surely not acted on it.
func (c *Client) do(ctx context.Context, op, method, path string, version int, in, out any) error {
	for try := 1; ; try++ {
		if err := c.turn(ctx); err != nil {
			c.Observe(op, "not_sent", 0)
			return err
		}
		start := time.Now()
		err := c.once(ctx, method, path, version, in, out)
		c.Observe(op, result(err), time.Since(start))
		var e *Error
		if !errors.As(err, &e) || e.Status != http.StatusTooManyRequests || try == 5 {
			return err
		}
	}
}

// turn waits until the API wants to hear from us again and until our own limit allows it.
func (c *Client) turn(ctx context.Context) error {
	for {
		c.mu.Lock()
		wait := time.Until(c.paused)
		c.mu.Unlock()
		if wait <= 0 {
			return c.Limit.Wait(ctx)
		}
		if wait > maxWait {
			return &Throttled{For: wait}
		}
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
```

[`once` sends one request with its own timeout, and `failure` reads `Retry-After`.]

| Problem | Answer |
|---|---|
| The library passes a context without an end | Each request has its own timeout, 10 s by default |
| The API says 429 | All calls of the process pause until the named time. The refused call is sent again, because the API has not acted on it |
| The pause is longer than 30 s | The caller gets an error. For `EnsureLoadBalancer` it becomes a `RetryError` with the time from the API |
| 500, timeouts, broken connections | **No repetition here.** After a timeout nobody knows whether the change was made. The controllers call again, and the provider looks first |
| A burst after a start | A limiter in the client. Set it below the limit of the cloud |

> [!example] The first version of this client stood still
> It gave each 429 back to the controller, as a `RetryError` with the right time. That looks correct. The test had 6 new Services, 3 workers and a cloud that allows 6 calls in 4 seconds. In two runs it was not finished after two minutes. In the run where the state was counted, 3 Services were ready and **the other 3 made no more progress**. After each pause, 3 workers used 2 calls each to look up what exists. That is exactly the limit. The call that would have created something was refused, and the next attempt started again with the look-ups. Now the client waits inside the call and repeats only that one. The same test ends after about 17 seconds.

A refusal deserves care because of the difference between two kinds of 404:

```go
// IsNotFound is true only if the API said so in its own words. A 404 of anything in between is an error like any other.
func IsNotFound(err error) bool { return is(err, http.StatusNotFound, "not_found") }
```

### Node initialisation

```go
// providerID is meadow://<region>/<server>. Version 0.x wrote meadow://<server>. Such Nodes keep it for life.
func providerID(s *meadow.Server) string { return Name + "://" + s.Region + "/" + s.ID }

func serverID(providerID string) (string, error) {
	rest, ok := strings.CutPrefix(providerID, Name+"://")
	if !ok {
		return "", fmt.Errorf("provider ID %q does not belong to %s", providerID, Name)
	}
	id := rest[strings.LastIndex(rest, "/")+1:]
	if !strings.HasPrefix(id, "srv-") {
		return "", fmt.Errorf("provider ID %q has no server ID", providerID)
	}
	return id, nil
}
```

```go
// find looks for the server of a Node. By name is only for Nodes that have no ID yet.
func (c *Cloud) find(ctx context.Context, node *v1.Node) (*meadow.Server, error) {
	if node.Spec.ProviderID == "" {
		if err := c.rightProject(ctx); err != nil {
			return nil, err // a server of the same name in another project would give the Node a wrong ID for life
		}
		all, err := c.api.ServersByName(ctx, node.Name)
		switch {
		case err != nil:
			return nil, err
		case len(all) == 0:
			return nil, fmt.Errorf("no server has the name %s: %w", node.Name, cloudprovider.InstanceNotFound)
		case len(all) > 1:
			return nil, fmt.Errorf("%d servers have the name %s", len(all), node.Name)
		}
		return all[0], nil
	}
	id, err := serverID(node.Spec.ProviderID)
	if err != nil {
		return nil, err
	}
	s, err := c.servers.get(ctx, id)
	if err != nil || s != nil {
		return s, err
	}
	s, err = c.api.Server(ctx, id) // newer than the list
	if meadow.IsNotFound(err) {
		return nil, fmt.Errorf("server %s: %w", id, cloudprovider.InstanceNotFound)
	}
	return s, err
}
```

**The provider ID** has the form `<provider>://<whatever you need>`. Think about it for a day, because you cannot take it back. The API server refuses every change of `spec.providerID`:

```text
Node "old" is invalid: spec.providerID: Invalid value: null: field cannot be modified once set
```

So a new format applies only to new nodes, and the provider must read all old formats for ever. `serverID` accepts both forms. Put into the ID what you need to find the machine without a search, such as the region, and nothing that can change, such as the host name. Other programs compare the string as a whole, among them Cluster API ([[10 - Cluster Lifecycle Tools and Distributions]]).

**The name is used once**, for a Node that has no ID yet. This needs a rule for your infrastructure: the kubelet's node name equals the name of the server. Two servers with one name are an error and not a coin toss. If users can choose server names freely, let your installer pass `--provider-id` to the kubelet. Then nothing is ever matched by name.

```go
func (c *Cloud) InstanceMetadata(ctx context.Context, node *v1.Node) (*cloudprovider.InstanceMetadata, error) {
	s, err := c.find(ctx, node)
	if err != nil {
		return nil, err
	}
	m := &cloudprovider.InstanceMetadata{
		ProviderID: providerID(s), InstanceType: s.Type, Zone: s.Zone, Region: s.Region, AdditionalLabels: map[string]string{},
	}
	for _, v := range []string{s.Type, s.Zone, s.Region} {
		if bad := validation.IsValidLabelValue(v); len(bad) > 0 {
			return nil, fmt.Errorf("server %s: %q cannot be a label: %s", s.ID, v, bad[0])
		}
	}
	if rack := s.Labels["rack"]; rack != "" && len(validation.IsValidLabelValue(rack)) == 0 {
		m.AdditionalLabels["meadow.example.com/rack"] = rack
	}
	for _, ip := range s.PrivateIPs {
		m.NodeAddresses = append(m.NodeAddresses, v1.NodeAddress{Type: v1.NodeInternalIP, Address: ip})
	}
	for _, ip := range s.PublicIPs {
		m.NodeAddresses = append(m.NodeAddresses, v1.NodeAddress{Type: v1.NodeExternalIP, Address: ip})
	}
	return m, nil
}
```

What to know about each field:

- **Labels are checked here.** The library writes everything in one update. One value that is not a valid label would fail the whole update, and the node would stay unusable without a hint at the field.
- **Zone and region are one-time decisions.** The library sets these labels at the initialisation and never refreshes them from the cloud. A server that moves to another zone needs a new Node.
- **`AdditionalLabels`** may hold your own keys. Keys in the `kubernetes.io` and `k8s.io` domains are dropped, and labels that exist already are not overwritten. The new alpha gate `CloudNodeAdditionalLabelsReconciliation` (v1.38, off) refreshes them later.
- **Addresses are refreshed every 5 minutes.** If the kubelet was started with `--node-ip`, that address must be in your list. Otherwise the initialisation fails and the taint stays. The host name that the kubelet reported is kept.

The result of the test, with the values from the cloud:

```text
providerID meadow://north/srv-00001
addresses [{InternalIP 10.0.0.2} {Hostname n1}]
labels map[beta.kubernetes.io/instance-type:m2.large failure-domain.beta.kubernetes.io/region:north failure-domain.beta.kubernetes.io/zone:north-b kubernetes.io/hostname:n1 meadow.example.com/rack:r1 node.kubernetes.io/instance-type:m2.large topology.kubernetes.io/region:north topology.kubernetes.io/zone:north-b]
taints [{node.kubernetes.io/not-ready  NoSchedule <nil>}]
```

The last taint does not come from the cloud. The API server adds it to each new Node, and it goes when the node is ready.

### Existence: a verdict with proof

This is the most dangerous method of a provider, so it is the longest.

```go
// InstanceExists answers false only with proof, because the caller then deletes the Node at once.
// Every doubt is an error: the caller logs it, does nothing, and asks again after --node-monitor-period.
func (c *Cloud) InstanceExists(ctx context.Context, node *v1.Node) (bool, error) {
	if node.Spec.ProviderID == "" {
		return false, fmt.Errorf("node %s has no provider ID, so nobody can say which server is its own", node.Name)
	}
	id, err := serverID(node.Spec.ProviderID)
	if err != nil {
		return false, err
	}
	s, err := c.servers.get(ctx, id)
	if err != nil {
		return false, err
	}
	if s != nil {
		c.missing.forget(id)
		return true, nil
	}
	if wait := c.mustWait(id); wait > 0 {
		return false, fmt.Errorf("server %s is missing, the Node may go in %s", id, wait.Round(time.Second))
	}
	if _, err := c.api.Server(ctx, id); err == nil {
		c.missing.forget(id)
		return true, nil
	} else if !meadow.IsNotFound(err) {
		return false, err
	}
	if err := c.rightProject(ctx); err != nil {
		return false, err
	}
	c.missing.forget(id)
	return false, nil
}
```

```go
// mustWait notes that a server is missing and returns how long that must go on.
func (c *Cloud) mustWait(id string) time.Duration {
	c.mu.Lock()
	lister := c.nodes
	c.mu.Unlock()
	nodes, err := lister.List(labels.Everything())
	if err != nil {
		return c.cfg.GoneAfterMany.Duration
	}
	since, count := c.missing.note(id, time.Now())
	after := c.cfg.GoneAfter.Duration
	if count > max(1, len(nodes)*c.cfg.ManyGone/100) {
		after = c.cfg.GoneAfterMany.Duration
	}
	return after - since
}
```

Six walls stand between a mistake and a deleted Node. Each of them stops something else:

| Wall | Stops |
|---|---|
| An unknown or foreign provider ID is an error | Nodes of another cloud or another tool in the same cluster |
| Only a 404 with the API's own code counts | Error pages of proxies, wrong paths |
| The list says only "present". Absence is checked again with a direct question | An old cache, a list that lags behind |
| The server must be missing for `goneAfter`, 1 minute by default | An API that shows new servers late, short faults |
| If more than `manyGone` percent of the nodes are missing, the time is `goneAfterMany`, 30 minutes by default | Faults of the whole API: an empty database, a lost region |
| The project of the token must be the configured one | A wrong token, which makes everything look deleted |

The new node is the case that people forget. **A Node is not ready in its first seconds**, so the lifecycle controller asks about it at once. If the cloud's API shows new servers with a delay, a provider without waiting time deletes the Node while the machine is still starting.

The test breaks the API in five ways while 10 nodes are not ready. All 10 servers exist and run. After 8 seconds, with a period of 1 second:

| Fault | Stage 2: Nodes deleted | Final: Nodes deleted |
|---|---|---|
| Token of another project | 10 | 0 |
| 404 page of a proxy | 10 | 0 |
| 500 from the API | 0 | 0 |
| API lost all servers | 10 | 0 |
| API lost one server for 2 s | 1 | 0 |

In 8 seconds the last wall is never reached, because the long waiting time does not end. A second test sets both times to zero. Then the last wall alone keeps the Node when the token is wrong: `the token belongs to project "p-2", not "p-1"`.

**What does it cost?** A server that was really deleted keeps its Node for a minute longer, and Pods on it are replaced a minute later. If you remove 30% of your machines at once, their Nodes stay for 30 minutes unless the tool that removes the machines also deletes the Nodes. That is the right side to be wrong on: a stale Node is an annoyance, a deleted healthy Node is an outage. But choose the numbers yourself, and give the metric `meadow_missing_servers` an alert.

**What it does not stop:** an API that reports one running server as deleted, in its own words, for longer than a minute. No provider can see through that.

### One list instead of many questions

```go
// serverCache holds one list of all servers. Many questions in a short time cost one call.
type serverCache struct {
	maxAge time.Duration
	load   func(context.Context) ([]*meadow.Server, error)

	mu   sync.Mutex // also held during the call, so that parallel callers share it
	at   time.Time
	byID map[string]*meadow.Server
	err  error
}

// get returns nil without an error if the server is not in the list.
// An error is kept for a while too. Otherwise each node would wait for its own timeout during an outage.
func (s *serverCache) get(ctx context.Context, id string) (*meadow.Server, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if time.Since(s.at) >= s.maxAge {
		all, err := s.load(ctx)
		s.at, s.err, s.byID = time.Now(), err, make(map[string]*meadow.Server, len(all))
		for _, x := range all {
			s.byID[x.ID] = x
		}
	}
	return s.byID[id], s.err
}
```

The lock is held during the call. That is on purpose: ten workers that ask at the same moment wait for one list. The error is cached too. Without that, during an outage each of 100 nodes would wait for its own timeout, one after the other.

Measured with 100 nodes, the default period of 5 s and a cache of 15 s. The list has two pages:

| | Stage 2 | Final |
|---|---|---|
| One address round, all nodes ready | 100 calls | 2 calls |
| 60 s with all nodes not ready | 2,400 calls | 8 calls |

The 2,400 are simple arithmetic: 100 nodes, 12 rounds, two questions. This load comes exactly when something is broken, for example when the API server of the cluster was away for a minute and all nodes are `Unknown`. **A provider without a cache attacks its own cloud in the worst moment.** Often the rate limit counts per account, so other tools suffer as well.

### Load balancers without memory

```go
// GetLoadBalancerName is the only link from a Service to its balancer. It needs no memory and never changes.
func (c *Cloud) GetLoadBalancerName(_ context.Context, cluster string, svc *v1.Service) string {
	return cluster + "-" + string(svc.UID)
}
```

```go
// parts finds what exists of a load balancer: the address, the balancer, both or nothing.
func (c *Cloud) parts(ctx context.Context, cluster string, svc *v1.Service) (*meadow.Address, *meadow.Balancer, error) {
	name := c.GetLoadBalancerName(ctx, cluster, svc)
	ip, err := c.api.Address(ctx, name)
	if err != nil {
		return nil, nil, err
	}
	lb, err := c.api.Balancer(ctx, name)
	if err != nil {
		return nil, nil, err
	}
	if ip != nil && !owned(ip.Tags, cluster, svc) || lb != nil && !owned(lb.Tags, cluster, svc) {
		return nil, nil, fmt.Errorf("%s exists in the cloud and belongs to somebody else", name)
	}
	return ip, lb, nil
}
```

```go
// GetLoadBalancer says that it exists as long as any part does. After a "no" the controller
// removes its finalizer and never calls EnsureLoadBalancerDeleted.
func (c *Cloud) GetLoadBalancer(ctx context.Context, cluster string, svc *v1.Service) (*v1.LoadBalancerStatus, bool, error) {
	ip, lb, err := c.parts(ctx, cluster, svc)
	if err != nil {
		return nil, false, err
	}
	if ip == nil && lb == nil {
		return nil, false, c.rightProject(ctx) // in another project nothing is ever found
	}
	return status(ip), true, nil
}
```

```go
func (c *Cloud) EnsureLoadBalancer(ctx context.Context, cluster string, svc *v1.Service, nodes []*v1.Node) (*v1.LoadBalancerStatus, error) {
	if err := c.claimed(); err != nil {
		return nil, err
	}
	want, err := wanted(svc, nodes)
	if err != nil {
		return nil, err
	}
	want.Name = c.GetLoadBalancerName(ctx, cluster, svc)
	want.Tags = meadow.Tags{Cluster: cluster, UID: string(svc.UID), Service: svc.Namespace + "/" + svc.Name}
	ip, lb, err := c.parts(ctx, cluster, svc)
	if err != nil {
		return nil, later(err)
	}
	if ip == nil {
		if ip, err = c.api.CreateAddress(ctx, &meadow.Address{Name: want.Name, Tags: want.Tags}); err != nil {
			return nil, later(err)
		}
	}
	want.AddressID = ip.ID
	switch {
	case lb == nil:
		lb, err = c.api.CreateBalancer(ctx, want)
	case !same(lb, want):
		want.ID, want.Version = lb.ID, lb.Version
		lb, err = c.api.UpdateBalancer(ctx, want)
	}
	if err != nil {
		return nil, later(err)
	}
	if lb.State != "active" {
		return nil, cloudapi.NewRetryError(fmt.Sprintf("balancer %s is still in the state %s", lb.ID, lb.State), c.cfg.PendingRetry.Duration)
	}
	return status(ip), nil
}
```

```go
// UpdateLoadBalancer changes the targets and nothing else. The Service may be an old copy, and the balancer
// may be in the middle of its deletion, so this call must never create anything.
func (c *Cloud) UpdateLoadBalancer(ctx context.Context, cluster string, svc *v1.Service, nodes []*v1.Node) error {
	if err := c.claimed(); err != nil {
		return err
	}
	_, lb, err := c.parts(ctx, cluster, svc)
	if err != nil {
		return err
	}
	if lb == nil {
		return fmt.Errorf("balancer of %s does not exist", klog.KObj(svc))
	}
	want := targets(nodes)
	if slices.Equal(lb.Targets, want) {
		return nil
	}
	lb.Targets = want
	_, err = c.api.UpdateBalancer(ctx, lb)
	return err
}
```

```go
// EnsureLoadBalancerDeleted removes the parts in the opposite order of their creation.
func (c *Cloud) EnsureLoadBalancerDeleted(ctx context.Context, cluster string, svc *v1.Service) error {
	if err := c.claimed(); err != nil {
		return err
	}
	ip, lb, err := c.parts(ctx, cluster, svc)
	if err != nil {
		return err
	}
	if lb != nil {
		if err := c.api.DeleteBalancer(ctx, lb.ID); err != nil && !meadow.IsNotFound(err) {
			return err
		}
	}
	if ip != nil {
		if err := c.api.DeleteAddress(ctx, ip.ID); err != nil && !meadow.IsNotFound(err) {
			return err
		}
	}
	return nil
}
```

**The name** is the cluster name and the UID of the Service. The UID is the ID that Kubernetes gives to each object. It does not change and is never used twice. A name made of namespace and name would be easier to read, but a Service that is deleted and created again would meet the balancer of its predecessor. The readable name goes into a tag. The library has a helper, `DefaultLoadBalancerName`, which is marked as deprecated: its names have no cluster in them.

**The tags** say who owns the object. The provider touches nothing with foreign tags, even if the name matches.

**The order** is fixed: address, balancer. Deletion goes backwards, because the cloud refuses to delete an address that is in use. After a kill at any point, the next call finds the parts by name and continues.

**The version** protects against the second goroutine. `UpdateLoadBalancer` and `EnsureLoadBalancer` can work on the same balancer at the same moment. Without the version, an update that read the old ports writes them back over the new ones. With it, the slower one gets 412, and the controller tries again. In one run of a test, 40 parallel calls led to 17 refusals and one correct balancer at the end.

**`wanted`** (not shown) computes the balancer from the Service and the Nodes alone, and refuses what this cloud cannot do: other protocols than TCP and UDP, a Service without node ports, and `spec.loadBalancerIP`. An error is visible as an event of the Service. Silence is not.

Two decisions about traffic are hidden in it:

- **The health check.** For `externalTrafficPolicy: Local`, the check must use `spec.healthCheckNodePort`, so that only nodes with a local Pod get traffic. For all others it uses port 10256 of kube-proxy with the path `/healthz`. A network plugin that replaces kube-proxy may not answer there ([[04 - Services and EndpointSlices]]).
- **`ipMode: Proxy`** in the status. This balancer sends traffic to node ports. With the default mode, `VIP`, kube-proxy sends traffic from inside the cluster directly to the Pods and past the balancer.

### Killed after every change

The test kills the manager with `SIGKILL` right after the cloud made a change and before the manager hears of it. Then it starts a new one, deletes the Service, and counts what is left. The numbers add up from row to row:

| Killed after | Stage 2 leaves | Final leaves |
|---|---|---|
| Creation of the address | 1 address | nothing |
| Creation of the balancer | 1 balancer, 2 addresses | nothing |
| Deletion of the balancer | 1 balancer, 3 addresses | nothing |
| Deletion of the address | 1 balancer, 3 addresses | nothing |

### Routes

```go
// ListRoutes returns only routes of this cluster. The controller deletes every route in the list that it does not need.
func (c *Cloud) ListRoutes(ctx context.Context, cluster string) ([]*cloudprovider.Route, error) {
	if err := c.claimed(); err != nil {
		return nil, err
	}
	routes, err := c.api.Routes(ctx, cluster)
	if err != nil {
		return nil, err
	}
	names, _, err := c.nodeServers()
	if err != nil {
		return nil, err
	}
	out := make([]*cloudprovider.Route, 0, len(routes))
	for _, r := range routes {
		node, ok := names[r.ServerID]
		out = append(out, &cloudprovider.Route{Name: r.ID, TargetNode: node, DestinationCIDR: r.Destination, Blackhole: !ok})
	}
	return out, nil
}
```

```go
func (c *Cloud) CreateRoute(ctx context.Context, cluster, _ string, route *cloudprovider.Route) error {
	_, servers, err := c.nodeServers()
	if err != nil {
		return err
	}
	id, ok := servers[route.TargetNode]
	if !ok {
		return cloudprovider.InstanceNotFound // not initialised yet
	}
	return c.api.CreateRoute(ctx, &meadow.Route{Cluster: cluster, Destination: route.DestinationCIDR, ServerID: id})
}
```

The error for a node without a server is harmless: the node is not initialised yet, and the next round comes in 10 seconds. If your network plugin has its own way between nodes, leave this file out and return `nil, false` from `Routes()`.

### A claim on the cluster name

All ownership rests on the cluster name. So what happens if two clusters use the same one? The load balancers survive, because the UIDs differ. The routes do not. In a test, two route controllers with the name `blue` and the same pod range ran for 3 seconds with a period of 200 ms. The cloud saw 30 created and 29 deleted routes. **Each cluster deletes the other's routes in every round**, because to each of them they are routes of `blue` without a Node.

The provider therefore claims the name before it changes anything:

```go
// Initialize runs only in the leader. It must not block, because no controller starts before it returns.
func (c *Cloud) Initialize(b cloudprovider.ControllerClientBuilder, stop <-chan struct{}) {
	kube := b.ClientOrDie("meadow-cluster-claim")
	ctx := wait.ContextForChannel(stop)
	go wait.PollUntilContextCancel(ctx, 5*time.Second, true, func(ctx context.Context) (bool, error) {
		ns, err := kube.CoreV1().Namespaces().Get(ctx, metav1.NamespaceSystem, metav1.GetOptions{})
		if err == nil {
			err = c.rightProject(ctx)
		}
		if err == nil {
			err = c.api.Claim(ctx, c.cfg.Cluster, string(ns.UID))
		}
		if err != nil {
			klog.ErrorS(err, "No balancer or route is changed until the cluster name is claimed", "cluster", c.cfg.Cluster)
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		c.claimErr = err
		return err == nil, nil
	})
}

// rightProject fails if the token belongs to another project. There, "not found" proves nothing.
func (c *Cloud) rightProject(ctx context.Context) error {
	project, err := c.api.Project(ctx)
	if err == nil && project != c.cfg.Project {
		err = fmt.Errorf("the token belongs to project %q, not %q", project, c.cfg.Project)
	}
	return err
}

// claimed must pass before anything is changed that belongs to a cluster name.
func (c *Cloud) claimed() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.claimErr != nil {
		return fmt.Errorf("cluster name %q: %w", c.cfg.Cluster, c.claimErr)
	}
	return nil
}
```

The holder is the UID of the namespace `kube-system`, which is a common way to identify a cluster. The claim is a small object in the cloud. If yours has nothing like it, use a tag on the network or a file in a bucket, as long as "create only if it does not exist" is possible. Every method that changes a balancer calls `claimed` first. For routes, `ListRoutes` does it, because the controller always lists before it changes anything. The second cluster then says:

```text
E provider.go:88] "No balancer or route is changed until the cluster name is claimed" err="meadow: 409 claimed: cluster name blue is held by another-cluster" cluster="blue"
```

A cluster that is restored from a backup of etcd keeps its UID and its claim. A cluster that is built anew under the old name does not. Someone must then release the claim, and that is a good moment for a human to look.

## The binary

### main.go

```go
func main() {
	opts, err := options.NewCloudControllerManagerOptions()
	if err != nil {
		klog.Fatal(err)
	}
	opts.KubeCloudShared.CloudProvider.Name = provider.Name

	var extra cliflag.NamedFlagSets
	period := extra.FlagSet("meadow").Duration("orphan-check-period", 10*time.Minute, "Time between two searches for cloud objects without a Service.")

	controllers := maps.Clone(app.DefaultInitFuncConstructors)
	controllers[orphanReporter] = app.ControllerInitFuncConstructor{
		InitContext: app.ControllerInitContext{ClientName: orphanReporter},
		Constructor: func(ic app.ControllerInitContext, c *config.CompletedConfig, cloud cloudprovider.Interface) app.InitFunc {
			return func(ctx context.Context, _ cmapp.ControllerContext) (controller.Interface, bool, error) {
				services := c.SharedInformers.Core().V1().Services()
				r := &orphans.Reporter{Cloud: cloud.(*provider.Cloud), Services: services.Lister(), Synced: services.Informer().HasSynced}
				go r.Run(ctx, *period)
				return nil, true, nil
			}
		},
	}
	cmd := app.NewCloudControllerManagerCommand(opts, open, controllers, names.CCMControllerAliases(), extra, wait.NeverStop)
	os.Exit(cli.Run(cmd))
}

func open(c *config.CompletedConfig) cloudprovider.Interface {
	shared := c.ComponentConfig.KubeCloudShared
	cloud, err := cloudprovider.InitCloudProvider(shared.CloudProvider.Name, shared.CloudProvider.CloudConfigFile)
	if err != nil {
		klog.Fatalf("Cannot open the cloud: %v", err)
	}
	m, ok := cloud.(*provider.Cloud)
	if !ok {
		klog.Fatalf("--cloud-provider must be %s", provider.Name)
	}
	if m.Cluster() != shared.ClusterName {
		klog.Fatalf("--cluster-name is %q and the cloud config says %q", shared.ClusterName, m.Cluster())
	}
	return m
}
```

What surrounds the command:

- **`names.CCMControllerAliases()`** lets users write the short old names `cloud-node`, `cloud-node-lifecycle`, `service` and `route`.
- **`maps.Clone`** because `app.DefaultInitFuncConstructors` is a variable of the library. The sample changes it in place, which works too, but then every user of the variable sees it.
- **The three imports with `_`** register JSON logs, metrics of the Kubernetes client and version information. Without the first, `--logging-format=json` is refused.
- **`wait.NeverStop`** means that nothing handles `SIGTERM`. The process ends at once and does not give back its Lease. See the section about leaders.

### A controller of your own

Each controller of the manager is a function that returns three values: an object for health checks, "started" and an error. An error ends the whole process. `false` leads to the log line `Skipping`.

The extra controller here, `meadow-orphan-reporter`, answers a question that the library never asks: **which cloud objects belong to no Service any more?** They appear if somebody removes a finalizer by hand, deletes a cluster without deleting its Services first, or if an old leader wakes up too late.

```go
// check reports an object that has no Service in two rounds in a row.
func (r *Reporter) check(ctx context.Context) {
	owned, err := r.Cloud.Owned(ctx) // the cloud first: whatever is in this list had a Service before the next line
	if err != nil {
		klog.ErrorS(err, "Cannot search for orphans")
		return
	}
	services, err := r.Services.List(labels.Everything())
	if err != nil {
		klog.ErrorS(err, "Cannot list Services")
		return
	}
	uids := map[string]bool{}
	for _, s := range services {
		uids[string(s.UID)] = true
	}
	suspects, n := map[string]bool{}, 0
	for name, tags := range owned {
		if uids[tags.UID] {
			continue
		}
		suspects[name] = true
		if r.suspects[name] {
			n++
			klog.InfoS("Cloud object without a Service", "name", name, "service", tags.Service)
		}
	}
	r.suspects = suspects
	count.Set(float64(n))
}
```

It reports and does not delete. An automatic clean-up would be one more program that turns a wrong answer into a loss, and here the wrong answer could be an empty list of Services. Two rounds in a row are required, because a Service that was just deleted can still have its balancer for a moment.

Real providers ship such extras often: node IP management, security groups, or a different load balancer controller. Everything in [[05 - Advanced Controller Design]] applies to them.

### Flags that decide something

| Flag | Default | What to do |
|---|---|---|
| `--cloud-provider` | empty | This `main.go` sets it to `meadow` |
| `--cluster-name` | `kubernetes` | **Always set it.** It is part of all ownership |
| `--controllers` | `*` | `*,-node-route-controller` disables one. A list without `*` starts only what it names |
| `--configure-cloud-routes` | `true` | `false` if the network plugin does its own routing. If it is `true`, the provider supports routes and `--cluster-cidr` is missing, the process exits |
| `--node-monitor-period` | 5 s | Each round asks for each node that is not ready |
| `--concurrent-service-syncs` | 1 | More if the creation of a balancer blocks for long. Better: return a `RetryError` and do not block |
| `--use-service-account-credentials` | `false` | See the section about rights |
| `--leader-elect` | `true` | Leave it on, even with one replica |
| `--bind-address`, `--secure-port` | `0.0.0.0`, 10258 | With host network, `127.0.0.1` hides the port from the network. Metrics are then readable only on the node |

`app.ControllersDisabledByDefault` is a set that you can change before you build the command. A controller in it starts only if it is named in `--controllers`.

### Webhooks in the framework: alpha, and withdrawn

The library can serve admission webhooks in the same process. KEP-2699 describes the idea: some clouds need a check at the creation of an object, for example for volumes. The feature gate `CloudControllerManagerWebhook` has been alpha and off since v1.27. **The KEP has the status `withdrawn`.** The code is still in v1.38.0, and it works, but do not build on it.

If you meet it in an existing provider, this is how it behaves:

- Only `app.NewBuilder()` can register a webhook. `NewCloudControllerManagerCommand` passes an empty list.
- It needs two switches, the gate and `--webhooks=*`. With the gate alone, nothing listens on the port. With the flag alone, the port is open and never answers. The API server would wait for its timeout.
- It listens in every replica, not only in the leader, on port 10260 by default.
- The library makes no `ValidatingWebhookConfiguration`. You do. Without a certificate of your own, it makes one for `localhost`, which a cluster cannot use.
- The command of the builder does not have `--logging-format`.

A handler looks like this:

```go
func checkService(req *admissionv1.AdmissionRequest) (*admissionv1.AdmissionResponse, error) {
	svc := &v1.Service{}
	if err := json.Unmarshal(req.Object.Raw, svc); err != nil {
		return nil, err
	}
	if svc.Spec.Type != v1.ServiceTypeLoadBalancer || svc.Spec.LoadBalancerClass != nil {
		return &admissionv1.AdmissionResponse{Allowed: true}, nil
	}
	if err := provider.Check(svc); err != nil {
		return &admissionv1.AdmissionResponse{Result: &metav1.Status{Message: "meadow: " + err.Error()}}, nil
	}
	return &admissionv1.AdmissionResponse{Allowed: true}, nil
}
```

With a real API server, a Service with SCTP was refused:

```text
admission webhook "service-check.meadow.example.com" denied the request: meadow: protocol SCTP is not supported
```

And with the manager stopped and `failurePolicy: Fail`, no Service could be created at all:

```text
Internal error occurred: failed calling webhook "service-check.meadow.example.com": failed to call webhook: Post "https://127.0.0.1:35207/check-service?timeout=5s": dial tcp 127.0.0.1:35207: connect: connection refused
```

This is the argument against the idea as a whole: a manager may be away for a minute, a webhook may not. Use a ValidatingAdmissionPolicy for simple checks, or a separate program ([[02 - Writing Admission Webhooks]]).

## The life of a node

The numbers in brackets are from the test, with `goneAfter: 4s` and a period of 1 second.

1. **Registration.** The kubelet with `--cloud-provider=external` creates its Node with the taint `node.cloudprovider.kubernetes.io/uninitialized=true:NoSchedule`.
2. **The server is not visible yet.** `InstanceMetadata` returns an error, the taint stays, and the controller tries again with growing delays. In the same seconds the lifecycle controller asks whether the machine exists. The Node has no provider ID, so the answer is an error.
3. **Initialisation.** One update sets the ID and the labels and removes the taint. A second request sets the addresses.
4. **Ready.** From now on the lifecycle controller asks nothing. The test counted no call in 3 seconds. Only the address round remains.
5. **Shutdown.** The node becomes `Unknown`, and the server is `stopped`. The Node gets the taint `node.cloudprovider.kubernetes.io/shutdown` (in the next round). Its Pods are not evicted by this taint.
6. **Start again.** The node is `Ready`, and the taint is removed.
7. **Deletion.** The server is gone. The Node is deleted after `goneAfter`, with an event (5 seconds after the server):

```text
E node_lifecycle_controller.go:173] error checking if node n1 exists: server srv-00001 is missing, the Node may go in 4s
E node_lifecycle_controller.go:173] error checking if node n1 exists: server srv-00001 is missing, the Node may go in 3s
E node_lifecycle_controller.go:173] error checking if node n1 exists: server srv-00001 is missing, the Node may go in 2s
E node_lifecycle_controller.go:173] error checking if node n1 exists: server srv-00001 is missing, the Node may go in 1s
I event.go:395] "Event occurred" object="n1" fieldPath="" kind="Node" apiVersion="v1" type="Normal" reason="DeletingNode" message="Deleting node n1 because it does not exist in the cloud provider"
```

The waiting time counts from the first question, and the first question comes when the node is no longer ready. That is 40 to 60 seconds after its last sign of life with default settings.

**A better way for planned removals:** the tool that deletes the machine drains the node, deletes the machine, and then deletes the Node itself. The lifecycle controller is the safety net for the rest.

## When the cloud or the manager is away

### The cloud does not answer

The test stops all answers of the cloud for 15 seconds. During that time a node becomes `Unknown`, a new node joins, one Service is created and another is deleted.

| | During the outage | After it |
|---|---|---|
| Existing balancer | Unchanged, traffic does not depend on the manager | |
| Node that is not ready | Stays. No verdict without an answer | Checked in the next round |
| New node | Keeps its taint | Initialised within 6 s |
| New Service | Pending, event `SyncLoadBalancerFailed` | Address within 6 s |
| Deleted Service | Waits at its finalizer | Gone within 6 s |
| Calls to the cloud | 22 or 23 in 15 s | |

After a long outage the recovery is slower than here, because the delays of a Service have grown to as much as 300 seconds. A restart of the manager resets them.

> [!warning] Do not connect the health check to the cloud
> `/healthz` of the manager must not fail when the cloud is down. The kubelet would restart the container again and again. Each restart asks for every Service once, and that is the worst traffic for a cloud that is just coming back.

### A restart

After each start the manager calls `EnsureLoadBalancer` once for every Service, and `InstanceMetadata` for every node. With 500 Services this provider makes about 1,000 look-ups, at 5 calls per second more than 3 minutes. New Services wait in the same queue. If that hurts, read all balancers of the cluster once at the start and answer the first round from that list.

The time stamps of missing servers are in memory only, so all waiting times start again. This is the safe direction.

### A change of leader

Two replicas share one Lease. Only the holder calls `Initialize` and runs controllers. The other one answers `/healthz` with `ok`.

| Test | Result |
|---|---|
| Leader stopped with `SIGTERM` | The process ends at once and the Lease still names it. A Service created right after that got its address **17 to 20 seconds** later (three runs) |
| Leader frozen after it created an address, before the balancer | The next leader finished the job after 15 to 18 seconds, with the same address |
| The frozen leader wakes up | It logs `leaderelection lost` and exits with status 1. Two Services, two balancers, no duplicate |

Most of the pause is the duration of the Lease, 15 seconds. The rest is the retry period and the start of the controllers. In v1.38, kube-controller-manager has an alpha gate to give the Lease back at its end. The gate appears in the help text of the CCM too, but no code of the library reads it.

**A Lease does not protect the cloud.** Between "I am the leader" and the arrival of a call at the cloud, any time can pass. The library says so in a comment: its new recovery mode blocks late writes to Kubernetes, but "cloud provider API calls are not gated", so the process always exits. Your protection is in the calls themselves: unique names and versions. They have one gap. If the old leader is frozen before its first call, and the Service is deleted before it wakes up, the late call creates an address that no Service owns. A test shows it: the next leader finds nothing, lets the Service go, and then an address and a balancer appear. Only the orphan report finds them. More in [[02 - Leader Election and Leases]].

## Rights

The shipped rules allow this and nothing else:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: meadow-ccm
rules:
  - apiGroups: [""]
    resources: [nodes]
    verbs: [get, list, watch, update, patch, delete]
  - apiGroups: [""]
    resources: [nodes/status]
    verbs: [patch]
  - apiGroups: [""]
    resources: [services]
    verbs: [list, watch]
  - apiGroups: [""]
    resources: [services/status]
    verbs: [patch]
  - apiGroups: [""]
    resources: [events]
    verbs: [create, patch]
  - apiGroups: [""]
    resources: [namespaces]
    resourceNames: [kube-system]
    verbs: [get]
```

| Rule | Who needs it |
|---|---|
| `nodes`: `update`, `patch` | Node controller: ID, labels, taints |
| `nodes`: `delete` | Lifecycle controller. The heaviest right in the list |
| `nodes/status`: `patch` | Addresses, and the condition of the route controller |
| `services/status`: `patch` | Address **and finalizer**. The library writes both through the `status` subresource, so the manager needs no right to change `services` itself |
| `events` | All |
| `namespaces`, only `kube-system`: `get` | The claim of this provider |

Beside the ClusterRole, the manager needs these:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: meadow-ccm-leader
  namespace: kube-system
rules:
  - apiGroups: [coordination.k8s.io]
    resources: [leases]
    verbs: [create]
  - apiGroups: [coordination.k8s.io]
    resources: [leases]
    resourceNames: [cloud-controller-manager]
    verbs: [get, update]
```

`create` stands alone, because RBAC cannot limit a creation to a name. The file also binds the ServiceAccount to the Role `extension-apiserver-authentication-reader` in `kube-system` and to the ClusterRole `system:auth-delegator`. Both are for the port of the manager: with them it can ask the API server who is calling and whether the caller may read `/metrics`.

The test ran a whole life of a node and a Service with a token of this ServiceAccount, with leader election and routes. The log contained no `forbidden`.

**One ServiceAccount per controller.** With `--use-service-account-credentials=true` the manager creates a ServiceAccount for each client name and uses its token. Then the audit log shows which controller did what. For the names `node-controller`, `service-controller` and `route-controller`, the API server brings finished ClusterRoles (`system:controller:node-controller` and so on). In exchange, the manager needs these rights:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: meadow-ccm-accounts
  namespace: kube-system
rules:
  - apiGroups: [""]
    resources: [serviceaccounts]
    verbs: [get, create]
  - apiGroups: [""]
    resources: [serviceaccounts/token]
    resourceNames: [node-controller, service-controller, route-controller, meadow-cluster-claim]
    verbs: [create]
```

Note what the second rule means: **who can make tokens for an account has all its rights.** The rule must therefore name the accounts. The manager's own list from above can then shrink to what the informers and the election need. The test of this mode kept the long list, so it does not prove the shorter one. A controller with a name of your own, such as `meadow-cluster-claim`, needs a role of your own.

**The token of the cloud** deserves the same care. It can probably delete machines. Give it a project of its own, only the needed actions, and no machines of other clusters.

## Deployment on a new cluster

The first node of a cluster waits for the manager, and the manager is a Pod that waits for a node. The manifest must break this circle at several points:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: meadow-ccm
  namespace: kube-system
spec:
  replicas: 2
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 0
      maxUnavailable: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: meadow-ccm
  template:
    metadata:
      labels:
        app.kubernetes.io/name: meadow-ccm
    spec:
      serviceAccountName: meadow-ccm
      priorityClassName: system-cluster-critical
      hostNetwork: true
      dnsPolicy: Default
      nodeSelector:
        node-role.kubernetes.io/control-plane: ""
      tolerations:
        - key: node.cloudprovider.kubernetes.io/uninitialized
          operator: Exists
          effect: NoSchedule
        - key: node-role.kubernetes.io/control-plane
          operator: Exists
          effect: NoSchedule
        - key: node.kubernetes.io/not-ready
          operator: Exists
          effect: NoSchedule
        - key: node.kubernetes.io/network-unavailable
          operator: Exists
          effect: NoSchedule
      affinity:
        podAntiAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            - topologyKey: kubernetes.io/hostname
              labelSelector:
                matchLabels:
                  app.kubernetes.io/name: meadow-ccm
      containers:
        - name: manager
          image: registry.example.com/meadow-ccm:v1.38.0
          args:
            - --cloud-provider=meadow
            - --cloud-config=/etc/meadow/config/cloud.yaml
            - --cluster-name=blue
            - --cluster-cidr=10.244.0.0/16
            - --configure-cloud-routes=true
            - --bind-address=127.0.0.1
          env:
            - name: KUBERNETES_SERVICE_HOST
              value: api.blue.example.com
            - name: KUBERNETES_SERVICE_PORT
              value: "6443"
          livenessProbe:
            httpGet:
              scheme: HTTPS
              host: 127.0.0.1
              path: /healthz
              port: 10258
            initialDelaySeconds: 20
            timeoutSeconds: 10
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
          securityContext:
            runAsNonRoot: true
            runAsUser: 65532
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: [ALL]
            seccompProfile:
              type: RuntimeDefault
          volumeMounts:
            - name: config
              mountPath: /etc/meadow/config
              readOnly: true
            - name: token
              mountPath: /etc/meadow/token
              readOnly: true
      volumes:
        - name: config
          configMap:
            name: meadow-ccm
        - name: token
          secret:
            secretName: meadow-ccm-token
```

| Setting | What it prevents |
|---|---|
| Toleration for `uninitialized` | The manager waits for a node that waits for the manager |
| Toleration for `control-plane` | It cannot run where it belongs |
| Tolerations for `not-ready` and `network-unavailable` | The network plugin is not there yet, or it waits for routes that this manager makes |
| `hostNetwork: true` | A Pod without a network plugin has no address |
| `KUBERNETES_SERVICE_HOST` with the outside address of the API server | The address of the Service `kubernetes` works only after kube-proxy or its replacement has started, and those may wait for the node's addresses |
| `dnsPolicy: Default` | With host network, the Pod uses the DNS of the node. The cluster's DNS runs on nodes that this manager must prepare |
| `priorityClassName` | Ordinary Pods push it away |
| `maxSurge: 0` and anti-affinity | Two copies on one node would want the same port |

A test removes each toleration in turn and asks the scheduler's own function whether a fresh node would still be accepted. All four are needed. The Deployment as a whole was only checked by the API server, not run.

A static Pod on the control plane is the other common way. It avoids the scheduler, but it needs its kubeconfig and the cloud token as files on the node.

**Versions.** The provider's version follows Kubernetes: a manager built with the v0.38 libraries belongs to v1.38. The version skew policy allows a cloud-controller-manager to be one minor version older than the API server, and never newer. So upgrade the API server first ([[06 - Upgrades, Version Skew and API Deprecations]]).

## Moving to a provider

### From no provider

Existing Nodes were registered without the taint. The node controller does not initialise them, with or without a manager. The test shows it, and also a way out that needs no new registration:

```text
before: provider ID "", zone "", addresses [{InternalIP 10.0.0.2}]
after:  provider ID "meadow://north/srv-00001", zone "north-b", addresses [{InternalIP 10.0.0.2}], taints [{node.kubernetes.io/not-ready  NoSchedule <nil>}]
```

Between the two lines, the test added the taint `node.cloudprovider.kubernetes.io/uninitialized=true:NoSchedule` by hand. That is how a new Node asks for initialisation, and it works for an old one too. The effect is `NoSchedule`, so running Pods stay.

The first line shows one more thing: the addresses are already those of the cloud. **The address round treats every Node without the taint, also those that the provider never adopted.** So a wrong address list damages old nodes a moment after the first start.

A careful order (derived from the behaviour above, not tested with a kubelet):

1. Compare the names of all Nodes with the names in the cloud. Every Node must have exactly one server.
2. Start the manager with `--controllers=cloud-node-controller` only. Nothing can be deleted and no load balancer is built.
3. Change one kubelet to `--cloud-provider=external` and restart it. Then add the taint to its Node. Check the ID, the labels and the addresses. Go on with the others.
4. Look at Pods and volumes that select a zone. A new zone label can make a Pod unschedulable at its next start.
5. Enable the lifecycle controller. Watch the log for a day with a large `goneAfter`.
6. Enable load balancers. **Every Service of type `LoadBalancer` without a class is now yours**, also those that another tool serves today. Give those a `loadBalancerClass` before. The field can only be set when the type becomes `LoadBalancer`, so an existing Service must be changed to another type and back, or created again.

### From an in-tree provider or from another CCM

Kubernetes v1.38 contains no cloud provider any more, so there is nothing left to migrate from inside. The history is in [[04 - The Built-in Controllers and the Cloud Controller Manager]]. If you replace one CCM by another, three things must fit: the format of the provider IDs, because Nodes keep them for life, the names of the load balancers, and the Lease, so that the two never work together. Stop the old one first. Running nodes and balancers do not notice the gap.

## Where others stand

### Managed platforms

| Platform | What the vendor says |
|---|---|
| EKS | Amazon runs the AWS cloud controller manager in the control plane. It writes instance type and zone labels, and network topology labels on some instance types. The latter are written once, at registration |
| AKS | The cloud controller manager is one of the control plane components that Azure operates |
| GKE | The changelog for 1.38 lists `cloud-controller-manager` as a component with its own version |
| MicroK8s | There is none. A Service of type `LoadBalancer` stays pending without an add-on such as `metallb` |

On the managed platforms you neither see its log nor set its flags. You see its events on Services and Nodes. Load balancers often come from a second controller there. See [[01 - EKS - What Differs]], [[03 - GKE and AKS - What Differs]] and [[02 - MicroK8s - What Differs]].

### A reading guide to small providers

These were read at the given tag. They are good because they answer one question each in a different way.

| Project and tag | Read | What to learn |
|---|---|---|
| `k3s-io/k3s` v1.37.4+k3s1 | `pkg/cloudprovider/instances.go`, `loadbalancer.go` | A provider without a cloud. `InstanceExists` is always `true`. The addresses come from annotations that the node wrote. The balancer is a DaemonSet, and "ensure" returns `ImplementedElsewhere` |
| `kube-vip/kube-vip-cloud-provider` v0.0.13 | `pkg/provider/loadBalancer.go` | Only addresses from a pool. All state is in the Service itself, so nothing can be left behind |
| `sergelogvinov/proxmox-cloud-controller-manager` v0.16.2 | `pkg/proxmox/instances.go` | Virtual machines on your own hosts. If the host is not reachable, the machine counts as existing. Foreign provider IDs count as existing too |
| `siderolabs/talos-cloud-controller-manager` v1.14.1 | `pkg/talos/instances.go` | It asks the operating system of each node instead of a cloud. It answers `true` in nearly all cases, and also during the first time after registration |
| `hetznercloud/hcloud-cloud-controller-manager` v1.39.3 | `internal/instance/instances.go`, `internal/cache` | A full provider. A cache with three modes: all servers, one server, off. An error if the same name exists as a virtual and as a physical server |
| `kubernetes/cloud-provider-openstack` v1.37.1 | `pkg/openstack/loadbalancer.go` | Years of experience with names: old name formats are still found, and balancers are renamed after a change of the cluster name |
| `kubernetes-sigs/cloud-provider-kind` v0.12.0 | `pkg/provider`, `pkg/loadbalancer` | Balancers as containers on a developer's machine. Good for trying Services, not a model for "not found" |

Note how the providers for bare metal treat existence: **if there is no reliable source, they say `true`.** A physical server does not disappear by an API call. Then a human deletes the Node, and that is a sound design.

## Tests

| Test | What it proves | What it does not prove |
|---|---|---|
| Provider alone against the fake cloud | Each decision: proof, ownership, repetition | That the library calls it as you think |
| Compiled manager against a real API server (envtest) | The library, the flags, the rights, the writes to Kubernetes | Anything about kubelets, the scheduler or traffic |
| Kill after each change in the cloud | No duplicates and no leftovers at any point where a change was made | A crash of the cloud in the middle of a call |
| Frozen leader | Unique names and versions hold while two leaders overlap | Every possible order of calls. One order leaves an orphan, see the section about leaders |
| Fake cloud as a whole | Your assumptions about the cloud, consistently | That the assumptions are true |

The last line is the largest gap. Write a small set of tests that runs against the real API in an empty project: does a second object with the same name fail, how late does a new server appear in the list, what does a wrong token return? Run it regularly, because the API changes without asking you.

Three details about envtest. It has no kubelet, so the test creates each Node with the taint and sets `Ready` itself. It has no garbage collector and no controllers, so nothing else touches your objects. And a manager works on all Nodes of the cluster, so these tests must run one after the other or in clusters of their own. Give the manager an explicit `--kubeconfig`, so that a test can never reach the cluster in your default file.

## Worked examples

### Example 1: reading a Service that stays pending

`kubectl describe service web` shows these events (messages from the test, address shortened):

```text
Normal   EnsuringLoadBalancer    Ensuring load balancer
Warning  SyncLoadBalancerFailed  Error syncing load balancer: failed to ensure load balancer: balancer lb-00003 is still in the state creating
Normal   EnsuredLoadBalancer     Ensured load balancer
```

The warning is not a fault. The provider returned a `RetryError`, and the library makes a warning out of every error. That is why the text of the error matters: it should tell the user whether to wait or to act. If there is no event at all, no controller feels responsible: look for a `loadBalancerClass`, for `Skipping "service-lb-controller"` in the log, or for a missing leader.

### Example 2: how many calls will my cluster make?

A cluster with 300 nodes, 60 Services, a cloud with 100 entries per page, and default periods:

| Cause | Without a list | With a list and a cache of 15 s |
|---|---|---|
| Address round, every 5 min | 300 calls | 3 calls |
| All nodes not ready, per minute | 300 × 12 × 2 = 7,200 | 4 lists × 3 pages = 12 |
| Restart, Services | 60 × look-ups | 60 × 2 = 120 |
| Routes, per minute | 6 lists × 3 pages = 18 | the same |
| One node joins | 2 × 60 updates of balancers | 60 × 2 look-ups, then 60 × 3 = 300 in all |

The last line is the one that people miss: **each new node touches every balancer, and it does so twice.** The Node first appears without a provider ID, so this provider looks and changes nothing. When the ID is set, it looks again and writes. A test with 10 Services counted 20 calls and then 30. With an autoscaler that adds 20 nodes one by one, this is the largest load of all. The numbers are calculated. Measure your own with the metric of the client.

### Example 3: a Node vanished. Was it us?

1. `kubectl get events --field-selector reason=DeletingNode` in the namespace `default`. Events of Nodes are stored there. If there is one, the lifecycle controller did it.
2. The log of the leader shows how the provider came to its verdict. This provider writes a line for each round of waiting.
3. The metric `cloud_node_lifecycle_controller_cloud_provider_calls_total` counts answers. From the rights test, an existing server that was removed later:

```text
cloud_node_lifecycle_controller_cloud_provider_calls_total{operation="instance_exists",result="error"} 4
cloud_node_lifecycle_controller_cloud_provider_calls_total{operation="instance_exists",result="instance_not_found"} 1
```

`instance_not_found` equals one deleted Node each. An alert on "more than a few in ten minutes" is cheap.

4. If the machine runs, restart its kubelet. Only then does it register again.

## Good practice

- **Documented:** treat the Service and the Nodes that you receive as read-only. They come from a shared cache.
- **Documented:** return a `RetryError` while a balancer is being built, instead of blocking a worker.
- **Documented:** use `InstancesV2`. `Zones` is not called if you do.
- **Documented:** keep the manager's version equal to the minor version of Kubernetes, and never newer than the API server.
- **Rule of thumb:** an answer of `false` needs a positive statement of the cloud, a direct question, and time.
- **Rule of thumb:** `GetLoadBalancer` says `true` for the smallest leftover.
- **Rule of thumb:** make names from the cluster name and the UID. Never put a time or a random part into them.
- **Rule of thumb:** put your own timeout around each call, and repeat a call by yourself only if it was surely not carried out.
- **Rule of thumb:** report orphans, do not delete them.
- **Rule of thumb:** log the reason for every "no", with the ID.
- **Rule of thumb:** begin with the node controller only, and add the lifecycle controller when you trust your answers.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| New nodes keep the `uninitialized` taint | No leader, no match for the node name, or `--node-ip` is not among the addresses | Log of the node controller. It repeats the reason with each attempt |
| Healthy nodes disappear | A false "not found": token, region, delay, proxy | Stop the manager first. Then fix the provider and restart the kubelets of the lost nodes |
| The manager crashes some seconds after each start | `nil, nil` from `InstanceMetadata` | Return an error |
| The process exits with a message about a CIDR | Routes are on and `--cluster-cidr` is missing | Set it, or `--configure-cloud-routes=false` |
| Services get new addresses after a restart | State in memory, or random names | Compute the name |
| A deleted Service hangs | The cloud refuses the deletion | Event on the Service. Do not remove the finalizer before the cloud is clean |
| Balancers without a Service | A finalizer was removed by hand, or `GetLoadBalancer` said `false` too early | The orphan report. Delete by hand |
| Routes come and go | Two clusters with one cluster name | Give each its own `--cluster-name`, and claim it |
| Everything is slow after an outage | Delays of up to 300 s per Service | Wait, or restart the manager once |
| Nothing progresses, only 429 | Look-ups use up the limit | Wait inside the call, limit the client, use a cache |
| Nodes of removed machines stay for long | The many-nodes brake | Delete the Nodes with the tool that removes the machines |
| `leaderelection lost` again and again | The API server is slow, or the manager gets no processor time | See [[02 - Leader Election and Leases]] |

## Debugging

1. **Is there a leader?** `kubectl -n kube-system get lease cloud-controller-manager -o yaml`. The holder contains the host name.
2. **Which controllers run?** Look for `Started` and `Skipping` in the log of the leader.
3. **What does the provider ask?** The metric of your client by operation and result. `not_sent` means that the client held a call back.
4. **What does the library do?** `-v=2` shows the labels that it adds, `-v=4` more.
5. **Whose fault is it?** Make the same call to the cloud by hand with the token of the manager. In most cases the token, the project or the region differs from what you believed.

### Where the docs and the code differ

| Topic | Docs | v1.38.0 | Meaning |
|---|---|---|---|
| Rights of the route controller | Cloud Controller Manager page: `get` on Nodes | Watches Nodes through an informer and patches `nodes/status` (`controllers/route/route_controller.go`) | `list`, `watch` and `patch` on the status are needed. The ClusterRole further down on that page has them |
| Rights for leader election | The ClusterRole on the page has no rule for Leases | The Lease is on by default (`app/controllermanager.go`) | Add a Role for `leases`. The bootstrap roles of the API server do not cover your ServiceAccount |
| Rights for one account per controller | `create` on ServiceAccounts | Also `get`, and `create` on `serviceaccounts/token` (`k8s.io/controller-manager`, `pkg/clientbuilder/client_builder_dynamic.go`) | With `create` alone, the mode does not work |
| `persistentvolumes` in the ClusterRole | Listed | None of the four controllers uses them | Leave the rule out |
| Leftovers of a load balancer | Comment in `cloud.go`: a "get" may miss parts, and `EnsureLoadBalancerDeleted` cleans them | `GetLoadBalancer` is asked first. After `false` the deletion is not called (`controllers/service/controller.go`) | Report every part as existing |
| `GetLoadBalancer` without a balancer | Comment in `cloud.go`: return a "NotFound error" | Any error stops the clean-up and leads to a retry | Return `false` and no error |
| `--cluster-cidr` | Help text: only used with `--allocate-node-cidrs=true` | The route controller needs it in any case (`app/core.go`) | Set it when routes are on |
| `--webhook-secure-port=0` | Help text: "don't serve webhooks at all" | With the gate and `--webhooks` set, the process ends with a nil pointer error | Leave `--webhooks` empty instead |
| `ControllerManagerReleaseLeaderElectionLockOnExit` | In the help text of every CCM | Read only by kube-controller-manager | A CCM never gives its Lease back |
| Webhook KEP | Gate named `CloudWebhookServer`, status `withdrawn` | Gate `CloudControllerManagerWebhook`, alpha, still present | Do not build on it |

> [!warning] Do not follow the comments in the interface word for word
> The two rows about `GetLoadBalancer` matter most. A provider that does what the comments say either leaks parts of balancers, or leaves deleted Services hanging for ever.

## Checklist

- [ ] The provider ID format is fixed, documented and contains nothing that can change.
- [ ] Every path that returns `false, nil` from `InstanceExists` has been read by a second person.
- [ ] Wrong token, wrong region, proxy error, delayed list: each has a test, and no Node is deleted and no balancer is built or forgotten.
- [ ] `InstanceMetadata` never returns `nil, nil`.
- [ ] Load balancer names come from the cluster name and the UID.
- [ ] `GetLoadBalancer` finds each single part.
- [ ] A kill after each change leaves neither duplicates nor leftovers.
- [ ] `UpdateLoadBalancer` creates nothing and has a timeout.
- [ ] All nodes not ready at once: the number of calls is known.
- [ ] `--cluster-name` is set, and two clusters cannot share it.
- [ ] The rights were tested with the real ServiceAccount.
- [ ] The Pod tolerates all taints of a fresh node and does not need the cluster's network or DNS.
- [ ] There are alerts for deleted Nodes, missing servers and errors of the cloud API.

## Try it yourself

Use a throwaway cluster.

1. **Be the manager.** Start a kind or minikube node with `--cloud-provider=external` for the kubelet and no CCM. See which Pods run. Then do by hand what the node controller does: provider ID, zone label, taint. Which of these can you not change afterwards?
2. **Compare two kinds of silence.** Install a small provider from the reading guide. Block its way to its API and stop one node. Then allow the API again and delete the machine. Write down when the Node disappears and which event says so.
3. **Find the leftovers.** Create a Service of type `LoadBalancer`, stop the manager, remove the finalizer, delete the Service. What is left, and how would you find it a year later?
4. **Count.** Write a provider that only logs its calls. Start it with three nodes, stop one, and compare the calls of a minute with the tables of this chapter.

## Sources

Kubernetes documentation:

- Cloud Controller Manager: `/docs/concepts/architecture/cloud-controller/`
- Cloud Controller Manager Administration: `/docs/tasks/administer-cluster/running-cloud-controller/`
- Developing Cloud Controller Manager: `/docs/tasks/administer-cluster/developing-cloud-controller-manager/`
- Version Skew Policy: `/releases/version-skew-policy/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`

Kubernetes source, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0, below `staging/src/k8s.io/cloud-provider`:

- `cloud.go`, `plugins.go`, `api/retry_error.go`
- `app/controllermanager.go`, `app/core.go`, `app/builder.go`, `app/webhooks.go`
- `controllers/node/node_controller.go`, `controllers/nodelifecycle/node_lifecycle_controller.go`, `controllers/service/controller.go`, `controllers/route/route_controller.go`
- `options/kubecloudshared.go`, `options/webhook.go`, `service/helpers/helper.go`, `sample/basic_main.go`
- In `staging/src/k8s.io/controller-manager`: `pkg/features/kube_features.go`, `pkg/clientbuilder/client_builder_dynamic.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/controller_policy.go`, `pkg/kubelet/kubelet_node_status.go`

Enhancement proposals, the GitHub repository `kubernetes/enhancements`, below `keps/sig-cloud-provider`: 2392 (cloud controller manager), 2395 (removal of in-tree providers), 2699 (webhooks, withdrawn), 5237 (routes by watch), 1771 (versions of providers).

Platforms:

- Amazon EKS User Guide: `/eks/latest/userguide/ml-workload-placement.html` and `/eks/latest/userguide/ml-workload-topology.html`
- Azure Kubernetes Service, core concepts: `/azure/aks/core-aks-concepts`
- Google Kubernetes Engine, changelog 1.38: `/kubernetes-engine/docs/changelogs/1.38`

The providers of the reading guide are named there with tag and path.

## Self-check questions

1. The cloud answers 404 for a server. Name three reasons why the server may still run.
2. Why must an error in `InstanceExists` not be turned into `false`, and what does it cost if you are too careful?
3. A load balancer consists of an address and a balancer. The process died after the deletion of the balancer. What must `GetLoadBalancer` say, and what happens if it says the opposite?
4. Why is `EnsureLoadBalancer` called for Services that nobody changed?
5. Why does leader election not protect against two creations of the same balancer, and what does?
6. Why did the client that returned every 429 to the controller get stuck?
7. A Node was registered before the CCM existed. Which of its data does the manager change, and which not?
8. Which tolerations does the manager need on the first node of a cluster, and why does it use the host network?

> [!success]- Answers
> 1. For example: the token belongs to another project, a proxy answered instead of the API, the server is new and not visible yet, or the client uses a wrong region or path.
> 2. The controller deletes the Node at once after `false`. After an error it asks again in 5 seconds. Too much care costs time: Nodes of deleted machines stay longer, and their Pods are replaced later.
> 3. It must say `true`, because the address is left. After `false` the controller removes the finalizer without calling `EnsureLoadBalancerDeleted`, and the address stays for ever.
> 4. After a start the manager does not know what the last process finished. It calls the method once for each Service. So the method must change nothing if everything is right.
> 5. A leader can be frozen after it checked its Lease. Its call then arrives when another leader works. Unique names and versions in the cloud make the second call fail. They do not help if the Service was deleted in between: then the late call leaves an orphan.
> 6. Each new attempt began with look-ups. They used all allowed calls, so the creation was always the one that was refused.
> 7. The addresses are refreshed. The provider ID and the labels are set only for a Node with the `uninitialized` taint. Adding the taint by hand starts the initialisation.
> 8. `uninitialized`, `control-plane`, `not-ready` and `network-unavailable`. The network plugin may not run yet, or may wait for the manager, so a Pod address may not exist.

**Next:** [[04 - Writing kubectl Plugins and Login Plugins]]
