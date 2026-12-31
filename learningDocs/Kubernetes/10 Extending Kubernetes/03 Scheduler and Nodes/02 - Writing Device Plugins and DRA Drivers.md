#kubernetes #extending #scheduling

# Writing Device Plugins and DRA Drivers

> [!abstract] What you will learn
> - How to choose between a device plugin and a DRA driver, and what each choice costs you later.
> - What every call of the device plugin contract means: who makes it, when, and what your error does to the pod.
> - How to write a plugin that survives a kubelet restart, its own crash and a deleted socket.
> - How to write a DRA driver for the same device: slices, attributes, taints, configuration, a checkpoint and CDI files.
> - Why both prepare calls must be repeatable, and how a careless repeat destroys the work of a running pod.
> - How to test all of it without hardware, and what such tests cannot tell you.
> - Which rights the driver needs, and why RBAC alone is not enough to keep it on its own node.
> - How to move a node from one interface to the other, and the accident that happens if you do not drain it first.

## Summary

Kubernetes knows CPU and memory. Everything else in a machine, such as a GPU, a network card or a capture board, is offered to pods by a program that you or the vendor writes. There are two interfaces for it:

- A **device plugin** tells the kubelet "I have 4 of these". Pods ask for a number. The interface is small, old and stable.
- A **DRA driver** (Dynamic Resource Allocation) publishes a description of every device in the API. Pods ask for properties. The scheduler picks the exact device. The interface is larger, and its core has been stable since v1.34.

[[08 - Devices, GPUs and Dynamic Resource Allocation]] is the view of the user and of the cluster administrator: the objects, the claim lifecycle, sharing, and the state of every DRA feature. This chapter is the view of the author. It builds both programs for one made-up card and runs them against real Kubernetes code.

The happy path of both is short. Most of the work is in five situations that every node meets sooner or later:

1. **The kubelet restarts.** It forgets its plugins and, for DRA, deletes what you published.
2. **Your program restarts.** It must find out what it did before.
3. **A call is repeated.** The kubelet repeats calls whenever it is unsure. The second call must not harm a running pod.
4. **A device breaks while it is in use.**
5. **Two versions of your program run at the same time,** during an update.

### What was run

Everything in this chapter was compiled and tested. Output is real. Where it is shortened, the text says so.

| Item | Version or value |
|---|---|
| Libraries | `k8s.io/kubelet`, `k8s.io/dynamic-resource-allocation`, `k8s.io/client-go` v0.38.0, gRPC v1.85.0, `tags.cncf.io/container-device-interface/specs-go` v1.1.1 |
| Go | 1.27.4 |
| Machine | Laptop, AMD Ryzen 7 7445HS, 14 GiB of memory, Linux 6.12, shared with other work |
| Light tests | 20 test functions with a small fake kubelet, all passing, race detector on. No API server is needed. |
| Tests with real components | 12 test functions, all passing in 36 seconds, race detector off. kube-apiserver v1.38.0 and etcd run as processes. The v1.38.0 scheduler, the ResourceClaim controller, the device taint eviction controller, and the kubelet's device manager, DRA manager and plugin watcher run inside the test process. |

**Not run:** a real node. There was no complete kubelet, no container runtime and no hardware. No container was started, so nothing here proves that a container can open the device. The two programs were built, but the tests call their packages and not the binaries. The API server ran without the ServiceAccount admission plugin. The manifests were checked against the API schema and were not deployed. The section on testing lists what you must still check on a real node.

## Choosing the interface

Compare what you have to write and what your users get:

| Question | Device plugin | DRA driver |
|---|---|---|
| What can a pod ask for? | A whole number of identical units | Devices by property, alternatives, several devices that match each other |
| Who chooses the device? | The kubelet, after the pod is bound. Your plugin may give advice | The scheduler, before the pod is bound |
| Can the choice of the node depend on the device? | Only on the count | Yes |
| Can containers or pods share one device? | No, except by advertising it several times | Yes, through one claim, or through consumable capacity |
| Can the pod pass settings to you? | No official way | Yes, opaque configuration in the claim or the class |
| Are you told when a device is free again? | **No** | Yes, `NodeUnprepareResources` |
| Does your program need the API server? | No | Yes, with its own rights |
| State you have to keep | None | A checkpoint, CDI files, ResourceSlices |
| What runs before each container start? | `PreStartContainer` | Nothing. Prepare runs once per claim |
| Code in this chapter, without tests | About 320 lines | About 670 lines plus 90 for the configuration type |
| State in v1.38 | Stable since v1.26, API still named `v1beta1` | Core stable since v1.34, extras at different stages |

An honest reading:

- **Take a device plugin** if all devices on a node are the same, one pod takes whole devices, and there is nothing to configure. It is the smaller program with fewer ways to fail, and it keeps working when the API server is away.
- **Take DRA** if users care *which* device they get, if devices are shared or divided, if the pod must configure them, or if you must clean up after use. The missing "device is free" call alone decides it for many devices.
- **For new hardware, start with DRA** if your oldest supported cluster is v1.34 or newer. Pods that only write `example.com/ember: 1` can still be served, through the extended resource mapping (stable since v1.37).
- **Do not run both for the same physical device on one node.** Neither side knows what the other has given away. I tested what happens: see Example 3 below.

The third point is a **rule of thumb**. Test it with the pods you have: write down the three most difficult requests, and check whether a number can express them.

### State of the DRA features used here

[[08 - Devices, GPUs and Dynamic Resource Allocation]] has the complete table. These are the features that a driver author meets first. The states come from the feature list in the v1.38.0 source.

| Feature | Gate | State in v1.38 | Needed for |
|---|---|---|---|
| DRA core, API `resource.k8s.io/v1` | none any more | Stable since v1.34 | Everything |
| Extended resource mapping | `DRAExtendedResource` | Stable since v1.37 | Pods without claims |
| Admin access | `DRAAdminAccess` | Stable since v1.36 | Monitoring a device in use |
| Device status in claims | `DRAResourceClaimDeviceStatus` | Stable since v1.37 | Reporting per device |
| Device taints | `DRADeviceTaints`, `DRADeviceTaintRules` | Stable since v1.37 | Taking a card out of service |
| Partitionable devices | `DRAPartitionableDevices` | Stable since v1.38 | Overlapping slices of one device |
| Consumable capacity | `DRAConsumableCapacity` | Stable since v1.38, on | Sharing by amount |
| Binding conditions | `DRADeviceBindingConditions` | Stable since v1.38 | Devices that must be attached first |
| Rights per driver for claim status | `DRAResourceClaimGranularStatusAuthorization` | Beta since v1.36, on | RBAC of your driver |
| Device health in pod status | `ResourceHealthStatus` | Beta since v1.36, on | Both interfaces |
| No calls to the node | `DRAOptionalNodeOperations` | Beta since v1.38, on | Devices without setup |
| List attributes | `DRAListTypeAttributes` | Beta since v1.38, on | A device with several values for one property |
| Pool status requests | `DRAResourcePoolStatus` | Alpha since v1.36, off | Asking for free devices |

Only `resource.k8s.io/v1` is served by default. `v1beta1` cannot be enabled in v1.38.

## The made-up device

The **Ember** is an invented inference card. Its kernel driver is invented too. It shows every card as a folder with one small file per value, as real drivers do under `/sys/class`:

```text
/sys/class/ember/ember0/serial          EM-ember0
/sys/class/ember/ember0/model           Ember-24
/sys/class/ember/ember0/firmware        2.3.1
/sys/class/ember/ember0/memory_bytes    25769803776
/sys/class/ember/ember0/numa_node       0
/sys/class/ember/ember0/bridge          b0
/sys/class/ember/ember0/state           ok, degraded or failed, then ": reason"
/sys/class/ember/ember0/power_profile   write: balanced, performance, quiet
/sys/class/ember/ember0/wipe            write 1: clear the memory of the card
/dev/ember0                             the device node
```

Two cards on the same `bridge` exchange data without the CPU. The memory keeps its content until somebody wipes it. That is true for many real accelerators, and it makes the card interesting: **a missing wipe leaks data to the next user, and a wipe at the wrong time destroys the work of the current one.**

Both programs use one small package, `ember`, that reads the cards. The folder is a parameter, so a test can put ordinary files in its place. That single decision makes everything else in the chapter testable.

```go
// Scan reads all cards. A card that cannot be read is reported as failed and not left out:
// a card that vanishes from the list looks the same as one that somebody has pulled out.
func (b Bus) Scan() ([]Card, error) {
	entries, err := os.ReadDir(b.Sys)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil // the kernel module is not loaded: no cards
	}
	if err != nil {
		return nil, err
	}
	var cards []Card
	for _, e := range entries {
		card, err := b.read(e.Name())
		if err != nil {
			card = Card{Name: e.Name(), NUMANode: -1, State: Failed, Reason: err.Error()}
		}
		card.DevPath = filepath.Join(b.Dev, e.Name())
		cards = append(cards, card)
	}
	slices.SortFunc(cards, func(a, b Card) int {
		return cmp.Or(cmp.Compare(len(a.Name), len(b.Name)), strings.Compare(a.Name, b.Name)) // ember2 before ember10
	})
	return cards, nil
```

A card that cannot be read is still reported, as failed. If it were left out, a loose cable would look like a card that somebody removed on purpose.

A `Monitor` repeats the scan, keeps the last list, and closes a channel when something changes. Both programs wait on that channel.

```go
// Run scans until the context ends.
func (m *Monitor) Run(ctx context.Context, every time.Duration, onError func(error)) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		cards, err := m.bus.Scan()
		if err != nil {
			onError(err) // the old list stays, and its age tells how old it is
			continue
		}
		m.mu.Lock()
		m.checked = time.Now()
		for i, c := range cards {
			if c.Serial == "" { // unreadable now: keep what is known about it
				cards[i] = remember(m.cards, c)
			}
		}
		if !reflect.DeepEqual(cards, m.cards) {
			m.cards = cards
			close(m.changed)
			m.changed = make(chan struct{})
		}
		m.mu.Unlock()
	}
}
```

Two details matter later. When a card becomes unreadable, `remember` keeps its serial number and its other fixed values from the last good scan, so its description does not suddenly become empty. And the monitor stores the time of the last scan. Health that nobody has checked for a while is not health.

> [!tip] Events instead of polling
> A real driver would often listen to the kernel (udev events, `inotify`, a vendor library). Keep a slow poll in addition. An event that is lost while your program restarts never comes back.

## The device plugin contract

A device plugin and the kubelet speak **gRPC**, a protocol for calling functions in another process, over Unix sockets in `/var/lib/kubelet/device-plugins/`. Both are server and client: the plugin calls `Register` on the kubelet's socket, and then the kubelet calls the plugin on the plugin's own socket.

```mermaid
sequenceDiagram
    participant P as Plugin
    participant K as Kubelet
    participant A as API server
    P->>P: listen on own socket
    P->>K: Register(version, socket name, resource name)
    K->>P: GetDevicePluginOptions
    K-->>P: Register answers
    K->>P: ListAndWatch
    P-->>K: list of devices (stream stays open)
    K->>A: node status: capacity and allocatable
    Note over K: a pod with this resource is admitted
    K->>P: GetPreferredAllocation (if enabled)
    K->>P: Allocate
    K->>P: PreStartContainer (if enabled), before each start
    P-->>K: list again when a device changes
```

Look at the order of the first four steps. **The kubelet calls you back before it answers `Register`.** A plugin that registers first and listens afterwards waits for an answer that waits for the plugin. The documentation says that the plugin starts its service first and then registers. In v1.38.0 the call back has a limit of 10 seconds.

### Method by method

"Limit" is the time that the kubelet v1.38.0 allows. The documentation names only the limit of `PreStartContainer`. The other values are derived from `pkg/kubelet/cm/devicemanager/`.

| Call | Who calls, and when | Limit | What an error causes |
|---|---|---|---|
| `Register` | You, after each start of the kubelet | You choose | You are not registered. The kubelet does not retry. You must |
| `GetDevicePluginOptions` | The kubelet, inside `Register` | None set | `Register` fails |
| `ListAndWatch` | The kubelet, once after registration | Stays open | When the stream ends, for any reason, your socket counts as gone. If it was the last one for this resource, all devices become unhealthy |
| `GetPreferredAllocation` | The kubelet, at pod admission, if there is something to choose | None set | **The pod is rejected** |
| `Allocate` | The kubelet, at pod admission, once per container and resource | None set | The pod is rejected with the reason `UnexpectedAdmissionError` |
| `PreStartContainer` | The kubelet, before **each** start of the container | 30 s | The container does not start. The kubelet tries again at the next sync of the pod, 10 to 15 s later (`pkg/kubelet/pod_workers.go`) |

