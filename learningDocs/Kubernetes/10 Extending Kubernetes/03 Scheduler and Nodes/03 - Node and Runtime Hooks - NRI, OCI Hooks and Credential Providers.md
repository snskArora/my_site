#kubernetes #extending #internals

# Node and Runtime Hooks - NRI, OCI Hooks and Credential Providers

> [!abstract] What you will learn
> - Every place where you can change what a node does without forking the kubelet, who calls it, and what happens when it is slow, missing or wrong.
> - How the Node Resource Interface works: registration, events, adjustments, order, conflicts and timeouts, in containerd and in CRI-O.
> - How to write a complete NRI plugin in Go, and how to test it against the runtime side of the library without any runtime.
> - What the six OCI hooks are, in which namespace each one runs, and why a hook is the bluntest of all these tools.
> - What a Container Device Interface file does, and how to validate one with the released library.
> - How to write an image credential provider for the kubelet, with service account tokens, and how its cache can surprise you.
> - How to write an image verifier, a monitoring client for the pod resources API, and a check for node problem detector.
> - Which of these survive a node image upgrade on EKS, GKE, AKS and MicroK8s.

## Summary

Most extensions of Kubernetes live behind the API server. This chapter is about the others: code that runs **on the node**, between the kubelet's decision and the running process.

The reason these hooks exist is always the same. The kubelet knows pods, and the container runtime knows processes. Between them lie questions that neither can answer for everybody: which cores suit this workload, which password opens this registry, which library belongs to this device. Building each answer into the kubelet would mean a fork or a feature gate for every company. So the kubelet and the runtime offer narrow places where they call *you*.

Five rules hold for all of them:

1. **You are in the start path of pods.** A slow hook makes pods slow. A failing hook can stop every pod on the node, also the ones that would repair it.
2. **Each hook fails in its own direction.** Some fail *open* (the pod starts without your change), some fail *closed* (the pod does not start). Learn which before you rely on one for security.
3. **You run with the power of the node.** Whoever can place a file in these folders, or connect to these sockets, owns the node.
4. **The API server does not see your change.** The pod object says one thing, and the container has another. Leave a trace, or the next person will search for days.
5. **A node is replaced more often than you think.** What you copied onto its disk is gone after the next image upgrade, unless something puts it back.

Choose the highest tool that solves the problem. If an admission webhook can write the setting into the pod, do that ([[02 - Writing Admission Webhooks]]): everybody can see it. If the subject is hardware, write a device plugin or a DRA driver ([[02 - Writing Device Plugins and DRA Drivers]]). Go down to the node only for things that the pod object cannot express, or that must be decided when the container starts.

### What was run

Everything marked as Go, shell or JSON here comes from files that were compiled or executed. Output is real. Where it is shortened, the text says so.

| Part | Tested with | Result |
|---|---|---|
| NRI plugin `memhigh` | `github.com/containerd/nri` v0.12.5, the plugin side and the runtime side (`pkg/adaptation`) on a Unix socket in a temporary folder | 12 test functions pass, race detector on |
| OCI hook `hooklog` | The compiled binary, called with the state type of `opencontainers/runtime-spec` v1.3.0 | Pass |
| CDI file | `tags.cncf.io/container-device-interface` v1.1.2 | 3 test functions pass |
| Credential provider `regcred` | The compiled binary with `k8s.io/kubelet` v0.38.0 types, then the kubelet's own package from `k8s.io/kubernetes` v1.38.0 | 1 and 7 test functions pass. The one that takes 65 seconds ran without the race detector |
| Image verifier `registryonly` | The caller from `containerd` v2.4.4 (`pkg/imageverifier/bindir`) | Pass |
| Pod resources client | A fake server, then the kubelet's own server code from v1.38.0 with invented data | 2 test functions pass |
| Node problem detector check | `k8s.io/node-problem-detector` v1.37.0 | Pass |

The manifests were decoded with the published API types, with unknown fields forbidden. Go was 1.27.4 on Linux 6.12. **Not run:** containerd, CRI-O, runc, a kubelet or a cluster. No image was built. So nothing here proves that a kernel setting arrives in a cgroup file. The section on testing says what is left to check on a real node.

## The map

A **cgroup** is the kernel's group of processes with shared limits. The **CRI** (Container Runtime Interface) is the gRPC API between the kubelet and the runtime. [[04 - Container Runtimes - CRI, containerd and runc]] explains both sides. The table goes from the kubelet downwards.

| Hook | Who calls it, and when | Slow | Missing | Wrong answer or error |
|---|---|---|---|---|
| **Credential provider** | kubelet, before an image pull that matches | The pull waits, up to 1 minute per call | The kubelet does not start | Logged only. The pull goes on without these credentials |
| **Pod resources API, Pods API** | *You* call the kubelet | Your agent waits | Your agent has no data | No effect on pods |
| **Image verifier** | containerd, during a pull | The pull waits, 10 s per verifier, then fails | The pull is **allowed** | The pull is refused |
| **RuntimeClass handler, shim** | runtime, for each pod with that class | Pod start waits | The sandbox is not created | The sandbox is not created |
| **NRI plugin** | runtime, at each step of a pod's life | **Every** pod operation on the node waits, 2 s by default | Pods start without the change | The operation fails |
| **CDI file** | runtime, when a container asks for a device | Nothing to wait for | The container is not created | The container is not created |
| **OCI hook** | runc, inside the start of one container | That container waits, without a limit if you set none | The container is not created | The container is stopped |
| **Node problem detector plugin** | the detector, on a timer | Cut off after a timeout | No signal | A wrong condition on the node |

Three more hooks have chapters of their own: device plugins and DRA drivers, called by the kubelet ([[02 - Writing Device Plugins and DRA Drivers]]), CNI plugins, called by the runtime when a sandbox starts and stops ([[01 - Writing a CNI Plugin]]), and CSI drivers, called by the kubelet for volumes ([[02 - Writing a CSI Driver]]).

The word *missing* needs care. *Missing* for an NRI plugin means "not connected". *Missing* for a verifier means that the folder is empty or absent. *Missing* for a credential provider means that the configuration names a program that is not there.

```mermaid
flowchart TB
  K["kubelet"] -->|"exec, JSON on stdin"| CP["credential provider"]
  K -->|"gRPC"| DP["device plugin, DRA driver"]
  AG["monitoring agent"] -->|"gRPC, read only"| K
  K -->|"CRI"| R["containerd or CRI-O"]
  R -->|"exec"| V["image verifier"]
  R -->|"ttRPC, socket stays open"| N["NRI plugins"]
  R -->|"reads files"| C["CDI specs"]
  R -->|"starts"| S["shim, chosen by the handler"]
  S --> O["runc"]
  O -->|"exec, state on stdin"| H["OCI hooks"]
  O --> P["your process"]
```

Two older doors are not in the map, because you should not build on them. Lifecycle hooks in the pod (`postStart`, `preStop`) belong to the workload, not to the node ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]). And a wrapper script that replaces the `runc` binary works until the next package update.

### Which one for which wish

| You want to | Use |
|---|---|
| Set a cgroup value that the pod API does not have | NRI |
| Pin containers to cores by your own rule | NRI. First check the kubelet's managers ([[07 - Node Resource Managers - CPU, Memory and Topology]]) |
| Give a container a device with its libraries | A device plugin or DRA driver that writes CDI |
| Pull from a registry with short-lived passwords | A credential provider |
| Refuse images on the node itself | An image verifier, in addition to admission |
| Run some pods in another sandbox | A RuntimeClass handler |
| Know which pod holds which GPU | The pod resources API |
| Tell the cluster that a node is ill | Node problem detector |
| Run a program just before the container's process starts | First ask whether an init container does it. Then NRI. An OCI hook is last |

## NRI: the idea

NRI, the **Node Resource Interface**, is a protocol between a container runtime and plugins on the same node. The runtime tells the plugins what is about to happen to pods and containers. A plugin may answer with changes.

Why was it built? Before NRI, a vendor who wanted to place containers on certain cores had three choices: fork the kubelet, wrap runc, or stand between the kubelet and the runtime as a proxy for the CRI. All three break with every upgrade. NRI puts the hook in the runtime, where the final description of the container (the **OCI spec**, a JSON document called `config.json`) is made.

The first version (v0.1.0) started a program for each event, like CNI does. Since v0.2.0 a plugin is a daemon with an open connection. A plugin that decides about cores must know *all* containers, and a program that lives for 20 ms has no memory.

> [!warning] The API is still a draft
> The README at v0.12.5 says "This project is currently in DRAFT status". Compatibility is not promised before 1.0.0. Pin the library, and read the release notes of the runtime before each upgrade.

### Where it is available

| | containerd v2.4.4 | CRI-O v1.37.5 |
|---|---|---|
| NRI library inside | v0.12.5 | v0.12.2 |
| On by default | Yes, since containerd 2.0 | Yes, `enable_nri=true` |
| Socket | `/var/run/nri/nri.sock` | `/var/run/nri/nri.sock` |
| Folder of preinstalled plugins | `/opt/nri/plugins` | `/opt/nri/plugins` |
| Folder of plugin configuration | `/etc/nri/conf.d` | `/etc/nri/conf.d` |
| Time to register | 5 s | 5 s |
| Time per request | 2 s | 2 s |
| Failure policy of a plugin | Honoured | Ignored, the library is older |
| Default validator | Off | Off |

CRI-O 1.38 was not released when this was written, so the last released version is used. The README of NRI has a table for each field with the first version of the library, of containerd and of CRI-O. Look there before you use a field, because "in the protocol" and "implemented by your runtime" are two things.

### The life of a plugin

```mermaid
sequenceDiagram
  participant P as Plugin
  participant R as Runtime
  P->>R: RegisterPlugin(name, index)
  R->>P: Configure(configuration text)
  P-->>R: list of events, failure policy
  R->>P: Synchronize(all pods, all containers)
  P-->>R: updates for existing containers
  loop for each step of each pod
    R->>P: event
    P-->>R: adjustment, updates, or an error
  end
```