What follows from the table:

- **A rejected pod is finished.** It goes to `Failed` and never starts on this node. A controller creates a new pod, which the scheduler may send to the same node again. So fail in `Allocate` only if another attempt with other devices can help, and tell the kubelet about the bad device at the same moment, through `ListAndWatch`.
- **Never fail in `GetPreferredAllocation` without need.** It is only advice. If you have no opinion, return any valid choice. A short or wrong answer is repaired by the kubelet, an error is not.
- **Do not block.** Without a time limit, a plugin that hangs in `Allocate` holds up pod admission.
- **`Allocate` is not called again when a container restarts.** The kubelet stores your answer in its checkpoint and uses it again. Work that must happen before every start belongs in `PreStartContainer`.
- **Nobody tells you that a device is free.** Do not count users in the plugin. The count would only go up.

### What Allocate can return

For each container you return a description, and the kubelet passes it to the container runtime:

| Field | Meaning |
|---|---|
| `devices` | Device nodes: path on the host, path in the container, permissions out of `r`, `w`, `m` (create nodes) |
| `mounts` | Host folders or files, for example a driver library |
| `envs` | Environment variables |
| `annotations` | Annotations for the runtime, not for the pod |
| `cdi_devices` | Names of devices in CDI, the Container Device Interface: a file on the node describes the edits, and you return only the name |

If you use CDI already, `cdi_devices` lets a plugin and a DRA driver share the same files. [[03 - Node and Runtime Hooks - NRI, OCI Hooks and Credential Providers]] explains CDI itself.

## A complete device plugin

### One session at a time

The kubelet can disappear at any moment, and it does not say goodbye to plugins. I therefore treat the life of the plugin as a series of **sessions**. A session listens, registers and waits. As soon as anything looks wrong, the session ends, everything is closed, and a new one starts. There is no special code for "the kubelet restarted" or "registration failed". There is one path, and it is used all the time.

```go
// Run serves and registers again and again until the context ends.
func (p *Plugin) Run(ctx context.Context) error {
	for n := 1; ctx.Err() == nil; n++ {
		err := p.session(ctx, n)
		if ctx.Err() != nil {
			break
		}
		klog.InfoS("Device plugin session ended, starting a new one", "session", n, "reason", err)
		select {
		case <-ctx.Done():
		case <-time.After(p.Check):
		}
	}
	return nil
}
```

```go
// session is one life of the server: serve, register, and stay until the kubelet has gone or forgotten us.
func (p *Plugin) session(ctx context.Context, n int) error {
	kubelet := filepath.Join(p.Dir, "kubelet.sock")
	if _, err := os.Stat(kubelet); err != nil {
		return fmt.Errorf("kubelet is not ready: %w", err)
	}
	p.removeDeadSockets()

	name := fmt.Sprintf("%s%d-%d.sock", socketPrefix, time.Now().UnixNano(), n)
	path := filepath.Join(p.Dir, name)
	listener, err := net.Listen("unix", path) // closing the listener also removes the file
	if err != nil {
		return err
	}
	srv := &server{monitor: p.Monitor, streamEnded: make(chan struct{}, 1), stopping: make(chan struct{})}
	grpcServer := grpc.NewServer()
	api.RegisterDevicePluginServer(grpcServer, srv)
	failed := make(chan error, 1)
	go func() { failed <- grpcServer.Serve(listener) }()
	defer func() {
		close(srv.stopping)
		grpcServer.GracefulStop()
	}()

	if err := register(ctx, kubelet, name); err != nil {
		return fmt.Errorf("register: %w", err)
	}
	klog.InfoS("Registered with the kubelet", "resource", ResourceName, "socket", name)

	tick := time.NewTicker(p.Check)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-failed:
			return fmt.Errorf("gRPC server: %w", err)
		case <-srv.streamEnded:
			return errors.New("the kubelet has closed ListAndWatch")
		case <-tick.C:
			if _, err := os.Stat(path); err != nil {
				return fmt.Errorf("own socket is gone, the kubelet has restarted: %w", err)
			}
		}
	}
}
```

Why each part exists:

| Part | Without it |
|---|---|
| Check for `kubelet.sock` first | Every attempt during a kubelet stop creates and deletes a socket for nothing |
| A **new socket name** for each session | A new process deletes the socket of the old one that is still running, and an update has a gap |
| Listen before `register` | The kubelet cannot call back, and registration fails |
| `streamEnded` | The plugin does not notice that the kubelet has dropped it while the socket is still there |
| `os.Stat` on the own socket | A kubelet that restarts deletes all sockets in the folder. The open listener in the plugin does not notice: it continues to listen on a file that no longer has a name |
| `close(srv.stopping)` before `GracefulStop` | `GracefulStop` waits for open calls, and `ListAndWatch` never ends by itself: the program hangs at shutdown |

The documentation recommends watching for the deletion of your socket. A check once per second is the simplest form of that. A file watch (fsnotify) reacts faster, but it needs the same check once at the start, for an event that came too early.

The registration itself is one call. `Endpoint` is a file name and not a path:

```go
// register tells the kubelet where to find us. The kubelet calls back before it answers.
func register(ctx context.Context, kubelet, socket string) error {
	conn, err := grpc.NewClient("unix:"+kubelet, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return err
	}
	defer conn.Close()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	_, err = api.NewRegistrationClient(conn).Register(ctx, &api.RegisterRequest{
		Version:      api.Version,
		Endpoint:     socket, // a file name, the kubelet adds the folder
		ResourceName: ResourceName,
	})
	return err
}
```

`RegisterRequest` also has an `options` field. Kubelet v1.38.0 does not read it. It uses the answer of `GetDevicePluginOptions`.

### Sockets of dead processes

A clean stop removes the socket, because Go deletes the file when the listener is closed. A process that is killed with `SIGKILL`, by the OOM killer for example, leaves it behind. The kubelet cleans the folder only when it starts itself. So the plugin removes dead files of its own kind:

```go
// removeDeadSockets deletes files that an earlier process left behind when it was killed.
// A socket that still answers belongs to a second instance during an update and stays.
func (p *Plugin) removeDeadSockets() {
	entries, err := os.ReadDir(p.Dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), socketPrefix) {
			continue
		}
		path := filepath.Join(p.Dir, e.Name())
		conn, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			conn.Close()
		} else if errors.Is(err, syscall.ECONNREFUSED) {
			klog.InfoS("Removing the socket of a dead process", "path", path, "err", os.Remove(path))
		}
	}
}
```

The connection test is the important line. During an update the other instance is alive, and its socket must stay. A dead socket answers with "connection refused".

### The answers

```go
// ListAndWatch sends the full list at once and after every change.
func (s *server) ListAndWatch(_ *api.Empty, stream api.DevicePlugin_ListAndWatchServer) error {
	defer func() {
		select {
		case s.streamEnded <- struct{}{}:
		default:
		}
	}()
	for {
		cards, _, changed := s.monitor.Cards()
		if err := stream.Send(&api.ListAndWatchResponse{Devices: devices(cards)}); err != nil {
			return err
		}
		klog.InfoS("Sent the list of cards", "cards", len(cards))
		select {
		case <-changed:
		case <-s.stopping:
			return nil
		case <-stream.Context().Done():
			return stream.Context().Err()
		}
	}
}
```

Three rules for `ListAndWatch`:

1. **Send the first list at once.** Until it arrives, the node has none of your devices.
2. **Always send the full list.** Each message replaces the one before. A device that is missing in the message is gone from the node.
3. **Return only when you stop.** Returning means "I am gone".

A failed card stays in the list with `Unhealthy`. Then the capacity of the node stays at 4 and `allocatable` drops to 3, and everybody can see that a card is broken. If the card were removed, the node would look like one with three cards.

```go
func devices(cards []ember.Card) []*api.Device {
	out := make([]*api.Device, 0, len(cards))
	for _, c := range cards {
		d := &api.Device{ID: c.Name, Health: api.Healthy}
		if c.State != ember.OK {
			d.Health = api.Unhealthy
		}
		if c.NUMANode >= 0 {
			d.Topology = &api.TopologyInfo{Nodes: []*api.NUMANode{{ID: int64(c.NUMANode)}}}
		}
		out = append(out, d)
	}
	return out
}
```

The interface knows only two states. "Degraded" and "failed" both become `Unhealthy`. Pods that already use the card keep it in both cases. `Topology` names the NUMA node of the card, the part of the machine whose memory is near to it. The Topology Manager uses it if you have configured one ([[07 - Node Resource Managers - CPU, Memory and Topology]]). Send no topology if you do not know it. A wrong 0 is worse than nothing.

```go
// Allocate describes the container that gets the cards. It is called while the pod is admitted, before anything runs.
func (s *server) Allocate(_ context.Context, req *api.AllocateRequest) (*api.AllocateResponse, error) {
	cards := s.byName()
	resp := &api.AllocateResponse{}
	for _, container := range req.ContainerRequests {
		answer := &api.ContainerAllocateResponse{
			Envs: map[string]string{"EMBER_CARDS": strings.Join(container.DevicesIds, ",")},
		}
		for _, id := range container.DevicesIds {
			card, ok := cards[id]
			if !ok {
				return nil, status.Errorf(codes.NotFound, "card %s does not exist", id)
			}
			if card.State != ember.OK {
				return nil, status.Errorf(codes.FailedPrecondition, "card %s is %s: %s", id, card.State, card.Reason)
			}
			answer.Devices = append(answer.Devices, &api.DeviceSpec{
				HostPath:      card.DevPath,
				ContainerPath: "/dev/" + card.Name,
				Permissions:   "rw",
			})
		}
		resp.ContainerResponses = append(resp.ContainerResponses, answer)
	}
	return resp, nil
}
```

`Allocate` checks the card again, because the state may have changed since the last list. It does **not** wipe the card. The reason is in the next method:

```go
// PreStartContainer runs before every start of the container, so also after a crash. It has 30 seconds.
func (s *server) PreStartContainer(_ context.Context, req *api.PreStartContainerRequest) (*api.PreStartContainerResponse, error) {
	for _, id := range req.DevicesIds {
		if err := s.monitor.Bus().Wipe(id); err != nil {
			return nil, status.Errorf(codes.Internal, "wipe card %s: %v", id, err)
		}
	}
	return &api.PreStartContainerResponse{}, nil
}
```

`Allocate` runs once. If the container crashes and starts again, only `PreStartContainer` runs. And because there is no "device is free" call, the start of the **next** user is the only certain moment for cleaning. The price: between two pods the memory of the card keeps the data of the last one. If this is not acceptable, you need DRA.

One trap: an init container and the main container of a pod get the same cards, and the wipe runs before each of them. A model that an init container loads into the card is gone when the main container starts. This is derived from the device manager's reuse of devices. The call contains only device IDs, so the plugin cannot see that both containers belong to one pod. Document it: load the model in the main container, or use DRA, where prepare runs once for the whole claim.

### Good advice for multi-card pods

`GetPreferredAllocation` gets the free devices, the devices that must be included, and the wanted size. For Ember the best choice is on one bridge. The function takes the **smallest** bridge that is large enough, so that large groups stay complete for large requests:

```go
// prefer picks size cards. Cards on one bridge can talk to each other without the CPU, so it
// takes the smallest bridge that is large enough, and leaves the large ones whole for large requests.
func prefer(cards map[string]ember.Card, available, must []string, size int) []string {
	chosen := slices.Clone(must)
	free := map[string][]string{} // by bridge
	for _, id := range available {
		if !slices.Contains(chosen, id) {
			free[cards[id].Bridge] = append(free[cards[id].Bridge], id)
		}
	}
	bridges := make([]string, 0, len(free))
	for bridge, ids := range free {
		slices.Sort(ids)
		bridges = append(bridges, bridge)
	}
	started := func(bridge string) bool {
		return slices.ContainsFunc(must, func(id string) bool { return cards[id].Bridge == bridge })
	}
	for len(chosen) < size && len(bridges) > 0 {
		missing := size - len(chosen)
		best := slices.MinFunc(bridges, func(a, b string) int {
			return cmp.Or(
				compareBool(started(a), started(b)),                           // stay where we are
				compareBool(len(free[a]) >= missing, len(free[b]) >= missing), // enough on one bridge
				rank(len(free[a]), len(free[b]), len(free[a]) >= missing),     // smallest that fits, else largest
				strings.Compare(a, b),
			)
		})
		chosen = append(chosen, free[best][:min(missing, len(free[best]))]...)
		bridges = slices.DeleteFunc(bridges, func(b string) bool { return b == best })
	}
	return chosen
}
```

The advice comes late. The scheduler has already chosen the node by the count alone, and the node may have four free cards on four different bridges. This is the limit of the interface: you can choose well on the node, but you cannot influence which node it is.

### What happens at each kind of restart

I ran the plugin against the real device manager of v1.38.0. The numbers belong to a plugin that checks once every 100 ms and a test that reads the node status every 10 ms, so read them as an order of events and not as a benchmark.

| Event | What the kubelet does | What the plugin does | Seen in the test |
|---|---|---|---|
| Card fails | `allocatable` minus 1, capacity unchanged, pod status shows the card as `Unhealthy` | Sends the full list | 4 and 4, then 4 and 3 |
| Kubelet restarts | Reads its checkpoint, deletes all sockets, reports 0 and 0 until you register | Session ends, new session | Back at 4 after 0.1 to 0.2 s |
| Container of a running pod starts after that | Uses the stored answer of `Allocate`, calls `PreStartContainer` | Wipes the card | Same cards as before |
| Second instance registers, first one stops | Keeps both and uses the newest | Each has its own socket | Count stayed at 4 and 4 |
| Last instance stops | All devices unhealthy at once, resource removed after 5 minutes | | `allocatable` 0 within 0.05 s |
| Pod arrives without a plugin | Rejects it | | `no healthy devices present; cannot allocate unhealthy devices example.com/ember` |

During the gap after a kubelet restart, the node reports 0 cards. Running pods are not affected. New pods wait or go to another node. Every second that your plugin needs to notice the restart makes the gap longer.

A **reboot of the node** is worse, and I did not test it. The kubelet admits all pods of the node again, and their containers do not run any more. If it admits a pod before your plugin has registered, it rejects the pod with the message of the last row, and the pod is `Failed`. This is derived from `devicesToAllocate` in `pkg/kubelet/cm/devicemanager/manager.go`. Your plugin is a pod too, so you cannot rule this out. You can only register quickly.

> [!warning] An update with two instances works only with different socket names
> The kubelet of v1.38.0 keeps several instances of one resource apart by their socket. A plugin with a fixed socket name cannot use this. Older kubelets may handle the overlap differently, and a README in the source still says that it is not supported (see the table under Debugging). If you support older versions, test the update on the oldest one or accept the short gap: with a DaemonSet that has `maxSurge: 0`, the old instance stops first.

### Deployment

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: ember-device-plugin
  namespace: ember-system
spec:
  selector:
    matchLabels: {app: ember-device-plugin}
  template:
    metadata:
      labels: {app: ember-device-plugin}
    spec:
      automountServiceAccountToken: false   # it never talks to the API server
      priorityClassName: system-node-critical
      nodeSelector:
        example.com/ember-interface: device-plugin
      containers:
        - name: plugin
          image: registry.example.com/ember-device-plugin:1.0.0
          resources:
            requests: {cpu: 10m, memory: 20Mi}
            limits: {memory: 64Mi}
          securityContext:
            privileged: true
          volumeMounts:
            - {name: device-plugins, mountPath: /var/lib/kubelet/device-plugins}
            - {name: sys, mountPath: /sys}
      volumes:
        - name: device-plugins
          hostPath: {path: /var/lib/kubelet/device-plugins}
        - name: sys
          hostPath: {path: /sys}
```

The plugin needs no Kubernetes rights at all, so the pod gets no token. It does need a privileged security context, because the folder of the kubelet belongs to root. The documentation states this requirement. Anyone who can write into `/var/lib/kubelet/device-plugins/` can offer devices and mounts to the kubelet, so treat the image of a device plugin like a part of the node.

## The DRA contract

With DRA the parties change. The scheduler does the choosing, and it needs your data in the API before any pod arrives.

```mermaid
sequenceDiagram
    participant D as Driver on the node
    participant A as API server
    participant S as Scheduler
    participant K as Kubelet
    D->>K: registration socket appears
    K->>D: GetInfo, then NotifyRegistrationStatus
    D->>A: ResourceSlices
    S->>A: allocation in ResourceClaim status
    K->>D: NodePrepareResources(claims)
    D->>A: read the claim
    D->>D: checkpoint, configure card, CDI file
    D-->>K: CDI device names
    Note over K: containers run
    K->>D: NodeUnprepareResources(claims)
    D->>D: reset card, delete CDI file, forget claim