1. **Register.** The plugin gives a name and an **index** of two digits, `00` to `99`. The index decides the order.
2. **Configure.** The plugin receives its configuration, and answers with the events it wants. The Go library fills in the list from the methods that your type has.
3. **Synchronize.** The plugin receives all existing pods and containers. This is why a plugin can be restarted at any time. It is also the only moment at which it learns about containers that started before it.
4. **Events**, until the connection ends.

There are two ways to be started. A **preinstalled** plugin is a program in `/opt/nri/plugins` with a name such as `40-memhigh`. The runtime starts it, hands it an open socket, and gives it the text of `/etc/nri/conf.d/40-memhigh.conf`, or of `memhigh.conf`. An **external** plugin connects to the socket by itself, typically from a DaemonSet. It brings its own configuration.

| | Preinstalled | External |
|---|---|---|
| Is present before the first pod | Yes | No, the containers of the boot come first |
| Update | Replace the file, restart the runtime | Roll the DaemonSet |
| Restart after a crash | Only with the runtime | The kubelet restarts it |
| Survives a node image upgrade | Only if it is part of the image | Yes, the DaemonSet comes with the cluster |
| Danger | An executable file with an invalid name in the folder stops containerd itself at its next start (derived from `pkg/adaptation/adaptation.go` and containerd's `plugins/cri/cri.go`) | A connection can come from anybody who reaches the socket |

`disable_connections = true` closes the second way.

### Events

| Event | When, in containerd | What you may answer |
|---|---|---|
| `RunPodSandbox` | The sandbox runs and has its network | Only an error. The sandbox then fails |
| `CreateContainer` | The OCI spec is being made | An **adjustment** of this container, **updates** of others |
| `PostCreateContainer` | The container is created | Nothing |
| `StartContainer`, `PostStartContainer` | Around the start of the process | Nothing. An error in the first one fails the start, an error in the second one is only logged |
| `UpdateContainer`, `PostUpdateContainer` | The kubelet changes resources | Updates of this and of other containers |
| `UpdatePodSandbox`, `PostUpdatePodSandbox` | The kubelet changes the pod's resources | Nothing. An error in the first one fails the change, an error in the second one is only logged |
| `StopContainer` | The container was stopped or has exited | Updates of others, for example to hand out its cores |
| `RemoveContainer`, `StopPodSandbox`, `RemovePodSandbox` | Cleaning up | Nothing |
| `ValidateContainerAdjustment` | After all plugins answered to `CreateContainer` | An error refuses the result |

The two kinds of change have very different limits:

- An **adjustment** exists only while the container is created. It can touch almost everything: environment, mounts, devices, hooks, CDI devices, command arguments, namespaces, seccomp, limits.
- An **update** changes a container that exists. It can touch only resources: memory, CPU, cores, huge pages, block I/O class, RDT class (a CPU feature that divides the cache) and raw cgroup v2 values.

So a plugin that connects late can correct limits, but it can never add a mount or a variable to a running container.

### Order and conflicts

Plugins are called one after the other, from the lowest index to the highest. Each one sees the container *with* the changes of those before it. If two plugins set the same field, the runtime does not choose. It fails the creation. The test below produced this error:

```text
plugins "50-other" and "10-early" both tried to set Env LEVEL
```

- Ownership counts only *between plugins*. Overwriting a value that came from the pod is not a conflict, and nobody is told.
- Lists such as hooks grow without a conflict.
- For variables, mounts, devices and annotations, a plugin may mark the old entry for removal and then set its own. This is the way to overrule another plugin on purpose.

The strictness is wise. Two plugins that both choose the cores of a container cannot both be right, and a silent winner would depend on two digits in a file name.

### Failure, in all its forms

| What happens | Effect on the request | Effect on the plugin |
|---|---|---|
| The plugin answers with an error | Fails. Later plugins are not asked | Stays |
| Too slow, default | Goes on without it | **Thrown out** |
| Too slow, `KeepConnected` | Goes on without it | Stays |
| Too slow, `FailRequest` | Fails | Thrown out |
| Too slow, both | Fails | Stays |
| The connection breaks | As for "too slow", but `KeepConnected` does not help | Gone |
| It is not there | Goes on, nobody notices | None to speak of |

The rows about slow plugins were tested one by one with a time limit of 200 ms. The **failure policy** in the last rows is a wish that the plugin sends when it is configured. The policy does not cover `Synchronize`: a plugin that is too slow there is always disconnected. The policy needs a runtime with NRI v0.12.4 or later (the field first appears in the `api.proto` of that tag), so containerd v2.4.4 honours it, and CRI-O v1.37.5 behaves as in the default row.

The default is the surprise: **one slow answer, and the plugin is out for good**, while pods keep starting without it. The library's `Run` then returns. If your program does not connect again, the node stays without the plugin until somebody looks.

> [!danger] A FailRequest plugin can lock a node
> `FailRequest` applies to all events that the plugin asked for. Alone, it fails one request, and then the plugin is out until it connects again. Together with `KeepConnected`, a plugin that hangs fails every request. No container on the node can start, and that includes the CNI agent and the plugin's own replacement. The policy also covers only connected plugins. A plugin that is gone cannot fail anything. To demand presence, use the validator below.

### One lock for the node

containerd holds one lock while it asks its plugins about an event (`internal/nri/nri.go`), and the library has a second one. All NRI events of the node pass in single file. I started four pods at once with a plugin that needs 150 ms per container:

```text
4 pods at once, 150 ms each: 610ms
```

With the full 2 seconds and `KeepConnected`, a node that must start 50 containers after a reboot loses 100 seconds (derived). So a handler must answer from memory. No call to the API server, no DNS, no disk. Collect what you need in the background, before the question comes.

The same lock sets a trap. A plugin can send changes at any time with `UpdateContainers`. In containerd this call needs the same lock. If you call it **inside a handler**, the handler waits for a lock that is held until the handler returns. In a test with a fake runtime that copies this lock:

```text
create took 200ms, UpdateContainers said: ttrpc: closed
```

The request ran into its time limit, and the plugin was thrown out. Return the updates from the handler instead. That is what the second return value is for.

## A complete NRI plugin

### The requirement

A report job reads large files. It has a memory limit of 1 GiB. When it grows too fast, the kernel kills it, although most of its memory is file cache and caches of its own that it could give back.

cgroup v2 has a second threshold, `memory.high`. Above it the kernel does not kill. It slows the processes down and takes memory back. The kubelet can set it with the `MemoryQoS` feature (beta, on by default since v1.37), but only if you give `memoryThrottlingFactor`, which has no default and counts for the *whole node*. A single pod cannot choose. I want an annotation:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: report
  namespace: shop
  annotations:
    memhigh.example.com/percent: "80"
    required-plugins.noderesource.dev: '["memhigh"]'
spec:
  containers:
    - name: report
      image: registry.example.com/shop/report:2.1.0
      resources:
        requests:
          memory: 512Mi
        limits:
          memory: 1Gi
```

The plugin writes `memory.high` = 80% of the memory limit. The second annotation is explained in the section about validators.

This task suits NRI well, for three reasons. The pod API has no field for it. The value depends on the final limit. And it can change later, when somebody resizes the pod in place.

### The module

```mod
module example.com/memhigh

go 1.27.0

require (
	github.com/containerd/nri v0.12.5
	github.com/opencontainers/runtime-spec v1.3.0
)
```

### Reading a wish safely

```go
const (
	percentKey = "memhigh.example.com/percent"
	memoryHigh = "memory.high"
)

type plugin struct {
	minPercent int64
	heartbeat  string
	every      time.Duration // between two heartbeats
	log        *slog.Logger
}

var (
	_ stub.ConfigureInterface       = &plugin{}
	_ stub.SynchronizeInterface     = &plugin{}
	_ stub.CreateContainerInterface = &plugin{}
	_ stub.UpdateContainerInterface = &plugin{}
)

func (p *plugin) percent(pod *api.PodSandbox) (int64, error) {
	raw, ok := pod.GetAnnotations()[percentKey]
	if !ok {
		return 0, nil
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < p.minPercent || n > 99 {
		return 0, fmt.Errorf("annotation %s: %q is not a number from %d to 99", percentKey, raw, p.minPercent)
	}
	return n, nil
}

func threshold(limit, percent int64) string {
	page := int64(os.Getpagesize())
	return strconv.FormatInt(limit*percent/100/page*page, 10)
}
```

- The four lines with `_ stub.…Interface` make the compiler check the method signatures. The library finds your handlers by type. A method with a small mistake in its signature is not an error for Go. It would just never be called.
- **An annotation is input from a stranger.** Anybody who may create pods writes it. So it has a type, a lower bound and an upper bound. Without the lower bound a user could throttle the pod to a standstill and then open a ticket about a slow node.
- The kernel counts in pages, so the value is rounded down to one. This matters for the comparison in `Synchronize`.

### Creation

```go
func (p *plugin) CreateContainer(_ context.Context, pod *api.PodSandbox, c *api.Container) (*api.ContainerAdjustment, []*api.ContainerUpdate, error) {
	percent, err := p.percent(pod)
	if err != nil {
		return nil, nil, err
	}
	limit := c.GetLinux().GetResources().GetMemory().GetLimit().GetValue()
	if percent == 0 || limit <= 0 {
		return nil, nil, nil
	}
	adjust := &api.ContainerAdjustment{}
	adjust.AddLinuxUnified(memoryHigh, threshold(limit, percent))
	p.log.Info("adjusted", "pod", pod.GetName(), "container", c.GetName(), memoryHigh, threshold(limit, percent))
	return adjust, nil, nil
}
```

Three outcomes: an error, nothing, or an adjustment. A wrong annotation gives an **error**, which stops the container. That is a decision. The user sees the text in the events of the pod within seconds. If the plugin ignored the mistake, nobody would know that the protection is missing.

`GetLinux().GetResources().GetMemory()` looks unsafe, but these generated getters accept `nil`. A container without a memory limit gives 0.

### Resizing

```go
func (p *plugin) UpdateContainer(_ context.Context, pod *api.PodSandbox, c *api.Container, r *api.LinuxResources) ([]*api.ContainerUpdate, error) {
	limit := r.GetMemory().GetLimit().GetValue()
	if limit <= 0 {
		return nil, nil
	}
	percent, err := p.percent(pod)
	if err != nil || percent == 0 {
		return nil, err
	}
	return []*api.ContainerUpdate{update(c, threshold(limit, percent))}, nil
}
```

I needed two readings of the source to get this right.

- **Not every update is about memory.** The CPU manager also updates containers, with nothing but a list of cores. The memory limit is then 0, which means "unchanged". Without the test for `limit <= 0` the plugin would write a threshold of 0. The test comes before the annotation is read. Otherwise a wrong annotation on a container that is older than the plugin would block the CPU manager.
- **The kubelet may write the same key.** With `MemoryQoS` off, the kubelet sends `memory.high: "max"` with each update, to clean up old values (`pkg/kubelet/kuberuntime/kuberuntime_container_linux.go`, about line 272). A plugin that handles only `CreateContainer` loses its setting at the first resize. NRI calls the plugin after the kubelet has decided, so the plugin's value wins.

### Catching up

```go
func (p *plugin) Synchronize(_ context.Context, pods []*api.PodSandbox, containers []*api.Container) ([]*api.ContainerUpdate, error) {
	byID := map[string]*api.PodSandbox{}
	for _, pod := range pods {
		byID[pod.GetId()] = pod
	}
	var updates []*api.ContainerUpdate
	for _, c := range containers {
		pod := byID[c.GetPodSandboxId()]
		percent, err := p.percent(pod)
		if err != nil {
			p.log.Warn("skipped", "pod", pod.GetName(), "error", err)
			continue
		}
		res := c.GetLinux().GetResources()
		limit := res.GetMemory().GetLimit().GetValue()
		if percent == 0 || limit <= 0 || res.GetUnified()[memoryHigh] == threshold(limit, percent) {
			continue
		}
		u := update(c, threshold(limit, percent))
		u.SetIgnoreFailure()
		updates = append(updates, u)
	}
	p.log.Info("synchronized", "pods", len(pods), "containers", len(containers), "updates", len(updates))
	return updates, nil
}
```

Here a wrong annotation is only logged. The container runs already, and an error would only disconnect the plugin from everybody else. For the same reason each update carries `SetIgnoreFailure`: a container may end between the list and the update.

The remaining parts are the small helper and the configuration for the preinstalled case:

```go
func update(c *api.Container, value string) *api.ContainerUpdate {
	u := &api.ContainerUpdate{}
	u.SetContainerId(c.GetId())
	u.AddLinuxUnified(memoryHigh, value)
	return u
}

func (p *plugin) Configure(_ context.Context, config, runtime, version string) (api.EventMask, error) {
	if config != "" {
		var c struct{ MinPercent int64 }
		if err := json.Unmarshal([]byte(config), &c); err != nil {
			return 0, fmt.Errorf("configuration: %w", err)
		}
		if c.MinPercent > 0 {
			p.minPercent = c.MinPercent
		}
	}
	p.log.Info("configured", "runtime", runtime, "version", version, "minPercent", p.minPercent)
	return 0, nil
}
```

`return 0, nil` means "subscribe to all events for which I have a method".

### Staying connected

```go
func runOnce(ctx context.Context, p *plugin, opts ...stub.Option) error {
	opts = append(opts, stub.WithFailurePolicy(&api.FailurePolicy{KeepConnected: true}))
	s, err := stub.New(p, opts...)
	if err != nil {
		return err
	}
	if p.heartbeat != "" {
		ctx, stop := context.WithCancel(ctx)
		defer stop()
		go p.beat(ctx)
	}
	return s.Run(ctx)
}

func runForever(ctx context.Context, p *plugin, socket, index string, wait time.Duration) {
	for {
		err := runOnce(ctx, p, stub.WithSocketPath(socket), stub.WithPluginName("memhigh"), stub.WithPluginIdx(index))
		if ctx.Err() != nil {
			return
		}
		p.log.Warn("no connection to the runtime, trying again", "error", err, "in", wait)
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (p *plugin) beat(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(p.every):
		}
		if err := os.WriteFile(p.heartbeat, nil, 0o644); err != nil {
			p.log.Warn("heartbeat", "error", err)
		}
	}
}
```

`runForever` is as important as the handlers. The connection ends when the runtime restarts, and when the plugin was too slow once. After each new connection the runtime calls `Synchronize`, so the plugin repairs what it missed. The heartbeat file is for the check with node problem detector near the end of this chapter. `beat` waits before it writes, 10 seconds in the real program. A connection that fails at once therefore leaves no heartbeat. My first version wrote first, and the file stayed fresh although no runtime was there.

I chose `KeepConnected` without `FailRequest`. If the plugin is late, the pod starts without the soft limit, as it did before the plugin existed. For a comfort feature that is right. For a security rule it would be wrong.

> [!danger] Set the socket path yourself in every test
> `stub.New` connects to `/var/run/nri/nri.sock` if you give no path. A test on a machine with a container runtime would then talk to the *real* one and change real containers. The plugin therefore refuses to start without `-socket`, unless the runtime itself has started it.

## Testing NRI plugins without a runtime

### Level 1: call the methods

The handlers are plain methods with plain structs, so a table test is enough for the logic:

```go
func TestCreateContainer(t *testing.T) {
	for name, tc := range map[string]struct {
		percent string
		limit   int64
		want    string
		wantErr bool
	}{
		"no annotation": {"", gib, "", false},
		"80 percent":    {"80", gib, "858992640", false},
		"no limit":      {"80", 0, "", false},
		"below minimum": {"10", gib, "", true},
		"not a number":  {"80%", gib, "", true},
		"above the end": {"100", gib, "", true},
	} {
		t.Run(name, func(t *testing.T) {
			adjust, updates, err := testPlugin().CreateContainer(context.Background(), pod("p", tc.percent), container("c", "p", tc.limit))
			if (err != nil) != tc.wantErr || len(updates) != 0 {
				t.Fatalf("err %v, updates %v", err, updates)
			}
			if got := adjust.GetLinux().GetResources().GetUnified()[memoryHigh]; got != tc.want {
				t.Fatalf("memory.high = %q, want %q", got, tc.want)
			}
		})
	}
}
```

### Level 2: the real protocol

The library contains both sides. containerd and CRI-O embed the package `pkg/adaptation`. You can embed it in a test too, and you get the real registration, order, conflicts and timeouts:

```go
func startRuntime(t *testing.T, dir string, f *fakeRuntime, extra ...adaptation.Option) *fakeRuntime {
	t.Helper()
	f.dir = dir
	sync := func(ctx context.Context, deliver adaptation.SyncCB) error {
		updates, err := deliver(ctx, f.pods, f.containers)
		f.mu.Lock()
		defer f.mu.Unlock()
		f.synced, f.syncs = append(f.synced, updates...), f.syncs+1
		return err
	}
	unsolicited := func(context.Context, []*api.ContainerUpdate) ([]*api.ContainerUpdate, error) {
		f.runtime.Lock()
		defer f.runtime.Unlock()
		return nil, nil
	}
	opts := append([]adaptation.Option{
		adaptation.WithSocketPath(f.socket()),
		adaptation.WithPluginPath(filepath.Join(dir, "plugins")),
		adaptation.WithPluginConfigPath(filepath.Join(dir, "conf.d")),
	}, extra...)
	var err error
	if f.Adaptation, err = adaptation.New("fake-runtime", "1.0", sync, unsolicited, opts...); err != nil {
		t.Fatal(err)
	}
	if err := f.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.Stop)
	return f
}
```

`WithSocketPath`, `WithPluginPath` and `WithPluginConfigPath` keep the test away from the folders of a real runtime. A Unix socket path has a limit of about 108 characters, so I use a short temporary folder and not `t.TempDir()`, which contains the name of the test.

`Synchronize`, creation and resize then run in one test. The interesting part is the answer to a resize to 2 GiB, in which the kubelet also asks for `max`:

```go
	r, err := f.UpdateContainer(context.Background(), &adaptation.UpdateContainerRequest{
		Pod: pod("p", "80"), Container: container("c", "p", gib),
		LinuxResources: &api.LinuxResources{
			Memory:  &api.LinuxMemory{Limit: api.Int64(2 * gib)},
			Unified: map[string]string{memoryHigh: "max"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	own := r.Update[len(r.Update)-1].Linux.Resources
	if own.Unified[memoryHigh] != "1717985280" || own.Memory.Limit.GetValue() != 2*gib {
```

The other tests check order and conflict, the four failure policies, the lock, the validator, the start by the runtime from a plugin folder, the heartbeat, and a restart. For the last one the test binary starts *itself* as a second process with the runtime side in it, and kills it. That was necessary. `Stop` of the adaptation closes the socket for new plugins but leaves the connected ones alone, so a restart inside one process proves nothing.

One more test applies the adjustment to an OCI spec with the library's `pkg/runtime-tools/generate`, which both runtimes use for the same step. The result:

```text
{"memory":{"limit":1073741824},"unified":{"memory.high":"858992640"}}
```

### What these tests do not prove

- That your runtime calls NRI at this moment, and with these fields. A field can be missing in an older runtime.
- That runc writes the value, and that the kernel accepts it.
- That the setting helps. Throttling can be worse than a restart.
- Anything about speed on a full node.

For these you need a throwaway node: create the pod, read `memory.high` in the container's cgroup, resize the pod, read it again, restart the runtime, read it again.

## Deploying an NRI plugin

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: memhigh
  namespace: node-plugins
spec:
  selector:
    matchLabels:
      app: memhigh
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 1
  template:
    metadata:
      labels:
        app: memhigh
    spec:
      priorityClassName: system-node-critical
      automountServiceAccountToken: false
      tolerations:
        - operator: Exists
      containers:
        - name: memhigh
          image: registry.example.com/node/memhigh:1.0.0
          args:
            - -socket=/var/run/nri/nri.sock
            - -index=40
            - -heartbeat=/run/memhigh/heartbeat
          resources:
            requests:
              cpu: 10m
              memory: 32Mi
            limits:
              memory: 64Mi
          securityContext:
            runAsUser: 0
            readOnlyRootFilesystem: true
            allowPrivilegeEscalation: false
            capabilities:
              drop: [ALL]
            seccompProfile:
              type: RuntimeDefault
          volumeMounts:
            - name: nri
              mountPath: /var/run/nri
            - name: heartbeat
              mountPath: /run/memhigh
      volumes:
        - name: nri
          hostPath:
            path: /var/run/nri
            type: Directory
        - name: heartbeat
          hostPath:
            path: /run/memhigh
            type: DirectoryOrCreate
```

- **The folder is mounted, not the socket.** The runtime makes a new socket when it restarts. A mounted socket file would stay the old, dead one.
- **It runs as root (`runAsUser: 0`), but not privileged.** The runtime creates the folder with access only for its own user. The container needs user ID 0 to pass, and no capability (derived from the file permissions, not tested on a node). On nodes with SELinux the policy may refuse the connection, and you need a type that allows it. The NRI README speaks of a privileged container. Try without first.
- **The namespace needs the `privileged` Pod Security level**, because of `hostPath`. Give this namespace to nobody else.
- **`type: Directory`** makes the pod wait if the folder is absent, for example because NRI is off. `DirectoryOrCreate` would hide that.
- **No API token**, because the plugin does not need one.
- `system-node-critical` and the toleration bring it to each node early. It is still not first: static pods and other DaemonSets may start before it.

During a rolling update the node is without the plugin for some seconds. Containers that are created then miss the adjustment, and `Synchronize` repairs only resources. If your plugin injects a mount or a device, plan for that. Make the plugin preinstalled, or demand it.

### Demanding a plugin, and limiting the others

After all plugins have answered, **validators** see the result and who changed what. They can only refuse. The runtime contains one, which is off by default. Validators need NRI v0.10.0, containerd 2.2 or CRI-O 1.34.

```toml
version = 3

[plugins.'io.containerd.nri.v1.nri']
  disable_connections = false
  plugin_request_timeout = '1s'

  [plugins.'io.containerd.nri.v1.nri'.default_validator]
    enable = true
    reject_oci_hook_adjustment = true
    reject_unconfined_seccomp_adjustment = true
    reject_namespace_adjustment = true
    reject_sysctl_adjustment = true
```

With the validator on, the annotation `required-plugins.noderesource.dev` on a pod names the plugins without which its containers must not start. In the test:

```text
validator "00-default-validator" rejected container adjustment, reason: validation error: required plugin "memhigh" not present
validator "00-default-validator" rejected container adjustment, reason: validation error: plugin "60-hooks" attempted restricted OCI hook injection
```

There is also a node-wide list, `required_plugins`. Be careful with it. It applies to **every** container, also to the DaemonSet pod that brings the plugin. A new node then waits for a plugin that is not allowed to start. The option `tolerate_missing_plugins_annotation` names an annotation that frees a pod from the rule, and you must set it on that DaemonSet, on the CNI agent and on the static pods. But then any author of a pod can set it too, unless admission forbids it. The annotation per pod has no such problem. Let an admission policy add it to the namespaces that need it ([[02 - Writing Admission Webhooks]]).

> [!warning] A validator is a plugin too
> The built-in one runs inside the runtime. If you write your own as an external plugin and it times out, that request fails, and the validator is dropped. Later requests are **not validated**, unless the plugin is also required. The NRI documentation describes this.

## OCI hooks

An **OCI hook** is a program that the low-level runtime (runc) starts at a fixed moment in the life of one container. The hooks are listed in the container's `config.json`. The OCI runtime specification defines them. This section quotes v1.3.0.

### The six hooks in order

| Hook | Runs during | Program is looked up in | Runs in | State of the container |
|---|---|---|---|---|
| `prestart` (**deprecated**) | `create` | runtime namespace | runtime namespace | Namespaces exist, root file system not switched yet |
| `createRuntime` | `create`, after `prestart` | runtime namespace | runtime namespace | The same |
| `createContainer` | `create`, after `createRuntime` | runtime namespace | **container** namespace | Mounts made, root file system not switched yet |
| `startContainer` | `start` | **container** namespace | **container** namespace | Just before your process |
| `poststart` | `start`, before it returns | runtime namespace | runtime namespace | Your process was started |
| `poststop` | `delete`, before it returns | runtime namespace | runtime namespace | The container is gone |

"Runtime namespace" means the Linux namespaces of the runtime, so in practice the node. "Container namespace" means the namespaces of the new container.

The two columns about namespaces explain most mistakes:

- `createContainer` is a program **from the node** that runs **in the container's namespaces**. It sees the container's mounts, and it still finds itself on the node's disk, because the switch of the root (`pivot_root`) comes later.
- `startContainer` is a program **from the image**. If the image does not contain it, the container does not start. And whoever controls the image controls what runs there.

The specification is careful about what is ready. For `createRuntime` it says: "The definition of `createRuntime` hooks is currently underspecified and hooks authors, should only expect from the runtime that the mount namespace have been created and the mount operations performed." So a hook that relies on the cgroup being complete works with one runtime and may fail with another.

`prestart` was deprecated because its name promised a moment that did not exist: it ran during `create`. The specification gives `createRuntime`, `createContainer` and `startContainer` as its replacement.

### What a hook receives, and what its failure does

- The state of the container arrives on standard input as JSON: ID, status, process ID, folder of the bundle, annotations.
- `path` must be absolute. `args` works as in the C function `execv`, so the *first* element is the name of the program, not the first argument. This is the classic mistake.
- `env` is the environment of the hook. If you set it, nothing else is added, so there is no `PATH` unless you give one. If you leave it out, do not rely on what you get. The specification does not say, and in runc v1.6.1 a `startContainer` hook without `env` gets the container's own variables, which the author of the pod controls (`libcontainer/standard_init_linux.go`, about line 219). Set `env` in each hook that depends on a variable.
- `timeout` is in seconds and optional.
- "Hooks MUST be called in the listed order."
- If a hook up to and including `poststart` fails, the runtime reports an error and stops the container. For `poststop` the specification only wants a warning.

### A hook program

It writes one line about each container into a log on the node:

```go
func run(stdin io.Reader, args []string) error {
	path := os.Getenv("HOOKLOG_FILE")
	if path == "" {
		path = "/var/log/hooklog.jsonl"
	}
	if len(args) != 2 {
		return fmt.Errorf("want one argument, a label; got %d", len(args)-1)
	}
	var state oci.State
	if err := json.NewDecoder(stdin).Decode(&state); err != nil {
		return fmt.Errorf("container state: %w", err)
	}
	line, err := json.Marshal(map[string]any{
		"time": time.Now().UTC().Format(time.RFC3339), "label": args[1],
		"id": state.ID, "status": state.Status, "pid": state.Pid, "bundle": state.Bundle,
	})
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		return err
	}
	return f.Close()
}
```

The test starts the compiled program as the runtime would: with a state on standard input, with the program's name as first argument, and with exactly the environment of the entry.

### Why a hook is the bluntest tool

1. **No limit by default.** If you set no `timeout`, runc v1.6.1 waits for ever. The kubelet's own deadline of 2 minutes for a container start then ends the call, and it tries again.
2. **A limit is not quite a limit.** On timeout runc kills the hook's process, and then waits until its output is closed. A child that the hook left in the background can hold it open (derived from `libcontainer/configs/config.go`).
3. **It has the power of the runtime.** The NRI README describes hook injection as "arbitrary execution of processes with the same privilege level as the container runtime".
4. **It has no memory.** Each call starts a new process that knows one container.
5. **Nobody sees it.** The hook is not in the pod, not in the events, and it often leaves no log.

### How a hook gets into a container

Kubernetes has no field for hooks. These are the ways:

| Way | Applies to |
|---|---|
| An NRI plugin that calls `AddHooks` | Containers that the plugin chooses |
| A CDI file with `hooks` | Containers that ask for the device |
| CRI-O's `hooks_dir`: JSON files that match annotations, commands or mounts | Containers that match |
| containerd's `base_runtime_spec` for one handler | All containers of that handler |

If you need a hook, prefer the first two. They tie it to a reason. Set a `timeout` of a few seconds, and make the program a static binary without children.

## The Container Device Interface

A device is rarely one file. A GPU needs several device nodes, some libraries that must match the driver on the node, and perhaps an environment variable. Before CDI, each vendor solved this with its own wrapper around runc.

The **Container Device Interface** (CDI) turns the answer into a file. A vendor describes "what must be changed in a container so that device X works". Everybody else needs only the name:

```yaml
cdiVersion: "1.1.0"
kind: example.com/sensor
containerEdits:
  mounts:
    - hostPath: /opt/sensor/lib
      containerPath: /opt/sensor/lib
      options: [ro, nosuid, nodev, bind]
devices:
  - name: s0
    containerEdits:
      env:
        - SENSOR_DEVICE=/dev/sensor
      deviceNodes:
        - path: /dev/sensor
          hostPath: /dev/sensor0
          type: c
          major: 240
          minor: 0
          permissions: rw
      hooks:
        - hookName: createRuntime
          path: /usr/local/bin/hooklog
          args: [hooklog, sensor-s0]
          timeout: 5
```

- `kind` is `vendor/class`. The full name of the device is `example.com/sensor=s0`.
- `containerEdits` at the top counts for each device in the file. The one under a device counts for that device.
- The edits can be `env`, `deviceNodes`, `mounts`, `hooks`, `additionalGids`, `intelRdt`, and since version 1.1.0 `netDevices`.
- Files lie in `/etc/cdi` (written once) and `/var/run/cdi` (written at run time, gone after a reboot). If both name the same device, the second folder wins.

containerd and CRI-O read these folders. The names come from the kubelet, in the CRI field `CDI_devices`. The kubelet got them from a device plugin or a DRA driver. What those write into the files is the subject of [[02 - Writing Device Plugins and DRA Drivers]]. The user's view is in [[08 - Devices, GPUs and Dynamic Resource Allocation]]. An NRI plugin can add CDI devices as well.

### Check the file in a test

The library that the runtimes use can check your file without a runtime:

```go
func TestInject(t *testing.T) {
	cache, static, _ := newCache(t)
	path := write(t, static, specFile, published(t))
	if err := cache.Refresh(); err != nil {
		t.Fatal(err)
	}
	if errs := cache.GetErrors()[path]; len(errs) != 0 {
		t.Fatal(errs)
	}
	spec := &oci.Spec{}
	if _, err := cache.InjectDevices(spec, "example.com/sensor=s0"); err != nil {
		t.Fatal(err)
	}
	if len(spec.Mounts) != 1 || len(spec.Linux.Devices) != 1 || len(spec.Linux.Resources.Devices) != 1 || len(spec.Hooks.CreateRuntime) != 1 {
		t.Fatal("an edit is missing")
	}
	out, _ := json.MarshalIndent(spec, "", "  ")
	t.Logf("%s", out)

	missing, err := cache.InjectDevices(&oci.Spec{}, "example.com/sensor=s9")
	if err == nil {
		t.Fatal("unknown device accepted")
	}
	t.Log(missing, err)
}
```

`newCache` sets the folders explicitly, because the default would be those of the machine. This is what the edit made of an empty OCI spec, shortened to the hook and the device rule:

```json
"hooks": {
  "createRuntime": [
    {
      "path": "/usr/local/bin/hooklog",
      "args": [
        "hooklog",
        "sensor-s0"
      ],
      "timeout": 5
    }
  ]
},
"linux": {
  "resources": {
    "devices": [
      {
        "allow": true,
        "type": "c",
        "major": 240,
        "minor": 0,
        "access": "rw"
      }
    ]
  }
}
```

The library also adds the cgroup rule that allows the device. An edit that only mounts the device node would not be enough. In the test the device numbers come from the file. If you leave them out, the library reads them from the device on the node.

Five broken files and the messages of the library:

| Mistake | Message |
|---|---|
| A field that does not exist (`envs`) | `line 6: field envs not found in type specs.ContainerEdits` |
| A device without edits | `invalid device, empty device edits` |
| `additionalGids` in a file with `cdiVersion: "0.6.0"` | `the spec version must be at least v0.7.0` |
| `hookName: preStart` | `invalid hook name "preStart"` |
| `kind: sensor` | `invalid vendor. empty name` |

A broken file does not stop the runtime. Its devices are simply unknown, and the container that asks for one fails with `unresolvable CDI devices`. The same happens if two files *in the same folder* define the same device: the library reports a conflict and offers neither.

> [!tip] Write CDI files in one step
> The runtime can read the folder at any moment. Write to a temporary name in the same folder, one that does not end in `.json` or `.yaml`, and rename it. Declare the *lowest* `cdiVersion` that has your fields, so that older runtimes accept the file.

## RuntimeClass handlers and shims, in outline

A **RuntimeClass** is a name in the cluster that points to a **handler**, a name in the runtime's configuration on the node. [[07 - Sandboxing and Runtime Security]] covers the object, the overhead and the scheduling. This is the node's side in containerd v2:

```toml
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runc-audited]
  runtime_type = 'io.containerd.runc.v2'
  base_runtime_spec = '/etc/containerd/audited-base.json'

  [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runc-audited.options]
    BinaryName = '/usr/local/sbin/runc-audited'
    SystemdCgroup = true
```

*(Illustrative, parsed as TOML but not loaded by containerd.)* A new handler needs a restart of containerd. Running containers continue, because each pod has its own shim. In CRI-O the same table is called `crio.runtime.runtimes.<name>`, with `runtime_path`.

Three depths of change, from cheap to expensive:

1. **Another OCI runtime with the same command line as runc.** Keep the shim `io.containerd.runc.v2` and set `BinaryName`. This is enough for crun or a patched runc.
2. **Another base spec** for one handler, with `base_runtime_spec`.
3. **Another shim.** Needed only if a "container" is no longer a process of this kernel, for example a virtual machine or a WebAssembly module.

### What a shim has to do

The **shim** is the process between containerd and the container. It exists so that containerd can restart while containers run. containerd finds it by name: `io.containerd.example.v1` becomes the program `containerd-shim-example-v1` in the `PATH`.

| Duty | Detail |
|---|---|
| `start` | containerd runs the program with `start`. It reads a `BootstrapParams` message from standard input and answers with a `BootstrapResult`, which holds the address of its socket. The shim keeps running. This form came with containerd 2.3. The older one with flags and variables is deprecated |
| The task API | Answer create, start, kill, exec, state, delete and others over ttRPC, a small form of gRPC, on that socket |
| Events | Publish create, start, exit and delete in the right order. The kubelet learns of an exit this way |
| The root file system | Mount it on create, unmount it on delete |
| `delete` | containerd runs the program with `delete` if the shim has died. It must clean up everything, without help from the dead process |

The Go package `pkg/shim` of containerd takes over the start, the socket and the signals. Your part is the interface `shim.Shim` (`Name`, `Start`, `Stop`, `Info`) and the task service. Plan for the bad cases first: a dead shim, a containerd that restarts in the middle of a call, a process that ignores signals. A shim that loses the exit event leaves a pod that hangs in `Terminating`.

I did not build one for this chapter. Start with containerd's own `cmd/containerd-shim-runc-v2`, and ask twice whether step 1 or 2 is enough.

## Image credential providers

### Why the kubelet calls a program

The big clouds give out registry passwords that live for some hours. A pull Secret would need something that renews it in every namespace. In the past the kubelet contained code for three clouds. The **credential provider** replaced it (stable since v1.26, KEP-2133): the kubelet starts a program, gives it the image name, and gets a user name and a password.

[[09 - Image and Supply Chain Security]] shows how pull credentials are chosen and how the kubelet remembers them. [[04 - Service Accounts and Workload Identity]] shows the token side with the needed RBAC. This section is about writing the program.

### The contract

```mermaid
sequenceDiagram
  participant K as Kubelet
  participant P as Provider program
  participant B as Token broker
  K->>K: does matchImages fit?
  K->>K: token for the ServiceAccount
  K->>K: answer in the cache?
  K->>P: start, request on stdin
  P->>B: token, registry
  B-->>P: user, password, lifetime
  P-->>K: response on stdout, exit 0
  K->>K: cache, then pull
```

| Rule | Detail |
|---|---|
| Input | One `CredentialProviderRequest` as JSON on standard input: the image *without tag and digest*, and with token mode the token and the chosen annotations |
| Output | One `CredentialProviderResponse` on standard output, and **nothing else**. The version must be the configured one. Unknown fields are refused |
| Error | An exit code other than 0. Standard error goes into the kubelet's log |
| Time | 1 minute |
| Environment | That of the kubelet, plus `env` from the configuration |

### The program

`regcred` serves a company with its own registry. It hands the pod's ServiceAccount token to a **token broker**, a small HTTPS service that checks the token and gives out a password for one hour. No secret lies on the node.

```go
func run(ctx context.Context, in io.Reader, out io.Writer, broker, caFile string) error {
	var req v1.CredentialProviderRequest
	if err := json.NewDecoder(in).Decode(&req); err != nil {
		return errors.New("standard input is not a CredentialProviderRequest")
	}
	if req.APIVersion != v1.SchemeGroupVersion.String() || req.Kind != "CredentialProviderRequest" {
		return fmt.Errorf("unsupported request %s %s", req.APIVersion, req.Kind)
	}
	if req.ServiceAccountToken == "" {
		return errors.New("the request has no service account token, check tokenAttributes")
	}
	registry, _, _ := strings.Cut(req.Image, "/")

	client, err := httpsClient(caFile)
	if err != nil {
		return err
	}
	cred, err := exchange(ctx, client, broker, registry, req.ServiceAccountToken)
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(v1.CredentialProviderResponse{
		TypeMeta:      metav1.TypeMeta{APIVersion: req.APIVersion, Kind: "CredentialProviderResponse"},
		CacheKeyType:  v1.RegistryPluginCacheKeyType,
		CacheDuration: &metav1.Duration{Duration: cacheFor(time.Duration(cred.ExpiresIn) * time.Second)},
		Auth:          map[string]v1.AuthConfig{registry: {Username: cred.Username, Password: cred.Password}},
	})
}
```

The parts that matter:

- **The request is checked.** An empty token means a wrong configuration. The message says where to look.
- **`Auth` has the registry as key**, and `CacheKeyType` is `Registry`. The two must describe the same area. More about that below.
- **The cache time is shorter than the life of the password.** The kubelet does not know when a password ends.
- **Errors do not contain the token.** The kubelet writes standard error into its log, and node logs are often collected centrally.

```go
func exchange(ctx context.Context, client *http.Client, broker, registry, token string) (*credential, error) {
	body, err := json.Marshal(map[string]string{"registry": registry})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, broker, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("token broker: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("token broker answered %s for registry %s", resp.Status, registry)
	}
	var cred credential
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&cred); err != nil || cred.Password == "" {
		return nil, errors.New("token broker sent no usable credential")
	}
	return &cred, nil
}

func httpsClient(caFile string) (*http.Client, error) {
	pem, err := os.ReadFile(caFile)
	if err != nil {
		return nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pem) {
		return nil, fmt.Errorf("%s holds no certificate", caFile)
	}
	return &http.Client{
		Transport:     &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect refused") },
	}, nil
}
```

The program refuses redirects, because a redirect could carry the request to another place. It has its own deadline of 15 seconds, well below the kubelet's minute, so that the log shows *your* message and not only "deadline exceeded".

### The configuration

```yaml
apiVersion: kubelet.config.k8s.io/v1
kind: CredentialProviderConfig
providers:
  - name: regcred
    apiVersion: credentialprovider.kubelet.k8s.io/v1
    matchImages:
      - registry.example.com
    defaultCacheDuration: "0s"
    args:
      - -broker=https://token-broker.example.com/v1/registry
      - -ca=/etc/kubernetes/regcred/ca.crt
    tokenAttributes:
      serviceAccountTokenAudience: token-broker.example.com
      cacheType: ServiceAccount
      requireServiceAccount: true
```

The kubelet gets it with `--image-credential-provider-config`, and the folder of the programs with `--image-credential-provider-bin-dir`. The first may also be a folder, whose files are merged in the order of their names. Both are read **once**, when the kubelet starts.

> [!danger] A mistake in this file stops the kubelet
> If the file has an unknown field, or names a program that does not exist, the kubelet logs `Failed to register CRI auth plugins` and exits. The node becomes `NotReady`. Never roll such a change out to all nodes at once.

These are real messages from the kubelet's own code:

```text
providers.tokenAttributes.serviceAccountTokenAudience: Required value
providers.tokenAttributes: Forbidden: tokenAttributes is only supported for credentialprovider.kubelet.k8s.io/v1 API version
strict decoding error: unknown field "providers[0].tokenAttributes.requiresServiceAccount"
```

**matchImages** decides whether the program is called at all. The rules are narrower than they look:

| Pattern | Image | Fits |
|---|---|---|
| `*.example.com` | `eu.example.com/x` | Yes |
| `*.example.com` | `a.eu.example.com/x` | No, one star is one part of the name |
| `registry.example.com/team` | `registry.example.com/team-b/x` | **Yes**, the path is a plain text prefix |
| `registry.example.com/team/` | `registry.example.com/team-b/x` | No |
| `registry.example.com:5000` | `registry.example.com/x` | No |
| `registry.example.com` | `registry.example.com:5000/x` | No |

The third row is a small trap in shared registries. End a path with `/`.

### Service account tokens

Without `tokenAttributes` the program knows only the image. All pods on the node then share the node's rights to the registry. With them, the registry can tell pods apart. The feature gate `KubeletServiceAccountTokenForCredentialProviders` is beta and on by default since v1.34, and it is still beta in v1.38. Three fields need a decision:

| Field | Meaning | In the example |
|---|---|---|
| `serviceAccountTokenAudience` | For whom the token is made. A stolen token is useless elsewhere, also at the API server | The broker |
| `requireServiceAccount` | `true`: pods without a ServiceAccount skip the provider. `false`: it is called without a token | `true`, so static pods cannot use it |
| `cacheType` | `ServiceAccount`: pods of one ServiceAccount share an answer. `Token`: each token has its own | `ServiceAccount`, because the broker looks only at the account |

If your program returns the token itself as the password, the kubelet demands `Token`. The kubelet's rights to ask for this audience are the most forgotten step. The RBAC rule is in [[04 - Service Accounts and Workload Identity]].

With `requiredServiceAccountAnnotationKeys` a ServiceAccount opts in. If the annotation is missing, the kubelet skips the provider. In v1.38 it says so only at log level 5.

### The cache, and how it surprises

The answer is kept in the memory of the kubelet. The key has two parts: the area that **you** return (`Image`, `Registry` or `Global`), and in token mode the identity. I ran the compiled `regcred` through the kubelet's package `pkg/credentialprovider/plugin` and counted the calls to the broker:

| Step | Credentials | Calls so far |
|---|---|---|
| First pull, account `web` | Yes | 1 |
| Another image in the same registry | Yes | 1 |
| Another pod, same account | Yes | 1 |
| Another account, same image | Yes, its own | 2 |
| An account that the broker refuses | No | 3 |
| The same again | No | 4 |
| A pod without an account | No | 4 |

Three results from the same test file are worth knowing before you write your own:

1. **"No credentials" is cached, a failure is not.** A program that answers `auth: null` was called once for three pulls. A program that exits with 1 was called three times. So if the broker is *down*, exit with an error. If you return an empty answer without a `cacheDuration`, the node remembers it for `defaultCacheDuration`, long after the broker is back.
2. **A wide key with a narrow answer blocks others.** A program returned credentials for `narrow.example.com/team-a` with the key type `Registry`. The next pull, for `team-b`, found this entry, got nothing from it, and the program was not even called.
3. **Something else on standard output spoils everything.** One `echo 'got it'` before the JSON, and the answer was thrown away.

### A child process can hold the kubelet

The limit of one minute kills your program, but not its children. The kubelet waits until standard output is closed. A shell script that leaves a process in the background, for example a helper that refreshes a cache, keeps it open. I tested it with `sleep 65 &` in a script that otherwise answered at once:

```text
the kubelet's call took 1m5s
```

The correct answer was then thrown away, because the deadline had passed. In wrapper scripts, start the real program with `exec`, and never leave anything in the background.

## Image verifiers in containerd

An **image verifier** is a program that containerd asks before it pulls an image. Admission checks what the *API server* sees. A verifier checks what the *node* pulls, also for static pods and for a pod that got around admission. [[09 - Image and Supply Chain Security]] explains signatures and where to check them. Here is the contract:

| Item | Value |
|---|---|
| Folder | `/opt/containerd/image-verifier/bin`, every file in it is run |
| Arguments | `-name`, `-digest`, `-stdin-media-type` |
| Standard input | The descriptor of the image as JSON |
| Exit code | 0 allows. Everything else refuses |
| Standard output | The reason, shown in the error |
| Limits | 10 programs, 10 seconds each |

```go
func main() {
	name := flag.String("name", "", "image reference")
	flag.String("digest", "", "digest of the image")
	flag.String("stdin-media-type", "", "media type of standard input")
	flag.Parse()

	list := os.Getenv("REGISTRYONLY_LIST")
	if list == "" {
		list = "/etc/registryonly/registries"
	}
	content, err := os.ReadFile(list)
	if err != nil {
		fmt.Println("cannot read the list of registries")
		os.Exit(2)
	}
	registry, _, _ := strings.Cut(*name, "/")
	if !slices.Contains(strings.Fields(string(content)), registry) {
		fmt.Printf("registry %q is not in the list\n", registry)
		os.Exit(1)
	}
	fmt.Printf("registry %q is in the list\n", registry)
}
```

If the list cannot be read, the program refuses. That is the direction a security check should fail in. The list lies *outside* the folder of the programs, because containerd would try to run it.

The test uses the caller from containerd v2.4.4 with my own folder. Its output, with the paths removed:

```text
blocked: verifier 10-registryonly rejected image (exit code 2): cannot read the list of registries
allowed: 10-registryonly => registry "registry.example.com" is in the list
blocked: verifier 10-registryonly rejected image (exit code 1): registry "docker.io" is not in the list
allowed: 10-registryonly => registry "registry.example.com" is in the list
error: failed to call verifier 00-slow (runtime 1.00133293s): waiting on command to exit: signal: killed
```

The fourth line is the interesting one. The folder then had a *second* program that always refuses, and `max_verifiers` was 1. containerd skipped it with a warning in its log and allowed the image. The documentation says so too: programs beyond the maximum are not run. An empty or missing folder also allows everything. So a verifier protects only if something else checks that it is there.

> [!question] Does your node really ask the verifiers?
> The callout "Verify on your nodes" in [[09 - Image and Supply Chain Security]] applies here. Try to pull an image that must be refused, through a pod, on each type of node that you run. CRI-O has another mechanism, a signature policy file.

## Asking the kubelet: pod resources and pods

Not each node program wants to change something. A GPU exporter wants to know which pod uses GPU 3. The API server cannot tell, because the kubelet chooses the device ([[08 - Devices, GPUs and Dynamic Resource Allocation]]).

The **pod resources API** answers. It is a gRPC service on `/var/lib/kubelet/pod-resources/kubelet.sock` with three calls: `List` for all pods, `Get` for one pod, and `GetAllocatableResources` for what the node has. It reports device IDs, exclusive cores, memory per NUMA node, and devices from DRA claims.

```go
// Owners maps "resource/id" of device plugins and "driver/pool/device" of DRA drivers to containers.
func Owners(ctx context.Context, c v1.PodResourcesListerClient) (map[string][]Owner, error) {
	resp, err := list(ctx, c)
	if err != nil {
		return nil, err
	}
	owners := map[string][]Owner{}
	for _, pod := range resp.GetPodResources() {
		for _, ctr := range pod.GetContainers() {
			owner := Owner{pod.GetNamespace(), pod.GetName(), ctr.GetName()}
			for _, d := range ctr.GetDevices() {
				for _, id := range d.GetDeviceIds() {
					key := d.GetResourceName() + "/" + id
					owners[key] = append(owners[key], owner)
				}
			}
			for _, claim := range ctr.GetDynamicResources() {
				for _, r := range claim.GetClaimResources() {
					key := fmt.Sprintf("%s/%s/%s", r.GetDriverName(), r.GetPoolName(), r.GetDeviceName())
					owners[key] = append(owners[key], owner)
				}
			}
		}
	}
	return owners, nil
}
```

The value is a **list** of owners. A DRA claim can be shared, so one device can belong to several containers. An exporter that assumes one owner loses the others.

The kubelet limits the calls to 100 per second with a burst of 10. All clients on the node share this limit. My client waits and tries again:

```go
func list(ctx context.Context, c v1.PodResourcesListerClient) (*v1.ListPodResourcesResponse, error) {
	for wait := 100 * time.Millisecond; ; wait *= 2 {
		resp, err := c.List(ctx, &v1.ListPodResourcesRequest{})
		if status.Code(err) != codes.ResourceExhausted || wait > 2*time.Second {
			return resp, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(wait):
		}
	}
}
```

I tested the client against a fake server, and then against the kubelet's own server code with invented data. The second test corrected my picture of the answer: a pod with a normal init container, a sidecar and a main container gives only the last two.

```text
map[example.com/sensor/for-proxy:[{shop api-0 proxy}] example.com/sensor/for-web:[{shop api-0 web}]]
rpc error: code = ResourceExhausted desc = rejected by rate limit
```

For the DaemonSet: mount the folder and not the socket, run as root, and ask every 10 to 30 seconds, not for each scrape. Do not treat the answer as a history. A container that lived between two calls was never seen.

**The Pods API** is newer. It is beta and on by default since v1.37 (gate `PodsAPI`), on `/var/lib/kubelet/pods-api/pods-api.sock`. `ListPods`, `GetPod` and `WatchPods` give the pods of this node, with a field mask if you need only some fields. An agent on each node that watches "its" pods no longer needs a watch on the API server, and it still works if the control plane cannot be reached. Right after a kubelet start it answers `FAILED_PRECONDITION` until it knows its pods.

## Node problem detector plugins, in outline

**Node problem detector** (NPD) is a DaemonSet or a service that turns problems of a node into something the cluster can see: an event, or a **node condition**. It has a plugin interface for your own checks. A plugin is any program: exit code 0 means healthy, 1 means a problem, 2 means unknown. The first bytes of standard output become the message.

This one watches the heartbeat of the NRI plugin from above. It closes the biggest gap of NRI, that a missing plugin is silent:

```bash
#!/bin/sh
# Usage: check-nri-plugin.sh <heartbeat file> <maximum age in seconds>
now=$(date +%s)
last=$(stat -c %Y "$1" 2>/dev/null) || { echo "no heartbeat file $1"; exit 1; }
age=$((now - last))
if [ "$age" -gt "$2" ]; then
	echo "last heartbeat $age s ago"
	exit 1
fi
echo "heartbeat $age s ago"
```

```json
{
  "plugin": "custom",
  "pluginConfig": {
    "invoke_interval": "30s",
    "timeout": "5s",
    "max_output_length": 80,
    "concurrency": 1
  },
  "source": "nri-plugin-monitor",
  "metricsReporting": true,
  "conditions": [
    {
      "type": "NRIPluginProblem",
      "reason": "NRIPluginIsUp",
      "message": "the NRI plugin is connected"
    }
  ],
  "rules": [
    {
      "type": "permanent",
      "condition": "NRIPluginProblem",
      "reason": "NRIPluginIsDown",
      "path": "/custom-config/check-nri-plugin.sh",
      "args": ["/run/memhigh/heartbeat", "60"],
      "timeout": "3s"
    }
  ]
}
```

- A rule of type `permanent` sets a condition, and clears it when the check passes again. It needs a default entry under `conditions`. A rule of type `temporary` only creates an event.
- The timeout of a rule must not be longer than the one in `pluginConfig`.
- The message is cut at 80 characters, so put the fact first.

The test runs this file through the detector's own packages with a shorter interval. It sees status 1, then 0 after the heartbeat appears, then 1 when the file is two minutes old.

A condition alone does nothing. Nobody evicts pods because of `NRIPluginProblem`. You need an alert, or a controller that turns it into a taint ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). Be careful with automatic repair. A bug in a check that replaces nodes will replace all of them.

## Security of node-level plugins

| Who can | Can also |
|---|---|
| Connect to the NRI socket | Change every container on the node, and run programs as the runtime through a hook |
| Write to `/opt/nri/plugins`, the verifier folder or the provider folder | Run programs as root |
| Write to `/etc/cdi` or `/var/run/cdi` | Mount node folders into containers that ask for the device, and run hooks |
| Read the kubelet's log | See what your provider prints to standard error |
| Create pods with `hostPath` | All of the above |

So the border is in the cluster, not on the node:

- **Forbid `hostPath` for normal users.** The `baseline` Pod Security level does it ([[06 - Pod Security - Security Contexts and Pod Security Standards]]). An NRI socket in reach of a tenant is a node in reach of a tenant.
- **Treat the plugin's image like the runtime's binary.** Pin it by digest, sign it, and let few people change it. A DaemonSet with `hostPath` on all nodes is a perfect way into a cluster.
- **Do not loosen the rights on the socket** so that the plugin can run as another user. The NRI documentation advises strongly against it.
- **Switch off what you do not use.** If no plugin injects hooks, set `reject_oci_hook_adjustment`. If you use no external plugins, set `disable_connections`. If you use none, set `disable`.
- **Treat pod annotations as input from outside.** They are the usual way to steer a plugin, and every author of a pod can write them. If an annotation gives a *right* (more cores, a device), control it with an admission policy.
- **Do not use NRI to enforce a security rule alone.** It fails open by default. Refuse in admission, and use the node as the second line.

## After the next node image

Managed nodes are replaced or reset for each upgrade. The pages below were read on 2026-12-30 and 2026-12-31.

| Platform | What the provider says | Consequence |
|---|---|---|
| **EKS** | A managed node group update starts new instances from a launch template version and ends the old ones. nodeadm accepts extra containerd TOML in `NodeConfig` and writes the configuration of the runtime and the kubelet at boot | Files on the old disk are gone. Runtime settings belong into the `NodeConfig`, programs into your own image or the user data. nodeadm writes a credential provider file with one entry, for ECR |
| **GKE** | "Modifications on the boot disk of a node VM do not persist across node re-creations." Use a DaemonSet to keep them. A runtime configuration file covers a fixed list of containerd options and persists through upgrades. Autopilot nodes do not allow changes to node software | External NRI plugins from a DaemonSet fit Standard clusters, if the node's containerd has NRI on. The list of options that I read contains none for NRI, verifiers or handlers |
| **AKS** | "Any custom changes that aren't performed from the AKS API don't persist through an upgrade, scale, update, or reboot." DaemonSets are recommended for customization, but Microsoft does not support what they break | The same. NPD is already on the nodes as a service, and AKS updates it itself |
| **MicroK8s** | Settings live in files under `args/` in the snap's data folder, among them `containerd-template.toml` and `kubelet` | Meant to survive a refresh, see [[02 - MicroK8s - What Differs]]. Folders outside the snap, such as `/opt/nri`, are not part of a refresh (derived) |

I found no page of EKS or AKS that promises NRI. Whether it is on follows from the containerd version and its configuration, so check a node of each type.

By kind of hook:

| Hook | Comes back by itself after a new image? |
|---|---|
| External NRI plugin, NPD, pod resources client | Yes, as a DaemonSet |
| CDI files in `/var/run/cdi` | Yes, if the driver on the node writes them again |
| Preinstalled NRI plugin, image verifier, credential provider, handler, shim, `hooks_dir` | No. They must be part of the image or of the boot configuration |

> [!warning] A DaemonSet that installs a credential provider comes too late
> It could copy the program and the file onto the node, but the kubelet reads them only when it starts. The DaemonSet would have to restart the kubelet, on each new node, while pods are being started. And its own image must come from somewhere without the provider. Use the node image or the boot configuration.

[[01 - EKS - What Differs]] and [[03 - GKE and AKS - What Differs]] describe the node images.

An example of what a failing plugin does at scale comes from GKE's own troubleshooting page. In certain versions, after certain control plane upgrades, `RunPodSandbox` failed in NRI on Autopilot nodes. The page sends the reader to the log of a Pod called `efficiency-daemon`. The pod events showed `NRI RunPodSandbox failed: … reconciliation failed`. Even the network agent could not start, so the network of the node was partly or completely broken. This is rule 1 of this chapter, in production.

## Worked examples

> [!info] The numbers are illustrative
> The situations are invented. The behaviour follows from the sources and tests above.

### Example 1: the pod that ignores the annotation

A user sets `memhigh.example.com/percent: "80"`. The pod runs, but `memory.high` in its cgroup is `max`. Go through the possible causes in this order:

1. *Is there a memory limit?* Yes, 1 GiB.
2. *Was the plugin connected when the container was created?* The plugin's log has no line "adjusted" for the pod. It has a line "synchronized" with `updates=0`, from *after* the start of the pod.
3. *Why did Synchronize not repair it?* The annotation was added with `kubectl annotate` after the pod had started. The runtime knows the annotations with which the sandbox was made, and nothing later.

The last point is general: **NRI sees the pod as it was at the start of the sandbox.** Put steering annotations into the pod template.

### Example 2: how long does a node with a hanging plugin take?

A plugin with `KeepConnected` hangs. It asked for the four events `RunPodSandbox`, `CreateContainer`, `StartContainer` and `PostStartContainer`. The limit is 2 seconds. A node restarts with 30 pods of two containers each.

- Per pod: 1 + 2 × 3 = 7 events.
- For the node: 30 × 7 × 2 s = 420 s, one after the other.

Seven minutes, during which the pods wait in a queue, and the kubelet's own deadlines of 2 minutes for a container run out and lead to new attempts. With the default policy the same plugin costs 2 seconds, once, and is then gone. Both are bad in different ways. The better answer is to subscribe only to what you need. `memhigh` needs two events.

### Example 3: after an outage of the broker

The token broker was down for 5 minutes. An hour later, one namespace on some nodes still cannot pull. The provider of this company, not `regcred`, answered `auth: null` in every error case, and `defaultCacheDuration` was `12h`. The kubelet keeps "no credentials" for 12 hours.

- Now: restart the kubelet on these nodes. The cache is only in memory.
- Then: exit with an error if the broker cannot be reached. Return `null` only if the answer is really "nothing for this image", and with a short `cacheDuration`.

## Good practice

- **Ask for as few events as possible.** *Rule of thumb*: each one costs a round trip under a lock for each container of the node.
- **Answer from memory.** *Rule of thumb*: a handler should need less than 10 ms. Export the duration as a metric.
- **Reconnect for ever, with a pause.** *Documented*: NRI removes a plugin that was too slow, and its connection ends.
- **Handle `UpdateContainer` if you set a resource.** *Documented in the source*: the kubelet writes `memory.high` again at each update when `MemoryQoS` is off.
- **Choose the direction of failure on purpose, and write it down.** *Rule of thumb*: open for comfort, closed for security, and closed only together with admission.
- **Give indexes with gaps, such as 20, 40, 60.** *Rule of thumb*: the next plugin needs a place between.
- **Set a `timeout` on every hook,** also in CDI files. *Documented*: it is optional, and runc has no default.
- **Leave a trace.** *Rule of thumb*: one log line per change with pod, container and value. An event on the pod is better, but needs access to the API.
- **Print secrets nowhere, least of all on standard error.** *Documented in the source*: the kubelet logs it.
- **Roll out by node pool.** *Rule of thumb*: one test node, one pool, then the rest. These changes can stop a whole node.
- **Test again with each new runtime version.** *Documented*: NRI is a draft without a promise of stability.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| No pod starts on a node, events say `NRI RunPodSandbox failed` | A plugin answers with an error | Stop the plugin on this node, then look at its log. Without the plugin the pods start |
| All pods start slowly, on one node | A slow NRI plugin with `KeepConnected` | Answer from memory, fewer events |
| The plugin's pod runs, but new pods are not changed | It was thrown out after one timeout and did not connect again | A loop around `Run`, a heartbeat |
| Creation fails, `both tried to set` | Two plugins want the same field | Give the field to one of them |
| The setting disappears after a resize | The plugin handles only `CreateContainer` | Handle `UpdateContainer` too |
| The plugin hangs at `UpdateContainers` | Called inside a handler | Return the updates |
| A new node never becomes ready after `required_plugins` was set | The rule also holds for the DaemonSet of the plugin | Demand it per pod, by annotation |
| The kubelet does not start, `Failed to register CRI auth plugins` | Mistake in the provider configuration, or missing program | Correct the file. Test it before, as above |
| Pulls fail with "unauthorized", and the provider is never called | `matchImages` does not fit, or a missing ServiceAccount annotation | Check port and number of name parts. Raise the kubelet's log level to 5 |
| Pulls fail long after the broker is back | An empty answer is cached | Exit with an error instead |
| Each pull takes a minute or more | The provider hangs, or a child holds standard output | Own deadline, `exec`, no background jobs |
| Container fails with `unresolvable CDI devices` | File missing, broken, or the device is defined twice | Validate the file with the library |
| Container start hangs for 2 minutes, then again | An OCI hook without `timeout` | Set one, find the hook in `config.json` |
| Every pull fails after an update of a verifier | It is too slow, or it cannot read its policy | Test it with the caller from containerd |

## Debugging

### Find the layer first

1. **Events of the pod.** NRI errors contain "NRI". CDI errors contain "CDI". A credential problem shows only as "unauthorized", because the kubelet does not put the provider's error into the event.
2. **The log of the runtime.** It lists the connected plugins with their order after each change, and each plugin that was thrown out:

```text
level=error msg="closing plugin 40-back, failed to handle CreateContainer request: context deadline exceeded"
level=warning msg="plugin 40-back failed to handle CreateContainer request, proceeding without it: context deadline exceeded"
```

3. **The log of the kubelet.** Look for `Failed to provide credentials for image`. It contains the standard error of your program.
4. **The final OCI spec.** `crictl inspect <container>` shows it with containerd. This is the place where mounts, variables, hooks and `unified` values are visible. If it is right there and wrong in the cgroup, the problem is below NRI.
5. **The cgroup file itself**, for example `memory.high`.

### Metrics

- The kubelet has `kubelet_credential_provider_plugin_errors_total` and `kubelet_credential_provider_plugin_duration`, both with the name of the plugin, and `kubelet_credential_provider_config_info` with a hash of the configuration. The hash shows which nodes have the old file. All three are alpha, so names may change.
- For the start time of pods, use the kubelet's own metrics ([[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]]). A slow NRI plugin shows there.

### Quick isolation

Remove one thing at a time. For an external NRI plugin, take the DaemonSet away from *one* node with a label. For a preinstalled one, move the file and restart the runtime. For a provider, run the program by hand with a request from your test, as the kubelet's user.

### Where the docs and the code differ

| Topic | The document says | The source says |
|---|---|---|
| Port in `matchImages` | The port must match "if the matchImages contains a port" (API reference, credential provider page) | The ports must be *equal*. A pattern without a port does not fit an image with one (`pkg/credentialprovider/keyring.go`, `URLsMatch`). Tested |
| Missing required annotation of a ServiceAccount | The kubelet does not call the plugin "and will return an error" (API reference) | It skips the provider without an error and logs at level 5 (`plugin.go`) |
| A failing `poststop` hook | The runtime must log a warning, and the remaining hooks continue (runtime-spec v1.3.0) | runc v1.6.1 stops at the first failing hook and returns the error (derived from `state_linux.go` and `configs/config.go`, not tested) |
| Order of image verifiers | "There is no guarantee for the order of execution" (containerd docs) | v2.4.4 runs them one after the other, sorted by name. Do not rely on it |
| Options of the NRI default validator | containerd's `docs/NRI.md` does not list `reject_sysctl_adjustment` | The option exists (NRI v0.12.5) |
| `Get` of the pod resources API | The device plugin page still marks it as beta | The gate is stable and locked since v1.36 |

## Checklist

- [ ] No higher tool solves it: pod field, admission, device plugin, init container.
- [ ] The direction of failure is chosen, tested and written down.
- [ ] Handlers use only memory. The slowest one is measured.
- [ ] The plugin connects again after a restart of the runtime, and after a timeout.
- [ ] `Synchronize` and `UpdateContainer` are handled, not only creation.
- [ ] Annotations are checked for type and range.
- [ ] Each socket and folder is set explicitly in tests.
- [ ] Hooks have a `timeout`, an absolute `path`, and the program's name as first argument.
- [ ] CDI files pass the library's validation and are renamed into place.
- [ ] The provider prints only the response, exits with an error on failure, and caches for less than the life of the password.
- [ ] The verifier refuses if it cannot decide, and a test image proves that it is called.
- [ ] Something reports a *missing* plugin.
- [ ] The namespace of the plugin is closed to others, and `hostPath` is forbidden elsewhere.
- [ ] A new node from a new image was tested, not only the old one.

## Try it yourself

Use a throwaway cluster on a virtual machine that you can delete.

1. Deploy an NRI plugin that only logs. Restart the runtime. Which containers appear in `Synchronize`, and which in `CreateContainer`?
2. Add a pause of 3 seconds to `CreateContainer`. Create five pods. Compare the default policy with `KeepConnected`. When does the plugin stop receiving events?
3. Write a CDI file for a device that is only an environment variable. Break it in three ways, and find where each error appears.
4. Write a credential provider that logs its request without the token to a file. Pull two images from one registry with each of the three cache key types, and count the calls.

## Sources

Read on 2026-12-30 and 2026-12-31.

**Kubernetes documentation (v1.38)**

- Configure a kubelet image credential provider, `/docs/tasks/administer-cluster/kubelet-credential-provider/`
- Kubelet CredentialProvider (v1), `/docs/reference/config-api/kubelet-credentialprovider.v1/`
- Kubelet Configuration (v1), `CredentialProviderConfig`, `/docs/reference/config-api/kubelet-config.v1/`
- Device Plugins, section on monitoring, `/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/`
- Kubelet Pods API, `/docs/reference/node/kubelet-pods-api/`
- Runtime Class, `/docs/concepts/containers/runtime-class/`
- KEP-2133 Kubelet Credential Providers and KEP-4412 Projected Service Account Tokens for Kubelet Image Credential Providers, the GitHub repository `kubernetes/enhancements`

**Source code**

- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/credentialprovider/plugin/plugin.go`, `plugins.go`, `config.go` and `metrics.go`, `pkg/credentialprovider/keyring.go`, `pkg/kubelet/kuberuntime/kuberuntime_manager.go`, `pkg/kubelet/kuberuntime/kuberuntime_container_linux.go`, `pkg/kubelet/apis/podresources/server_v1.go`, `pkg/kubelet/cm/cpumanager/`, `pkg/features/kube_features.go`, `staging/src/k8s.io/kubelet/`
- The GitHub repository `containerd/nri` at tag v0.12.5: `README.md`, `docs/`, `pkg/adaptation/`, `pkg/stub/`, `pkg/plugin/annotations.go`, `plugins/default-validator/`
- The GitHub repository `containerd/containerd` at tag v2.4.4: `docs/NRI.md`, `docs/image-verification.md`, `docs/runtime-v2.md`, `docs/cri/config.md`, `internal/nri/`, `internal/cri/nri/`, `internal/cri/server/`, `pkg/imageverifier/bindir/`, `pkg/shim/`
- The GitHub repository `cri-o/cri-o` at tag v1.37.5: `docs/crio.conf.5.md`, `server/nri-api.go`, `go.mod`
- The GitHub repository `opencontainers/runtime-spec` at tag v1.3.0: `config.md`, `runtime.md`
- The GitHub repository `opencontainers/runc` at tag v1.6.1: `libcontainer/configs/config.go`, `libcontainer/state_linux.go`, `libcontainer/process_linux.go`
- The GitHub repository `cncf-tags/container-device-interface` at tag v1.1.2: `SPEC.md`, `pkg/cdi/`
- The GitHub repository `kubernetes/node-problem-detector` at tag v1.37.0: `docs/custom_plugin_monitor.md`, `pkg/custompluginmonitor/`

**Vendor pages (read 2026-12-30 and 2026-12-31)**

- Amazon EKS User Guide: Understand each phase of node updates; Hybrid nodes `nodeadm` reference. The GitHub repository `awslabs/amazon-eks-ami` at tag v20261220, `nodeadm/internal/kubelet/image-credential-provider.go`
- Google Kubernetes Engine documentation: Node images; Customize containerd configuration in GKE nodes; Troubleshoot Autopilot clusters
- Azure Kubernetes Service documentation: Support policies; Node Problem Detector
- MicroK8s documentation: Configuring MicroK8s services

## Self-check questions

1. An NRI plugin with the default policy needs 3 seconds for one answer. What happens to this container, and to the containers of the next hour?
2. Why does `memhigh` ignore an update in which the memory limit is 0?
3. A plugin connects ten minutes after the node has started. Which of its changes can it still make to the running containers, and which not?
4. In which namespace does a `createContainer` hook run, and where does its program come from? And a `startContainer` hook?
5. A credential provider cannot reach its server. Why should it exit with an error instead of answering `auth: null`?
6. You put a second image verifier into the folder, and it is never run. Name a reason that produces no error for the pull.
7. Why does the node-wide list `required_plugins` endanger a new node?
8. Which of these comes back by itself after a node image upgrade: an NRI DaemonSet, a credential provider, a CDI file in `/var/run/cdi`?

> [!success]- Answers
> 1. After 2 seconds the container starts without the change. The plugin is thrown out. The containers of the next hour also start without it, unless the program connects again.
> 2. 0 means "not changed" in this message. The CPU manager sends such updates with only a list of cores. The plugin would otherwise write a threshold of 0.
> 3. Resources, through the answer to `Synchronize`. Not variables, mounts, devices or hooks, because these exist only while a container is created.
> 4. `createContainer` runs in the namespaces of the container, with a program from the node. `startContainer` runs in the same namespaces, with a program from the image.
> 5. The kubelet caches the empty answer, for `defaultCacheDuration` if you give no time. It does not cache an error, so the next pull tries again.
> 6. `max_verifiers` is reached. containerd writes a warning into its log, skips the rest and allows the image if the others do.
> 7. It holds for every container, also for that of the DaemonSet that brings the plugin. The plugin cannot start because it is missing.
> 8. The DaemonSet comes back. The CDI file comes back if a driver on the node writes it again. The credential provider does not. It must be part of the image or the boot configuration.

**Next:** [[Kubernetes/10 Extending Kubernetes/04 Network, Storage, Cloud and CLI/_landing]]