```

You do not write the sockets, the registration or the slice bookkeeping yourself. The package `k8s.io/dynamic-resource-allocation/kubeletplugin` does it. You implement an interface with four methods:

| Method of `DRAPlugin` | Called when | Your duty |
|---|---|---|
| `PrepareResourceClaims` | Before the containers of a pod start, and **again** after a kubelet restart or an error | Make the devices ready, answer with CDI names, one result per claim |
| `UnprepareResourceClaims` | After all pods with the claim have ended, and again after an error | Undo it. Unknown claims are a success |
| `WatchHealthStatus` | Once per connection of the kubelet | Send health reports until the context ends, or return `ErrHealthNotSupported` |
| `HandleError` | When something fails in the background | Log it, and end the process if the error is not recoverable |

The kubelet waits 45 seconds for prepare and unprepare. This value is derived from `pkg/kubelet/cm/dra/`. What an error does is different from a device plugin: **the pod is not rejected.** It stays `Pending` with the event `FailedPrepareDynamicResources`, and the kubelet tries again without a limit (derived from `pkg/kubelet/kuberuntime/kuberuntime_manager.go`). This is good for a problem that passes, and bad for a wrong configuration, which fails for ever.

## Publishing devices

### Slices, pools and generations

A **ResourceSlice** is a list of devices. A **pool** is a set of slices that belong together, normally all devices of one driver on one node, and the pool has the name of the node. A slice holds at most 128 devices, and at most 64 as soon as one of them uses taints or some other advanced fields.

A pool with several slices cannot be changed in one step, because the API has no transactions. Therefore every slice carries a **generation** and the number of slices in the pool. A reader takes only the highest generation, and it knows that the pool is incomplete while slices of that generation are missing. The scheduler does not allocate from an incomplete pool.

The library handles all this. You describe the wanted state:

```go
func (d *Driver) publish(ctx context.Context) error {
	cards, _, _ := d.Monitor.Cards()
	return d.helper.PublishResources(ctx, resourceslice.DriverResources{
		Pools: map[string]resourceslice.Pool{d.NodeName: {Slices: slicesFor(cards)}},
	})
}
```

```go
// slicesFor turns the cards of a node into slices. The order is the order in which the scheduler tries them.
func slicesFor(cards []ember.Card) []resourceslice.Slice {
	cards = slices.Clone(cards)
	// Small cards first: a claim that does not care then leaves the large ones free.
	slices.SortStableFunc(cards, func(a, b ember.Card) int { return cmp.Compare(a.Memory, b.Memory) })

	devices := []resourceapi.Device{}
	for _, c := range cards {
		if c.Serial == "" {
			// Never readable since the driver started. Without its attributes the card would break the selectors of users.
			klog.InfoS("Card is not published", "card", c.Name, "reason", c.Reason)
			continue
		}
		devices = append(devices, deviceFor(c))
	}
	// 64 and not 128: as soon as one device carries a taint, the smaller limit applies to the whole slice.
	out := []resourceslice.Slice{}
	for chunk := range slices.Chunk(devices, resourceapi.ResourceSliceMaxDevicesWithAdvancedFeatures) {
		out = append(out, resourceslice.Slice{Devices: chunk})
	}
	if len(out) == 0 {
		out = append(out, resourceslice.Slice{}) // an empty pool says "driver runs, no cards"
	}
	return out
}
```

Four decisions in this function:

- **Order is a policy.** The scheduler tries devices in the order of the slices. Small cards come first, so a claim that does not care does not block a large card.
- **64 per slice, always.** With 128, the first taint in a full slice would make the update invalid, at the moment when you need the taint.
- **An empty slice for an empty node.** It tells the reader "the driver runs here and has no cards". No slice at all could also mean that the driver is broken.
- **A card that was never readable is left out**, with a log line. Its attributes are unknown. A selector that reads a missing attribute fails with an error, and that hurts pods that have nothing to do with this card.

I watched a node with 70 cards:

```text
start:            00000-ember.example.com-many-gf7lt generation=1 count=2 devices=64 tainted=0
start:            00001-ember.example.com-many-z6cc4 generation=1 count=2 devices=6  tainted=0
one card changed: 00000-ember.example.com-many-gf7lt generation=1 count=2 devices=64 tainted=1
one card changed: 00001-ember.example.com-many-z6cc4 generation=1 count=2 devices=6  tainted=0
one card removed: 00000-ember.example.com-many-gf7lt generation=1 count=2 devices=64 tainted=1
one card removed: 00001-ember.example.com-many-z6cc4 generation=2 count=2 devices=5  tainted=0
```

One changed card changes one slice, so the generation stays: a single update is already atomic. Removing `ember1` moves a card from the second slice into the first. Now both slices change, and the generation goes up. The last two lines are not a mistake. My test read the API **between the two updates**. Generation 2 has one slice of two, so the pool is incomplete, and the scheduler waits. In another run the test came later and saw generation 2 in both.

From this follows a piece of advice, a **rule of thumb**: keep the position of devices stable. If a card fails, taint it and leave it in its place. A list that is sorted by something that changes, such as the temperature, rewrites all slices each time.

> [!info] The name of a slice is part of the bookkeeping
> The library starts each name with the index of the slice (`00000-`, `00001-`) and uses it to find its slices again. My first test with a fake client gave the slices other names. The library did not recognise them, deleted them and created new ones, again and again. If you see slices that are replaced all the time, look at the names, and look for a second writer.

### Attributes and capacities worth publishing

```go
func deviceFor(c ember.Card) resourceapi.Device {
	d := resourceapi.Device{
		Name: c.Name,
		Attributes: map[resourceapi.QualifiedName]resourceapi.DeviceAttribute{
			"model":  {StringValue: text(c.Model)},
			"serial": {StringValue: text(c.Serial)},
			"bridge": {StringValue: text(c.Bridge)},
		},
		Capacity: map[resourceapi.QualifiedName]resourceapi.DeviceCapacity{
			"memory": {Value: *resource.NewQuantity(c.Memory, resource.BinarySI)},
		},
	}
	// One malformed version, like one text that is too long, makes the API server refuse the whole slice.
	version, err := semver.Parse(c.Firmware)
	if err != nil || len(version.String()) > resourceapi.DeviceAttributeMaxValueLength {
		version = semver.Version{}
	}
	d.Attributes["firmware"] = resourceapi.DeviceAttribute{VersionValue: ptr.To(version.String())}
	if c.NUMANode >= 0 {
		d.Attributes[deviceattribute.StandardDeviceAttributeNUMANode] = resourceapi.DeviceAttribute{IntValue: ptr.To(int64(c.NUMANode))}
	}
	switch c.State {
	case ember.Degraded:
		d.Taints = []resourceapi.DeviceTaint{{Key: taintDegraded, Effect: resourceapi.DeviceTaintEffectNoSchedule}}
	case ember.Failed:
		d.Taints = []resourceapi.DeviceTaint{{Key: taintFailed, Effect: resourceapi.DeviceTaintEffectNoExecute}}
	}
	return d
}
```

An attribute is a promise. Users write selectors against it, and you cannot rename it later without breaking them. Publish what a user would use to choose:

| Publish | Why | Type |
|---|---|---|
| Model or product name | "Give me an Ember-24" | string |
| Firmware or driver version | "At least 2.0" needs a comparison, which a string cannot do | version |
| Memory and other amounts | "More than 20 GiB" | capacity (a quantity) |
| Bridge, switch, NUMA node | `matchAttribute` needs a common value to put devices together | string or int |
| Serial number or UUID | Finding the same card again, also in another slot | string |

Do **not** publish: values that change all the time (temperature, load), since each change is a write that every scheduler has to read; health as an attribute, because taints exist for that; and anything secret, since everybody who may read slices sees it.

Details that cost me time or that would cost you time:

- **Names without a prefix belong to your driver.** `model` is read as `device.attributes["ember.example.com"].model`. The library refuses the redundant long form `ember.example.com/model`.
- **Use the standard names where they exist:** `resource.kubernetes.io/numaNode`, `resource.kubernetes.io/pcieRoot` and `resource.kubernetes.io/pciBusID`. Then a claim can match your card with a network card of another vendor. The package `deviceattribute` has them as constants.
- **Limits are strict:** 32 attributes and capacities together per device, 64 bytes per string or version, and versions must follow semantic versioning 2.0.0.
- **One bad value refuses the whole slice.** I sent a slice with a good device and one with a serial number of 65 characters:

```text
ResourceSlice.resource.k8s.io "bad" is invalid: spec.devices[1].attributes[serial].string: Too long: may not be more than 64 bytes
```

With 64 cards per slice, one card with a strange serial number would hide 63 good ones. If the slice exists already, the old content stays, and that can be worse: a taint for a failed card would not arrive. So the driver cuts strings, and replaces a version that is malformed or too long by `0.0.0`, before it publishes.

### Two delays you will meet

| Situation | Delay | Reason |
|---|---|---|
| You call `PublishResources` with new content | None | The library syncs at once |
| Somebody else changes or deletes a slice | 30 s | The library waits before it repairs (`DefaultSyncDelay`), so that two writers do not fight |

The second one matters after **every kubelet restart**. A starting kubelet deletes the slices of its node, because it cannot know whether the drivers will return. In my test the driver was registered again and could prepare claims after about 0.03 s, but the slices came back after **29.7 s**. New pods for this node wait that long. Running pods notice nothing.

## Taints: health for the scheduler

The device plugin has "healthy" and "unhealthy". DRA has two separate channels:

| Channel | Reader | Effect |
|---|---|---|
| **Device taints** in the slice | Scheduler and device taint eviction controller | Decide about new pods and about running pods |
| **Health stream** (`WatchHealthStatus`) | Kubelet | Fills `allocatedResourcesStatus` in the pod status. Information only |

Use both. The stream does not keep new pods away, and a taint does not explain to a user why the pod is slow.

The Ember driver maps its three states like this: `ok` has no taint, `degraded` gets `NoSchedule`, `failed` gets `NoExecute`. The test with the real controllers shows the difference:

1. `degraded`: the running pod was still there after 2 seconds, untouched.
2. `failed`: the eviction controller deleted the pod after 0.15 seconds.
3. A new pod stayed `Pending` with `cannot allocate all claims`.
4. `ok`: the taint disappeared and the waiting pod was bound.

> [!warning] NoExecute from a driver deletes pods without asking
> Eviction through a device taint deletes pods directly. A PodDisruptionBudget does not stop it. If a wrong temperature sensor makes all cards of a model "failed", your driver removes all their pods at the same time, on all nodes. **Rule of thumb:** use `NoExecute` only if the results of the device can no longer be trusted. For everything else use `NoSchedule` and let an administrator add a DeviceTaintRule. To test it, make every card in a test cluster fail at once and see what is left.

A user can tolerate a taint in the claim, as for nodes. Document your taint keys as you document your attributes: they are an interface too.

## Preparing a claim

### Read first, change later

When the kubelet calls, the library has already done three things: it read the ResourceClaim from the API server, it checked that the claim is allocated and still has the expected UID, and it took a lock. Your code gets the claims.

```go
// PrepareResourceClaims makes the cards of each claim ready. The library has read the claims and holds the lock.
func (d *Driver) PrepareResourceClaims(ctx context.Context, claims []*resourceapi.ResourceClaim) (map[types.UID]kubeletplugin.PrepareResult, error) {
	// Read the file in every call. During an update, the other instance may have written it a moment ago.
	state, err := d.store.load()
	if err != nil {
		return nil, err
	}
	results := make(map[types.UID]kubeletplugin.PrepareResult, len(claims))
	for _, claim := range claims {
		devices, err := d.prepare(state, claim)
		results[claim.UID] = kubeletplugin.PrepareResult{Devices: devices, Err: err}
		if err == nil {
			d.report(ctx, claim)
		}
	}
	return results, nil
}
```

There are two ways to report an error. The error of the whole call means "I could not do anything". The `Err` inside a result concerns one claim, and the other claims are still answered. Use the second whenever you can.

The function `plan` decides everything and changes nothing:

```go
// plan checks an allocation and turns it into an entry of the checkpoint.
func (d *Driver) plan(state *checkpoint, claim *resourceapi.ResourceClaim) (*prepared, error) {
	entry := &prepared{Namespace: claim.Namespace, Name: claim.Name, Allocated: claim.Status.Allocation.AllocationTimestamp}
	cards, _, _ := d.Monitor.Cards()
	for _, result := range own(claim) {
		if result.Pool != d.NodeName {
			return nil, fmt.Errorf("card %s is in pool %s, this driver serves %s", result.Device, result.Pool, d.NodeName)
		}
		i := slices.IndexFunc(cards, func(c ember.Card) bool { return c.Name == result.Device })
		if i < 0 {
			return nil, fmt.Errorf("card %s does not exist any more", result.Device)
		}
		settings, err := settingsFor(claim, result)
		if err != nil {
			return nil, err
		}
		admin := result.AdminAccess != nil && *result.AdminAccess
		if !admin {
			// The scheduler does not give a card away twice. A forced deletion can.
			if uid, other := state.holder(result.Device); other != nil {
				return nil, fmt.Errorf("card %s is still in use by ResourceClaim %s/%s (%s)", result.Device, other.Namespace, other.Name, uid)
			}
		}
		entry.Cards = append(entry.Cards, preparedCard{
			Name: result.Device, DevPath: cards[i].DevPath, Request: result.Request,
			Profile: string(settings.PowerProfile), Wipe: settings.WipeMemory, Admin: admin,
		})
	}
	return entry, nil
}
```

Three checks need an explanation:

- **`own(claim)`** skips results of other drivers. One claim can contain a card from you and a network interface from somebody else.
- **The holder check** looks for another claim that still has the card. The scheduler does not give one card to two claims. But if somebody deletes a pod by force (`--force --grace-period=0`), the claim can be released in the API while the containers still run on the node. The library's documentation calls the driver the last line of defence for this. Only the driver knows what is really in use.
- **Admin access** is excluded from that check. A monitoring pod with admin access may see a card that belongs to somebody else. It gets the card read-only, and the driver never wipes or configures anything for it.

### Repeatable, but not blindly

This is the heart of the driver. Please read it slowly:

```go
func (d *Driver) prepare(state *checkpoint, claim *resourceapi.ResourceClaim) ([]kubeletplugin.Device, error) {
	entry, known := state.Claims[claim.UID]
	if known && !entry.belongsTo(claim) {
		return nil, fmt.Errorf("ResourceClaim %s/%s has a new allocation, but its cards from the earlier one are not released yet", claim.Namespace, claim.Name)
	}
	if !known {
		// Decide everything before anything is changed.
		var err error
		if entry, err = d.plan(state, claim); err != nil {
			return nil, err
		}
		state.Claims[claim.UID] = entry
		if err := d.store.save(state); err != nil {
			return nil, err
		}
	}
	bus := d.Monitor.Bus()
	for _, card := range entry.Cards {
		if card.Admin {
			continue // look, do not touch: the card belongs to somebody else
		}
		// Only once per claim. The kubelet repeats this call after its own restart, while the pod is computing.
		if card.Wipe && !entry.Ready {
			if err := bus.Wipe(card.Name); err != nil {
				return nil, fmt.Errorf("wipe card %s: %w", card.Name, err)
			}
		}
		// Every time. A reboot has reset the card, but not the file.
		if err := bus.SetPowerProfile(card.Name, strings.ToLower(card.Profile)); err != nil {
			return nil, fmt.Errorf("set power profile of card %s: %w", card.Name, err)
		}
	}
	// Every time as well: /var/run/cdi is empty after a reboot.
	if err := d.writeCDI(claim.UID, entry); err != nil {
		return nil, err
	}
	if !entry.Ready {
		entry.Ready = true
		if err := d.store.save(state); err != nil {
			return nil, err
		}
	}

	var devices []kubeletplugin.Device
	for _, card := range entry.Cards {
		devices = append(devices, kubeletplugin.Device{
			Requests:     []string{card.Request},
			PoolName:     d.NodeName,
			DeviceName:   card.Name,
			CDIDeviceIDs: []string{cdiName(claim.UID, card)},
		})
	}
	return devices, nil
}
```

The kubelet keeps in memory which claims it has prepared. **After a kubelet restart it asks again, for pods that are running.** A driver that simply repeats its work would wipe the memory of a card while the pod is computing on it. A driver that does nothing on the second call would leave a node without CDI files after a reboot. So each step has its own answer to the question "what if this is the second time?":

| Step | First time | Repeated | Why |
|---|---|---|---|
| Write the entry with `ready: false` | Yes | No | It says "this card is taken, and work has begun" |
| Wipe the memory | Yes | **Only if `ready` is still false** | Before `ready`, no container has run |
| Set the power profile | Yes | Yes | A reboot has reset the card. Setting the same value again does no harm |
| Write the CDI file | Yes | Yes | `/var/run` is empty after a reboot |
| Write `ready: true` | Yes | No | From here on, the pod may be running |

One repeat is not a repeat. A claim can live longer than its pods, and then **the same UID comes back with a new allocation**. Normally the kubelet calls unprepare in between, and the entry is gone. But if somebody deletes the pod by force while the kubelet is away, the claim can be allocated again before the kubelet has cleaned up. A driver that looks only at the UID would then answer with the old card, or give the same card to the next pod without a wipe. So the entry also stores the time of the allocation, and prepare compares it:

```go
// belongsTo says whether the entry was made for the present allocation. A claim can live longer than its pods,
// so the same UID can come back with other cards, or with the same card for somebody else.
func (p *prepared) belongsTo(claim *resourceapi.ResourceClaim) bool {
	same := slices.EqualFunc(p.Cards, own(claim), func(c preparedCard, r resourceapi.DeviceRequestAllocationResult) bool {
		return c.Name == r.Device && c.Request == r.Request
	})
	now := claim.Status.Allocation.AllocationTimestamp // optional in the API
	return same && (p.Allocated == nil || now == nil || p.Allocated.Equal(now))
}
```

The driver refuses such a claim, because containers of the first pod may still run. I tested this with the real kubelet code. After the forced deletion and the restart, the second pod got this error, and the memory of the card was untouched:

```text
prepare dynamic resources: NodePrepareResources failed for ResourceClaim long-lived: ResourceClaim default/long-lived has a new allocation, but its cards from the earlier one are not released yet
```

It does not end by itself. The kubelet calls unprepare only when no pod uses the claim any more, and the second pod counts. Delete the second pod too. Then the card is released, and the next pod gets it with a wipe. The API does not guarantee that `allocationTimestamp` is set. Without it, the driver can only compare the cards.

The entry is written **before** the first change. If the driver crashes after the wipe, the next instance finds `ready: false`, knows that the card is taken, and completes the work. If it were written at the end, a crash in the middle would leave a configured card that nobody knows about.

The test `TestFailureHalfWay` makes the CDI folder disappear, so that prepare fails after the wipe. It checks that another claim does not get the card, and that a repeated call completes. The test for the restart sets the `wipe` file back to 0 and prepares again. It must stay 0.

### The checkpoint

```go
// checkpoint is everything the driver has to remember. No part of it is kept in memory between two calls.
type checkpoint struct {
	Version int                     `json:"version"`
	Claims  map[types.UID]*prepared `json:"claims"`
}

type prepared struct {
	Namespace string         `json:"namespace"`
	Name      string         `json:"name"`
	Ready     bool           `json:"ready"` // false: the work has begun, nobody knows how far it got
	Cards     []preparedCard `json:"cards"`
	Allocated *metav1.Time   `json:"allocated,omitempty"` // tells a new allocation of the same claim from a repeated call
}

type preparedCard struct {
	Name    string `json:"name"`
	DevPath string `json:"devPath"`
	Request string `json:"request"`
	Profile string `json:"profile"`
	Wipe    bool   `json:"wipe"`
	Admin   bool   `json:"admin,omitempty"`
}

type store struct{ dir string }
```

The checkpoint is a JSON file in the folder of the driver. Three rules:

- **Read it in every call.** The driver keeps no copy in memory. During an update two instances work on the same file, and the lock of the library makes sure that they do it one after the other. A copy in memory would be out of date.
- **Replace it, never overwrite it.** A power failure in the middle of a write leaves half a file.
- **If it cannot be read, do not start.** An empty state would say "all cards are free". It is better that new pods wait until somebody has looked.

```go
// replaceFile writes a file so that a reader, or a power failure, finds the old content or the new one and never a mixture.
func replaceFile(path string, content []byte, mode os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".tmp-*") // without .json, so that no runtime reads it as a CDI file
	if err != nil {
		return err
	}
	defer os.Remove(f.Name()) // fails after the rename, which is fine
	_, err = f.Write(content)
	err = errors.Join(err, f.Chmod(mode), f.Sync(), f.Close())
	if err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync() // the new name must survive as well
}
```

`Sync` on the file makes sure that the content is on the disk before the rename. `Sync` on the folder does the same for the new name.

The version number in the file is for your future self. A new release must be able to read the file of the old one. And because an update can be rolled back, the old release must be able to read the file of the new one, or refuse clearly.

### CDI files

DRA has no fields for device nodes or mounts. The driver answers only with names, and the container runtime looks them up in CDI files.

```go
func (d *Driver) writeCDI(uid types.UID, entry *prepared) error {
	spec := &cdi.Spec{Kind: cdiKind}
	for _, card := range entry.Cards {
		if slices.ContainsFunc(spec.Devices, func(d cdi.Device) bool { return d.Name == cdiDevice(uid, card) }) {
			continue // two monitoring requests of one claim can get the same card
		}
		permissions := "rw"
		if card.Admin {
			permissions = "r"
		}
		spec.Devices = append(spec.Devices, cdi.Device{
			Name: cdiDevice(uid, card),
			ContainerEdits: cdi.ContainerEdits{
				DeviceNodes: []*cdi.DeviceNode{{Path: "/dev/" + card.Name, HostPath: card.DevPath, Permissions: permissions}},
				// One variable per card. If two devices of a container set the same variable, only one value survives.
				Env: []string{strings.ToUpper(card.Name) + "_POWER_PROFILE=" + card.Profile},
			},
		})
	}
	version, err := cdi.MinimumRequiredVersion(spec)
	if err != nil {
		return err
	}
	spec.Version = version // the oldest version that has all fields, so that older runtimes can read it
	raw, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return err
	}
	return replaceFile(d.cdiFile(uid), raw, 0o644)
}
```

For one card the result looks like this (from the test, with the temporary folder removed from the path):

```text
{
  "cdiVersion": "0.5.0",
  "kind": "ember.example.com/card",
  "devices": [
    {
      "name": "uid-one-ember1",
      "containerEdits": {
        "env": [
          "EMBER1_POWER_PROFILE=Performance"
        ],
        "deviceNodes": [
          {
            "path": "/dev/ember1",
            "hostPath": "/dev/ember1",
            "permissions": "rw"
          }
        ]
      }
    }
  ],
  "containerEdits": {}
}
```

The kubelet receives `ember.example.com/card=uid-one-ember1`, and the runtime does the rest. Decisions in this code:

- **One file per claim**, with the UID in the file name and in the device name. Unprepare can delete the file without knowing anything else, and no name is ever used twice.
- **One environment variable per card.** Two devices of one container are merged. If both set `EMBER_CARD`, one value is lost.
- **The oldest CDI version that is sufficient**, calculated by the CDI library. A runtime refuses a file with a version that it does not know.
- **The temporary file does not end in `.json`**, because the runtime reads every `.json` file in this folder.
- **Put the file where your runtime looks.** `/var/run/cdi` is the usual place for files that are created at run time, and `/etc/cdi` for static ones.

If users need to know at run time which device they have (its bus address, for example), the library can also write a metadata file into the container, with the option `EnableDeviceMetadata`. This is beta since v1.37. It has no feature gate, because only the driver does it. This driver does not use it.

### Unprepare

```go
func (d *Driver) unprepare(state *checkpoint, uid types.UID) error {
	entry, known := state.Claims[uid]
	if !known {
		return nil // done earlier, or never prepared: both are fine
	}
	var errs []error
	for _, card := range entry.Cards {
		if card.Admin {
			continue
		}
		// A card that was pulled out cannot be reset, and must not keep the pod in Terminating for ever.
		cards, _, _ := d.Monitor.Cards()
		if !slices.ContainsFunc(cards, func(c ember.Card) bool { return c.Name == card.Name }) {
			continue
		}
		errs = append(errs, d.Monitor.Bus().SetPowerProfile(card.Name, strings.ToLower(string(v1alpha1.Balanced))))
	}
	if err := errors.Join(append(errs, d.removeCDI(uid))...); err != nil {
		return err // the entry stays, so the card is not given to anybody else
	}
	delete(state.Claims, uid)
	return d.store.save(state)
}
```

Unprepare gets names and UIDs, not claims: the claim object may be deleted already. Everything it needs must be in the checkpoint. The order is the reverse of prepare: first undo the work, then forget the claim. **If something fails, the entry stays**, and so nobody else gets a card in an unknown state.

One case needs a decision: the card is no longer in the machine. If unprepare fails here, the pod stays in `Terminating` until somebody replaces the hardware. There is nothing left to reset, so this driver skips the card and succeeds.

Unlike the device plugin, this is the moment at which you could wipe the card, directly after use. This driver wipes at the start, so that a wipe also happens after a reboot or a crash. For sensitive data do both.

### Reporting back

After a successful prepare the driver writes a condition into `status.devices` of the claim. It is for people and tools. No part of Kubernetes waits for it, unless you use binding conditions. So a failure is only logged. For network devices this field is more important: it also carries interface names and IP addresses.

The code uses server-side apply with the UID of the claim. If the claim was deleted and created again with the same name, the write fails, as it should.

## DeviceClasses and configuration

A **DeviceClass** is the offer that users see. It is a cluster object, usually installed with the driver. The class for Ember:

```yaml
apiVersion: resource.k8s.io/v1
kind: DeviceClass
metadata:
  name: ember
spec:
  extendedResourceName: example.com/ember
  selectors:
    - cel:
        expression: device.driver == "ember.example.com"
  config:
    - opaque:
        driver: ember.example.com
        parameters:
          apiVersion: ember.example.com/v1alpha1
          kind: CardConfig
          powerProfile: Quiet
```

`extendedResourceName` also serves pods that only write `example.com/ember: 1`. `config` carries **opaque parameters**: Kubernetes stores them and passes them to the driver whose name is there, without looking inside. A claim can have such a block too:

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: fast-card
  namespace: default
spec:
  spec:
    devices:
      requests:
        - name: card
          exactly:
            deviceClassName: ember
            selectors:
              - cel:
                  expression: |-
                    device.capacity["ember.example.com"].memory.isGreaterThan(quantity("20Gi")) &&
                    device.attributes["ember.example.com"].firmware.isGreaterThan(semver("2.0.0"))
      config:
        - requests: [card]
          opaque:
            driver: ember.example.com
            parameters:
              apiVersion: ember.example.com/v1alpha1
              kind: CardConfig
              powerProfile: Performance
---
apiVersion: v1
kind: Pod
metadata:
  name: inference
  namespace: default
spec:
  containers:
    - name: app
      image: registry.example.com/inference:1.0
      resources:
        claims:
          - name: card
  resourceClaims:
    - name: card
      resourceClaimTemplateName: fast-card
```

### A type of your own, with a version

Treat the parameters as a small API. They have an `apiVersion` and a `kind`, because in two years you will want to change them, and old claims will still exist.

```go
// CardConfig is the content of config[].opaque.parameters.
type CardConfig struct {
	metav1.TypeMeta `json:",inline"`

	// PowerProfile defaults to Balanced.
	PowerProfile *PowerProfile `json:"powerProfile,omitempty"`

	// WipeMemory defaults to true. Only a DeviceClass may set it: with false, the next user can read what the last one left.
	WipeMemory *bool `json:"wipeMemory,omitempty"`
}
```

The pointers show the difference between "not set" and "set to false". Without them, a claim that sets only `powerProfile` would also switch the wipe off.

```go
// Decode reads one configuration. Unknown fields are errors: a silently ignored typing error costs more than a refused pod.
func Decode(raw []byte) (*CardConfig, error) {
	var head metav1.TypeMeta
	if err := json.Unmarshal(raw, &head); err != nil {
		return nil, fmt.Errorf("not a JSON object with apiVersion and kind: %w", err)
	}
	if head.APIVersion != APIVersion || head.Kind != Kind {
		return nil, fmt.Errorf("unsupported configuration %q, kind %q: this driver knows %s, kind %s", head.APIVersion, head.Kind, APIVersion, Kind)
	}
	config := &CardConfig{}
	strict := json.NewDecoder(bytes.NewReader(raw))
	strict.DisallowUnknownFields()
	if err := strict.Decode(config); err != nil {
		return nil, err
	}
	return config, nil
}
```

The merge follows the order in the allocation, in which the entries of the class come before those of the claim:

```go
// settingsFor merges the configurations that apply to one device. Those of the class come first in the list.
func settingsFor(claim *resourceapi.ResourceClaim, result resourceapi.DeviceRequestAllocationResult) (v1alpha1.Settings, error) {
	settings := v1alpha1.Defaults()
	for _, c := range resourceclaim.ConfigForResult(claim.Status.Allocation.Devices.Config, result) {
		if c.Opaque.Driver != Name {
			continue
		}
		fromClass := c.Source == resourceapi.AllocationConfigSourceClass
		config, err := v1alpha1.Decode(c.Opaque.Parameters.Raw)
		if err == nil {
			err = config.Validate(fromClass)
		}
		if err != nil {
			return settings, fmt.Errorf("configuration %s for request %s: %w", c.Source, result.Request, err)
		}
		config.Apply(&settings)
	}
	return settings, nil
}
```

`resourceclaim.ConfigForResult` finds the entries that apply to one device, also for requests with alternatives. `Source` says who wrote the entry. This is how `wipeMemory` stays with the administrator:

```go
// Validate checks the values. fromClass says whether an administrator wrote the configuration.
func (c *CardConfig) Validate(fromClass bool) error {
	if c.PowerProfile != nil {
		switch *c.PowerProfile {
		case Balanced, Performance, Quiet:
		default:
			return fmt.Errorf("powerProfile: unsupported value %q, use Balanced, Performance or Quiet", *c.PowerProfile)
		}
	}
	if c.WipeMemory != nil && !fromClass {
		return fmt.Errorf("wipeMemory: may only be set in a DeviceClass")
	}
	return nil
}
```

> [!warning] The claim is written by the user
> Everything in a claim's configuration comes from the person who may create claims in a namespace, and your driver runs as root. Never use a value as a path, a command or an unchecked number. Decide for each field whether it may come from a claim or only from a class. Users normally cannot create classes.

### Where a mistake is noticed

The API server checks only that the parameters are an object of at most 10 KiB. The scheduler does not look inside. A claim with `powerProfile: Turbo` was allocated and its pod was bound. Only then did the driver say no:

```text
prepare dynamic resources: NodePrepareResources failed for ResourceClaim turbo-card-kq26j: configuration FromClaim for request card: powerProfile: unsupported value "Turbo", use Balanced, Performance or Quiet
```

The pod keeps its place and the card, stays `Pending`, and the kubelet tries for ever. You have three places for an earlier check:

| Place | Sees the mistake | Price |
|---|---|---|
| The driver, in prepare | When the pod is on the node | None. You need it in any case |
| ValidatingAdmissionPolicy | At `kubectl apply` | Rules written twice, in Go and in CEL |
| Validating webhook with the same Go package | At `kubectl apply` | One more service that must be available ([[02 - Writing Admission Webhooks]]) |

The driver's own check is not optional. Objects can be older than the webhook, or the webhook can be off. For many drivers a policy with one or two rules is the best addition. If you write a webhook, remember that ResourceClaims **and** ResourceClaimTemplates **and** DeviceClasses contain the block.

## Starting, stopping and updating the driver

```go
// Start registers with the kubelet and publishes the cards of this node.
func Start(ctx context.Context, o Options) (*Driver, error) {
	d := &Driver{Options: o, store: store{dir: o.DataDir}, done: make(chan struct{})}
	if _, err := d.store.load(); err != nil {
		return nil, err // better no driver than one that has forgotten which cards are in use
	}
	helper, err := kubeletplugin.Start(ctx, d,
		kubeletplugin.DriverName(Name),
		kubeletplugin.NodeName(o.NodeName),
		kubeletplugin.KubeClient(o.Kube),
		kubeletplugin.RegistrarDirectoryPath(o.RegistryDir),
		kubeletplugin.PluginDataDirectoryPath(o.DataDir),
		kubeletplugin.RollingUpdate(o.PodUID),
	)
	if err != nil {
		return nil, err
	}
	d.helper = helper
	if err := d.publish(ctx); err != nil {
		helper.Stop()
		return nil, err
	}
	go d.follow(ctx)
	return d, nil
}
```

The checkpoint is read first. Then `kubeletplugin.Start` serves the DRA socket and then the registration socket. The kubelet watches the registration folder, `/var/lib/kubelet/plugins_registry/`. It connects as soon as a socket appears there, and it takes the driver out when the socket disappears. This is why a DRA driver needs no code for a kubelet restart: the new kubelet finds the socket again. The kubelet deletes nothing in this folder.

Background problems arrive in `HandleError`:

```go
// HandleError receives problems from the background work of the library.
func (d *Driver) HandleError(ctx context.Context, err error, msg string) {
	utilruntime.HandleErrorWithContext(ctx, err, msg)
	var dropped *resourceslice.DroppedFieldsError
	if errors.As(err, &dropped) {
		klog.InfoS("The API server does not know all fields of this driver, check its version and feature gates", "features", dropped.DisabledFeatures())
	}
	if !errors.Is(err, kubeletplugin.ErrRecoverable) {
		d.Fatal(fmt.Errorf("%s: %w", msg, err))
	}
}
```

`DroppedFieldsError` is worth its own line in the log. It says that the API server accepted the slice but removed fields that it does not know, because it is older or a feature gate is off. Without this message you would search for your missing taint for a long time. For errors that are not recoverable, end the process and let the kubelet start it again. Do not call `Stop` inside `HandleError`. The library forbids it, because `Stop` waits for the code that is calling you.

### Two instances at the same time

`kubeletplugin.RollingUpdate(podUID)` puts the UID of the pod into the socket names. The old and the new driver can then be registered together, and a DaemonSet with `maxSurge: 1` starts the new pod before it stops the old one. The kubelet uses the instance that registered last, but it may still call the old one. Therefore:

- **No state in memory** that the other instance does not see. This driver reads the checkpoint in each call.
- **The lock is yours for free.** The library takes a file lock around prepare and unprepare, as long as `Serialize` is on, which is the default.
- **Both instances publish slices.** They have the same pool name. If the new version publishes different attributes, the two write against each other until the old one ends.
- **End cleanly on `SIGTERM`.** Then the sockets disappear, and the kubelet changes to the other instance at once. After a `SIGKILL` they stay, and the documentation of the library says that a new instance cannot remove them.

The test against the real plugin watcher: old driver prepares a claim, new driver starts, old driver stops, new driver prepares a second claim and **unprepares the first**, which it had never seen. The slice kept its name, so the scheduler saw no gap.

When the last driver ends, its slices stay for a while. After 30 seconds without a registered driver, the kubelet deletes them (30.0 s in the test). A pod that ends in this time cannot be cleaned up:

```text
unprepare dynamic resources: DRA driver ember.example.com is not registered
```

It stays in `Terminating` until a driver returns. This protects the card. It also means that a drain must not remove the driver first. A DaemonSet does this correctly: `kubectl drain --ignore-daemonsets` leaves its pods in place.

### Health stream and liveness probe

```go
// WatchHealthStatus streams the health of all cards to the kubelet, which shows it in the pod status.
func (d *Driver) WatchHealthStatus(ctx context.Context, reports chan<- kubeletplugin.DeviceHealthReport) error {
	lease := 3 * d.Resend
	for {
		cards, checked, changed := d.Monitor.Cards()
		// If the monitor hangs, say nothing. The kubelet then changes the health to Unknown, which is the truth.
		if time.Since(checked) < lease {
			report := kubeletplugin.DeviceHealthReport{}
			for _, c := range cards {
				report.Devices = append(report.Devices, kubeletplugin.DeviceHealth{
					PoolName: d.NodeName, DeviceName: c.Name, Health: health(c.State), Message: c.Reason,
					LastUpdated: checked, HealthCheckTimeout: lease,
				})
			}
			select {
			case <-ctx.Done():
				return nil
			case reports <- report:
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-changed:
		case <-time.After(d.Resend):
		}
	}
}
```

The kubelet turns a device to `Unknown` if no new report arrives within `HealthCheckTimeout`. So the driver repeats its report, and, more important, **it stops repeating when its own data is old.** A loop that always sends "healthy" proves only that the loop is running.

After the card failed, the kubelet code produced this entry for the pod status (name of the claim, device, health and message):

```text
claim:card ember.example.com/card=d8c00e5d-bcf5-460a-b708-94e65faaeaa4-ember0 Unhealthy ECC errors
```

The documentation asks for a liveness probe that uses the gRPC socket. The driver binary has a switch for it. It calls its own two sockets, the second time with an empty list of claims:

```go
// Probe asks both sockets of one instance. The empty prepare call goes through the whole server and the lock, and changes nothing.
func Probe(ctx context.Context, registryDir string, pod types.UID) error {
	var info *registration.PluginInfo
	err := call(filepath.Join(registryDir, kubeletplugin.RollingUpdateRegistrarSocketFile(registryDir, Name, pod)), func(c *grpc.ClientConn) (err error) {
		info, err = registration.NewRegistrationClient(c).GetInfo(ctx, &registration.InfoRequest{})
		return err
	})
	if err != nil {
		return fmt.Errorf("registration socket: %w", err)
	}
	err = call(info.Endpoint, func(c *grpc.ClientConn) error {
		_, err := dra.NewDRAPluginClient(c).NodePrepareResources(ctx, &dra.NodePrepareResourcesRequest{})
		return err
	})
	if err != nil {
		return fmt.Errorf("DRA socket: %w", err)
	}
	return nil
}
```

Ask the library for the name of the registration socket, as this code does. For a long driver name it chooses a shorter form, and a probe with a name of its own would then restart a healthy driver again and again.

An empty prepare call passes through the server and the lock. A driver that hangs in prepare with the lock taken fails the probe and is restarted. Give the probe more time than your slowest prepare takes, or it will kill a driver that is only busy.

## Rights and limits for the driver

A DRA driver runs on every node, as root, with a token for the API server. If one node is taken over, the attacker has that token. The question is what it can do on **other** nodes.

### RBAC

This is the complete role. The test with real components ran the driver with exactly these rights, through a token that was bound to a pod on the node:

```yaml
kind: ClusterRole
metadata:
  name: ember-dra-driver
rules:
  - apiGroups: [resource.k8s.io]
    resources: [resourceslices]
    verbs: [list, watch, create, update, delete]
  - apiGroups: [resource.k8s.io]
    resources: [resourceclaims]
    verbs: [get]
  - apiGroups: [""]
    resources: [nodes]            # the Node becomes the owner of the slices
    verbs: [get]
  - apiGroups: [resource.k8s.io]
    resources: [resourceclaims/status]
    verbs: [patch]
  - apiGroups: [resource.k8s.io]
    resources: [resourceclaims/driver]
    verbs: ["associated-node:patch"]
    resourceNames: [ember.example.com]
```

The last two rules belong together. Writing the status of a claim needs two rights in v1.38:

1. `patch` on `resourceclaims/status`, the usual right.
2. A right on `resourceclaims/driver`, a name that exists only for authorization, with your driver as resource name. The verb has a prefix. `associated-node:patch` allows it only for claims that are allocated on the node of the calling pod. `arbitrary-node:patch` allows it for all nodes and is meant for central controllers.

The second check comes from `DRAResourceClaimGranularStatusAuthorization` (beta, on since v1.36). The API server learns the node from the token: tokens that the kubelet requests for a pod contain the name of its node. If you upgrade a cluster to v1.36 or later and your driver begins to log `changing status.devices requires resource="resourceclaims/driver"`, this rule is missing.

### Admission policy for slices

RBAC cannot say "only slices of your own node". With the role above, the driver on node A may delete or change the slices of node B. The NodeRestriction admission plugin does not help. It checks requests of kubelets, and your driver is a ServiceAccount. The project recommends a ValidatingAdmissionPolicy and has one in its example driver. This is the version for Ember:

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: ember-slices-own-node
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [resource.k8s.io]
        apiVersions: ["*"]
        operations: [CREATE, UPDATE, DELETE]
        resources: [resourceslices]
  matchConditions:
    - name: is-ember-driver
      expression: request.userInfo.username == "system:serviceaccount:ember-system:ember-dra-driver"
  variables:
    - name: userNode
      expression: request.userInfo.extra[?'authentication.kubernetes.io/node-name'][0].orValue('')
    - name: slice
      expression: 'request.operation == "DELETE" ? oldObject : object'
  validations:
    - expression: variables.userNode != ""
      message: the token is not bound to a pod on a node
    - expression: variables.slice.spec.?nodeName.orValue("") == variables.userNode
      messageExpression: '"the driver on node " + variables.userNode + " may only change slices of its own node"'
    - expression: variables.slice.spec.driver == "ember.example.com"
      message: the driver may only change its own slices
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: ember-slices-own-node
spec:
  policyName: ember-slices-own-node
  validationActions: [Deny]
```

Two attempts with the driver's own token, from the test (shortened at the start):

```text
denied request: the driver on node own may only change slices of its own node
denied request: the driver may only change its own slices
```

A third attempt used a token without a pod. It failed too, because such a token has no node.

What remains: the driver may still read all slices, and `get` on `resourceclaims` covers all namespaces. Nothing in the role lets it change what the scheduler has allocated, which would need `resourceclaims/binding`. Do not add rights on Secrets or pods. [[04 - Service Accounts and Workload Identity]] explains bound tokens, and [[05 - Admission Control, Webhooks and CEL Policies]] the policy language.

### The DaemonSet

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: ember-dra-driver
  namespace: ember-system
spec:
  selector:
    matchLabels: {app: ember-dra-driver}
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1                 # needs kubeletplugin.RollingUpdate in the driver
      maxUnavailable: 0
  template:
    metadata:
      labels: {app: ember-dra-driver}
    spec:
      serviceAccountName: ember-dra-driver
      priorityClassName: system-node-critical
      nodeSelector:
        example.com/ember-interface: dra
      containers:
        - name: driver
          image: registry.example.com/ember-dra-driver:1.0.0
          env:
            - name: NODE_NAME
              valueFrom: {fieldRef: {fieldPath: spec.nodeName}}
            - name: POD_UID
              valueFrom: {fieldRef: {fieldPath: metadata.uid}}
          livenessProbe:
            exec: {command: [/ember-dra-driver, -probe]}
            timeoutSeconds: 10
            periodSeconds: 30
          resources:
            requests: {cpu: 20m, memory: 40Mi}
            limits: {memory: 128Mi}
          securityContext:
            privileged: true      # writes to /sys and to folders that belong to root
          volumeMounts:
            - {name: registry, mountPath: /var/lib/kubelet/plugins_registry}
            - {name: plugins, mountPath: /var/lib/kubelet/plugins}
            - {name: cdi, mountPath: /var/run/cdi}
            - {name: sys, mountPath: /sys}
      volumes:
        - name: registry
          hostPath: {path: /var/lib/kubelet/plugins_registry}
        - name: plugins
          hostPath: {path: /var/lib/kubelet/plugins}
        - name: cdi
          hostPath: {path: /var/run/cdi, type: DirectoryOrCreate}
        - name: sys
          hostPath: {path: /sys}
```

`POD_UID` is needed for the socket names, `NODE_NAME` for the pool. Mount `/var/lib/kubelet/plugins` and not only your own subfolder, because the subfolder does not exist before the first start. The priority class keeps the driver on a full node. The driver has the memory limit but no CPU limit, since a slow prepare delays every pod.

## Testing without hardware

Three levels, from fast to real. Each one finds other mistakes.

| Level | What is real | Finds | Time here |
|---|---|---|---|
| 1. Fake kubelet | Your code, gRPC, sockets | Wrong answers, missing idempotency, leaks | 16 s |
| 2. API server, scheduler and kubelet packages | Everything except kubelet main loop, runtime, hardware | Missing rights, wrong field values, wrong assumptions about the kubelet | 36 s |
| 3. A real node | Everything | Permissions of the device node, CDI in the runtime, SELinux, timing | Your lab |

### Level 1: a fake kubelet

The fake kubelet is a program of about 200 lines that speaks the other side of both protocols, over sockets in a temporary folder. For the device plugin it is a small registration server that calls back, as the real one does:

```go
// Register calls the plugin back before it answers, as the kubelet does.
func (k *DevicePlugins) Register(ctx context.Context, r *api.RegisterRequest) (*api.Empty, error) {
	k.mu.Lock()
	refuse := k.refuse
	k.mu.Unlock()
	if refuse != nil {
		return nil, refuse
	}
	if r.Version != api.Version {
		return nil, fmt.Errorf("version %q is not supported", r.Version)
	}
	conn, err := grpc.NewClient("unix:"+filepath.Join(k.Dir, r.Endpoint), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return nil, err
	}
	e := &Endpoint{Resource: r.ResourceName, Socket: r.Endpoint, Client: api.NewDevicePluginClient(conn), Lists: make(chan []*api.Device, 100), conn: conn}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if e.Options, err = e.Client.GetDevicePluginOptions(ctx, &api.Empty{}); err != nil {
		conn.Close()
		return nil, err
	}
	stream, err := e.Client.ListAndWatch(context.Background(), &api.Empty{})
	if err != nil {
		conn.Close()
		return nil, err
	}
	go func() {
		defer close(e.Lists)
		for {
			m, err := stream.Recv()
			if err != nil {
				return
			}
			e.Lists <- m.Devices
		}
	}()
	k.mu.Lock()
	k.endpoints = append(k.endpoints, e)
	k.mu.Unlock()
	k.Registered <- e
	return &api.Empty{}, nil
}
```

For DRA, the fake does what the kubelet does when it finds a new socket:

```go
// RegisterDRA does what the kubelet does when it finds a new socket: ask who is there, connect, and report the result.
func RegisterDRA(ctx context.Context, socket string) (*DRAPlugin, error) {
	conn, err := dial(socket)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	reg := registration.NewRegistrationClient(conn)
	info, err := reg.GetInfo(ctx, &registration.InfoRequest{})
	if err != nil {
		return nil, err
	}
	if info.Type != registration.DRAPlugin || !slices.Contains(info.SupportedVersions, dra.DRAPluginService) {
		err := fmt.Errorf("type %q with services %v is not supported", info.Type, info.SupportedVersions)
		_, notifyErr := reg.NotifyRegistrationStatus(ctx, &registration.RegistrationStatus{Error: err.Error()})
		return nil, errors.Join(err, notifyErr)
	}
	service, err := dial(info.Endpoint)
	if err != nil {
		return nil, err
	}
	if _, err := reg.NotifyRegistrationStatus(ctx, &registration.RegistrationStatus{PluginRegistered: true}); err != nil {
		service.Close()
		return nil, err
	}
	return &DRAPlugin{Info: info, Client: dra.NewDRAPluginClient(service), Health: health.NewDRAResourceHealthClient(service), conn: service}, nil
}
```

The tests then read like the list of situations in the summary. A kubelet restart is:

```go
func TestKubeletRestart(t *testing.T) {
	r := newRig(t)
	r.startKubelet(t)
	r.startPlugin(t)
	first := receive(t, r.kubelet.Registered)
	r.kubelet.Stop()
	time.Sleep(200 * time.Millisecond)
	if err := r.kubelet.Start(); err != nil {
		t.Fatal(err)
	}
	second := receive(t, r.kubelet.Registered)
	if second.Socket == first.Socket {
		t.Fatal("the socket name was used again")
	}
	if got := len(receive(t, second.Lists)); got != 4 {
		t.Fatalf("%d cards after the restart", got)
	}
}
```

A killed process needs a real process. The test binary starts itself a second time as the plugin and kills it with `SIGKILL`. Only then can you see that the socket stays behind.

> [!tip] Keep the test folder short
> The path of a Unix socket may have at most 107 bytes on Linux. `t.TempDir()` contains the name of the test and is quickly too long. The tests use `os.MkdirTemp` with a prefix of one letter. In production, count the bytes too: folder, driver name and pod UID together make a long path. The library has shorter names for this case.

**What a fake kubelet does not prove.** It proves that your answers agree with **my reading** of the protocol. It does not check capacity, choose devices, store checkpoints, or time out. If I believe something wrong about the kubelet, the fake and the plugin are wrong together, and the test passes.

### Level 2: real components as libraries

Kubernetes is written in Go, so a test can import parts of it. The module needs `k8s.io/kubernetes v1.38.0` and a `replace` line for every staging module, as in [[01 - Writing a Scheduler Plugin]]. A second Go module keeps this load out of the module that you ship.

The scheduler, the claim controller and the eviction controller have public constructors. The DRA manager of the kubelet and its plugin watcher also accept a folder. Only the device manager does not: its public constructor always uses `/var/lib/kubelet`, where no test may go. The internal constructor takes a path, and the test reaches it with a linker directive:

```go
// newDeviceManager is not exported. The exported constructor works only in /var/lib/kubelet, where no test may go.
//
//go:linkname newDeviceManager k8s.io/kubernetes/pkg/kubelet/cm/devicemanager.newManagerImpl
func newDeviceManager(logger klog.Logger, socketPath string, topology []cadvisorapi.Node, store topologymanager.Store) (*devicemanager.ManagerImpl, error)
```

> [!warning] This is a trick for tests only
> `go:linkname` goes around the rules of the language. It can break with every release, and it has no place in a program that you ship. The gain is large here: the behaviour in the restart tables comes from the kubelet's own code and not from my description of it.

A test then plays the part of the kubelet that is missing, and asks for the options of a container:

```go
// Admit reserves the devices of a pod, prepares its claims, and returns the options for its first container.
func (k *Kubelet) Admit(ctx context.Context, pod *v1.Pod) (*Container, error) {
	k.mu.Lock()
	k.pods[string(pod.UID)] = pod
	k.mu.Unlock()
	first := &pod.Spec.Containers[0]
	if err := k.Devices.Allocate(ctx, pod, first, lifecycle.AddOperation); err != nil {
		return nil, err
	}
	if err := k.DRA.PrepareResources(ctx, pod); err != nil {
		return nil, err
	}
	return k.StartContainer(ctx, pod)
}
```

### Level 3: what to check on a real node

Do this on a node that you can lose, for each combination of runtime and operating system that you support:

- Open the device in the container and use it, as a user that is not root. Permissions of device nodes and SELinux or AppArmor rules are visible only here.
- Look into the running container: is every device node, mount and variable of the CDI file there, and nothing else?
- Restart the kubelet and then the container runtime while a pod computes. Is the result still correct?
- Reboot the node with pods on it. `/var/run` is empty, your checkpoint is not.
- Kill the driver with `SIGKILL` in the middle of a prepare, many times in a loop.
- Delete a pod by force while its process does not react, and start another one for the same card.
- Update and roll back the DaemonSet under load.
- Pull out a card, if the hardware allows it, or unbind its kernel driver.
- Start 50 pods at once and measure prepare. The kubelet waits 45 seconds.

## Moving from a device plugin to DRA

The extended resource mapping makes this possible without changing a single pod. In the test, two pods with the same manifest (`example.com/ember: 1`) ran on two nodes, one with the plugin and one with the driver:

```text
device plugin: 1 device nodes, CDI []
DRA: 0 device nodes, CDI [ember.example.com/card=b54fb859-5478-4cb0-a821-a164f31f5018-ember0]
```

The scheduler decides per node. If the node reports the resource through a device plugin, the plugin is used, otherwise DRA. So you can move node by node:

1. **Compare what the container gets.** In my test the variable `EMBER_CARDS` existed only with the plugin. An application that reads it would break. Add missing variables and mounts to the CDI file first. (Ember shows this problem on purpose.)
2. Install the DeviceClass with `extendedResourceName`, the role and the policy. On nodes with the plugin nothing changes.
3. Give the two DaemonSets node selectors that exclude each other. The manifests here use the label `example.com/ember-interface`.
4. For each node: **drain it**, change the label, wait until the plugin is gone and the slices are there, then allow pods again.
5. When all nodes are done, delete the plugin. New pods can now use claims and ask for properties.

The way back is the same with the label changed back, and it needs a drain too.

Quotas survive the move. The documentation says that a ResourceQuota for `requests.example.com/ember` also counts the devices that DRA provides, once a class carries that name.

> [!danger] Drain first, or two pods get the same card
> The new driver does not know what the old plugin has given away. The plugin never knew it either. With its checkpoint empty, the driver finds every card free, wipes one and gives it away. Example 3 below shows it with real components.

## Worked examples

Examples 1 to 3 are **as run** in the tests with real components. Example 4 is calculated.

### Example 1: one claim from the pod to the card

A node has 4 cards. The pod and the template are those from the section on configuration.

1. The driver starts with the token of its pod and publishes one slice with 4 cards.
2. The claim controller creates a claim from the template. The scheduler finds a card with more than 20 GiB and a firmware above 2.0.0. The pod was bound 19 ms after its creation. No image, no kubelet and an almost empty cluster: do not expect this number elsewhere.
3. The kubelet code calls prepare. The runtime would get:

```text
[ember.example.com/card=d8c00e5d-bcf5-460a-b708-94e65faaeaa4-ember0]
```

4. The card has the profile `performance`. The class said `Quiet`, the claim said `Performance`, and the claim comes later.
5. The claim has an entry in `status.devices`. This proves that the last two rules of the role are enough.
6. The test makes the card fail. The kubelet's status for the pod changes to `Unhealthy ECC errors`.
7. The pod is removed. The CDI file is gone and the profile is `balanced` again.

### Example 2: a kubelet restart during a computation

1. A pod has a card. The test sets the `wipe` file of the card back to 0, which stands for "the pod has written data".
2. The kubelet part stops and starts again with the same folder.
3. The slices of the node disappear.
4. The driver is registered again after 0.03 s, without having done anything. The kubelet prepares the claim a second time.
5. The answer is the same CDI name, and `wipe` is still 0. **The data has survived.**
6. The slices are back after 29.7 s.

I removed `&& !entry.Ready` from the code to see whether the tests notice. Both tests for this case failed, with `wipe 1`. In production you would see a pod with wrong results after a kubelet update, and nothing in any log.

### Example 3: the move without a drain

1. One node, one card, device plugin. The first pod gets `ember0` and keeps running.
2. The plugin stops. `allocatable` drops to 0, as it should.
3. The DRA driver starts and publishes `ember0`.
4. A second pod asks for `example.com/ember: 1`. The node has no plugin resource now, so the scheduler uses DRA:

```text
first pod: ember0, still running; second pod: [ember.example.com/card=2419a37d-9c89-478f-b522-cd2d7e586393-ember0]; memory wiped: 1
```

Two pods have the same card, and the memory of the first one is erased. No component reported an error, and each one worked as designed.

### Example 4: how long new pods wait after a kubelet restart

Assume that you update the kubelet on 100 nodes, 5 at a time, and that the kubelet is away for 10 seconds each time. While it is away it starts no pods. When it comes back, the cards have to come back too:

- **Device plugin** with a check every second: 10 s plus about 1 s until a new pod can get a card.
- **DRA driver**: 10 s plus 30 s, because the starting kubelet deletes the slices.
- 100 nodes in groups of 5 are 20 rounds. If you wait for the cards before the next round, that is about 20 × 40 s = 13 minutes for DRA and about 20 × 11 s = 4 minutes for the plugin.

Running pods continue in both cases. The difference matters only if new pods cannot wait 40 seconds.

## Good practice

- **Documented:** start your gRPC server before you register, watch for the deletion of your socket, and register again after a kubelet restart.
- **Documented:** publish slices only for your own node, and enforce it with an admission policy.
- **Documented:** offer a liveness probe through the gRPC sockets, and support seamless upgrades.
- **Rule of thumb:** make every path configurable from the first line. *Why:* the alternative is a test that needs root and a node. *Test:* start two copies on one machine.
- **Rule of thumb:** for every step in prepare write down what happens when it runs a second time while the pod is running. *Test:* call prepare twice with a change in between.
- **Rule of thumb:** write the intention before you act and the result after it. *Test:* let each step fail once and repeat the call.
- **Rule of thumb:** refuse to start with a damaged checkpoint, and say in the message which file it is. *Test:* cut the file in half.
- **Rule of thumb:** keep broken devices visible, as unhealthy or tainted. *Why:* a device that disappears causes no alarm. *Test:* compare capacity and allocatable in your monitoring.
- **Rule of thumb:** do not put values into slices that change more often than once in several minutes. *Test:* count the updates of your slices in an hour without events.
- **Rule of thumb:** treat resource names, driver name, attribute names, taint keys and configuration fields as an API. *Why:* they are in the manifests of your users.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| After a kubelet restart the node has 0 devices until the plugin pod is restarted by hand | The plugin does not notice that its socket was deleted | Check the socket, end the session, register again |
| Registration ends with a timeout | The plugin registers before it listens | Listen first |
| The device plugin pod hangs in `Terminating` for its whole grace period | `ListAndWatch` does not return at shutdown | End the stream before the graceful stop |
| Pods fail with `UnexpectedAdmissionError` | `Allocate` or `GetPreferredAllocation` returned an error, or no healthy device was left | Read the message in the pod status. Send health changes without delay |
| Data of one pod is visible to the next | No cleaning, or cleaning only in `Allocate` | `PreStartContainer`, or prepare in DRA |
| A running pod loses its device memory after a kubelet restart | Prepare repeats destructive steps | A `ready` mark in the checkpoint |
| New pods wait about 30 s after each kubelet restart | The library repairs deleted slices with a delay | Expected. Plan for it |
| Slices are deleted and created all the time | Two writers for one pool, or names that the library does not recognise | One writer per pool and driver, except during an update |
| Changes do not appear in the slice | One invalid value blocks the update | Read the driver's log, check limits before publishing |
| A taint or other new field is missing in the slice | API server is older or the gate is off (`DroppedFieldsError`) | Upgrade, or do not depend on the field |
| Pod is bound but `Pending` with `FailedPrepareDynamicResources` | Prepare fails: configuration, hardware, card still in use | The event contains the message of the driver |
| Prepare says that the claim has a new allocation | A pod was deleted by force, and its claim was allocated again before the node had cleaned up | Delete the new pod as well, so that the kubelet can call unprepare |
| `DRA driver ... is not registered` | Driver pod is not running, or its registration socket is in the wrong folder | Check the pod and the host path |
| Pod stays in `Terminating` | Unprepare fails, or the driver was removed first | Bring the driver back. Make unprepare tolerant of missing hardware |
| Driver logs that changing `status.devices` is forbidden | Rule for `resourceclaims/driver` is missing | Add it with `associated-node:` verbs |
| Container starts without the device | The runtime does not read your CDI folder, or CDI is off | Compare the folder with the runtime's configuration |
| Many pods deleted at once | `NoExecute` taint from a wrong sensor | Fix the check. Prefer `NoSchedule` |

## Debugging

Go from the outside to the inside. First: does the cluster see the device?

```text
kubectl get node <node> -o jsonpath='{.status.capacity}{"\n"}{.status.allocatable}{"\n"}'
kubectl get resourceslices --field-selector spec.nodeName=<node>
kubectl get resourceslices -o yaml        # attributes, taints, generation, count
kubectl describe pod <pod>                # events: FailedPrepareDynamicResources
kubectl get resourceclaim <claim> -o yaml # allocation, reservedFor, status.devices
```

I did not run these commands, since there was no complete cluster.

| What you see | Meaning |
|---|---|
| Capacity 4, allocatable 0 | All devices unhealthy, or the plugin is gone since less than 5 minutes |
| Capacity 0 | Kubelet restarted and nobody has registered |
| Resource not listed | Never registered, or gone for more than 5 minutes |
| No slices for the node | Driver not registered for 30 s, or kubelet restarted a moment ago |
| Slices with different generations | An update is running. If it stays so, the driver cannot finish it: read its log |

Then on the node: does the socket exist (`device-plugins/`, `plugins_registry/`), does the driver's log show the registration, is there a CDI file for the UID of the claim, and what does your checkpoint say? The kubelet has its own files: `kubelet_internal_checkpoint` for device plugins and `dra_manager_state` for DRA. Read them, and never edit them.

Metrics of the kubelet for both interfaces, all of them alpha in v1.38:

| Metric | Use |
|---|---|
| `kubelet_device_plugin_registration_total` | A rising value without kubelet restarts: the plugin crashes in a loop |
| `kubelet_device_plugin_devices` | Devices by resource and health |
| `kubelet_device_plugin_alloc_duration_seconds` | Slow `Allocate` |
| `dra_operations_duration_seconds` | All claims of a pod together |
| `dra_grpc_operations_duration_seconds` | Your driver alone, by method and status code |
| `dra_resource_claims_in_use` | Claims in use, by driver |

Add metrics of your own for what only you know: devices by state, age of the last scan, duration of wipe and setup, entries in the checkpoint that are not ready.

Which pod uses which device? The kubelet's PodResources API answers this for both interfaces, over a local socket. It has been stable since v1.28 and is what monitoring agents use.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| CDI in device plugins | "Device Plugins" page: the gate `DevicePluginCDIDevices` must be enabled | The gate no longer exists in `pkg/features/kube_features.go` | `cdi_devices` always works. Do not set the gate |
| Overlap of two device plugin instances | `pkg/kubelet/pluginmanager/pluginwatcher/README.md`: only supported for DRA, the device plugin handler removes the resource for a moment | `pkg/kubelet/cm/devicemanager/manager.go` tracks several instances by socket. In the test the count stayed the same | It works with unique socket names. Since the README does not promise it, test it again with each release |
| `options` in `RegisterRequest` | The API has the field | `pkg/kubelet/cm/devicemanager/plugin/v1beta1/` uses only `GetDevicePluginOptions` | Implement the call. The field alone has no effect |
| Attribute with the driver's own prefix | The DRA API page shows `dra.example.com/supported-models` in a slice of the same driver | The API server accepts it (tested). The library refuses redundant prefixes before publishing (`resourceslice/resourceslicecontroller.go`) | Publish short names |
| Origin of `dra_grpc_operations_duration_seconds` | The DRA administration page calls it a metric of the kubelet plugin | The kubelet publishes it, with the label `driver_name` | Scrape the kubelet, not the driver |
| Time of `Allocate` | "Device Plugins" page: called during container creation | The kubelet calls it when it admits the pod (`pkg/kubelet/cm/devicemanager/manager.go`) | An error rejects the whole pod. A restart of the container does not repeat the call |
| Pods with devices after a reboot | "What Happens After A Node Restart" page: the kubelet calls the plugin again to confirm the allocation | It compares its checkpoint with the healthy devices. If they are there, it does not call `Allocate` (same file) | Do not wait for a second `Allocate`. Use `PreStartContainer` |
| Generation of a pool | API reference: the driver must change it in all slices whenever something changes | The library keeps it if one update of one slice is enough (`resourceslice/resourceslicecontroller.go`) | The same generation does not prove that nothing has changed |
| Length of an attribute | The DRA API page: at most 64 characters | The API server counts bytes (`pkg/apis/resource/validation/validation.go`) | Cut by bytes, and not in the middle of a character |
| Device plugin versions | The version table ends at v1.26 | `v1beta1` is still the only version (`staging/src/k8s.io/kubelet/pkg/apis/deviceplugin/v1beta1/constants.go`) | Nothing to do |

## Checklist

Both interfaces:

- [ ] All folders and socket paths are parameters.
- [ ] Broken devices stay visible.
- [ ] Restart of the kubelet, clean stop and `SIGKILL` of the program are tested.
- [ ] Names are under a domain that you own.
- [ ] The image is treated like a part of the node: pinned, scanned, small.

Device plugin:

- [ ] Listens before it registers, uses a new socket name each time, removes dead sockets.
- [ ] Sends the full list at once and after each change.
- [ ] `Allocate` and `GetPreferredAllocation` do not block and fail only for a good reason.
- [ ] Cleaning happens in `PreStartContainer`.

DRA driver:

- [ ] Prepare can be repeated while the pod is running, without harm.
- [ ] The checkpoint is written before the first change, replaced atomically, and has a version.
- [ ] A new allocation of a known claim is not treated as a repeated call.
- [ ] Unprepare accepts unknown claims, missing claims and missing hardware.
- [ ] A card that is still in use is not given away again.
- [ ] At most 64 devices per slice, values checked before publishing, an empty slice for an empty node.
- [ ] Configuration has a version, is decoded strictly, and separates class from claim.
- [ ] `NoExecute` is used only for devices that give wrong results.
- [ ] Role with `associated-node:` verbs, and an admission policy for slices.
- [ ] Rolling update with two instances is tested, and so is the way back.
- [ ] Nodes are drained before the interface changes.

## Try it yourself

Use a throwaway cluster, or only the tests on your machine.

1. **Goal:** see the difference between the two restart paths. Write a device plugin that offers two imaginary devices, and restart the kubelet of a test node. *Observe:* `capacity` and `allocatable` of the node, second by second, and the names in the socket folder.
2. **Goal:** find a destructive repeat. Take any prepare function, write down its steps, and call it twice in a test with a change between the calls. *Observe:* which steps overwrite the change.
3. **Goal:** understand generations. Publish more devices than fit into one slice, then change one device, and then remove one. *Observe:* generation and count in each slice, with a watch.
4. **Goal:** feel the limits of a check in the driver. Create a claim with a wrong opaque value and then write a policy that refuses it. *Observe:* where the user sees the message in each case.

## Sources

Documentation (read for v1.38):

- [Device Plugins](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/) and [Device plugin API versions](https://kubernetes.io/docs/reference/node/device-plugin-api-versions/)
- [Dynamic Resource Allocation](https://kubernetes.io/docs/concepts/resource-management/dynamic-resource-allocation/) with its pages on the API, features, device taints and observability
- [Good practices for DRA as a cluster administrator](https://kubernetes.io/docs/concepts/cluster-administration/dra/)
- [Harden Dynamic Resource Allocation in Your Cluster](https://kubernetes.io/docs/tasks/administer-cluster/hardening-dra/) and the [hardening guide for DRA](https://kubernetes.io/docs/concepts/security/hardening-guide/dynamic-resource-allocation/)
- [Standard device attributes](https://kubernetes.io/docs/reference/node/dra-standard-device-attributes/)

Source of Kubernetes v1.38.0:

- `staging/src/k8s.io/kubelet/pkg/apis/deviceplugin/v1beta1/` (contract), `pkg/kubelet/cm/devicemanager/` (kubelet side)
- `staging/src/k8s.io/dynamic-resource-allocation/kubeletplugin/`, `resourceslice/`, `resourceclaim/`, `deviceattribute/`
- `pkg/kubelet/cm/dra/`, `pkg/kubelet/pluginmanager/`
- `staging/src/k8s.io/api/resource/v1/types.go` (limits), `pkg/registry/resource/utils.go` (rights for claim status), `plugin/pkg/admission/noderestriction/admission.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (state of the features)

Other projects:

- [DRA example driver](https://github.com/kubernetes-sigs/dra-example-driver) v0.5.0: role and admission policy
- [Container Device Interface](https://github.com/cncf-tags/container-device-interface): specification

## Self-check questions

1. A plugin calls `Register` and then starts its gRPC server. What happens, and why?
2. Why is `Allocate` the wrong place for wiping a card?
3. The kubelet restarts while a pod uses a DRA device. Which call does your driver get, and which steps must it not repeat?
4. A pool has two slices, one with generation 7 and one with generation 8, both with a count of 2. What does the scheduler do?
5. Why does the driver write its checkpoint before it changes the card, and again afterwards?
6. The driver's role allows `delete` on `resourceslices`. Why is this dangerous, and what limits it?
7. A user writes a wrong value into the opaque configuration of a claim. Who notices it, and in which state is the pod?
8. Why must a node be drained before you replace a device plugin with a DRA driver?

> [!success]- Answers
> 1. The kubelet calls the plugin back before it answers `Register`. Nobody listens, so the registration fails after a timeout.
> 2. It runs once, when the pod is admitted. When the container restarts, the kubelet uses the stored answer. `PreStartContainer` runs before every start.
> 3. `NodePrepareResources` again, because the kubelet keeps the list of prepared claims only in memory. It must not repeat anything that destroys data of the running pod. It should repeat what a reboot could have removed, such as the CDI file.
> 4. It looks only at generation 8 and finds one slice of two. The pool is incomplete, so it does not allocate from it until the second slice arrives.
> 5. The first write says "taken, work has begun", so that a crash cannot leave a changed card that nobody knows about. The second says "ready, a pod may be running", so that a repeated call does not wipe it.
> 6. RBAC cannot restrict it to one node. A stolen token of one node could remove the devices of all nodes. A ValidatingAdmissionPolicy compares the node in the token with the node in the slice.
> 7. Only the driver, in prepare, unless you add an admission policy or a webhook. The pod is bound to the node and `Pending`, and it keeps the device.
> 8. The driver has no record of the devices that the plugin gave away. It treats them as free, so a second pod can get a device that is in use.

**Next:** [[03 - Node and Runtime Hooks - NRI, OCI Hooks and Credential Providers]]
