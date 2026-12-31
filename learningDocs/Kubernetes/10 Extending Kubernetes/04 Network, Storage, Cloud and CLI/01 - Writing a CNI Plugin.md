#kubernetes #extending #networking

# Writing a CNI Plugin

> [!abstract] What you will learn
> - What the CNI specification really demands from a plugin and from its caller, operation by operation, with the error codes.
> - How to write a complete interface plugin in Go in four stages: a routed point-to-point link, address management by delegation, and an `ADD` that leaves nothing behind when it fails.
> - Why `DEL` must work without a namespace, without a result and without state, and how to design names so that it can.
> - How to implement `CHECK`, `STATUS` and `GC`, and how to write a chained plugin that passes the result on.
> - How to design an address pool for a node: ranges, reservations, leaks, and three ways to recover them.
> - Why real plugins are a thin binary plus a daemon, with a small working pair over a Unix socket.
> - How to install binaries and configuration from a DaemonSet in an order that never shows a broken state, and what happens to pods when you update or remove it.
> - How to test all of it in private network namespaces, without root and without a cluster.

## Summary

The Container Network Interface (**CNI**) is the contract between a container runtime and the program that connects a pod to the network. The program is called a **plugin**. It is an ordinary executable: the runtime starts it, gives it environment variables and a JSON document, reads a JSON answer, and the process ends.

That sounds small, and the happy path is small. Sixty lines of Go connect a pod. The rest of this chapter exists because of four facts:

1. **You can be killed at any line.** The runtime has a time limit, and the node can lose power. Whatever you made before that moment stays on the node.
2. **You will be called again.** `DEL` comes twice, comes late, comes after a failed `ADD`, and comes when the namespace is already gone.
3. **You will be called in parallel.** A node that starts sixty pods starts sixty copies of you at once.
4. **You have no memory.** Each call is a new process. What the next call must know has to be in the kernel, in a file, in a daemon, or computable from the input.

The answer to all four is one design rule: **make every resource findable from the attachment alone.** The attachment is the pair of container ID and interface name. If you can compute the name of the interface from it, and look up the address by it, then cleaning up needs no luck.

A plugin also does much less than people expect. It connects one pod to one node. It does not route between nodes, it does not implement Services, and it does not enforce NetworkPolicy. Those need a program that keeps running, and this chapter shows where the border lies.

This chapter does not repeat its neighbours. The contract from the user's side, the comparison of runtimes and the arithmetic of leaks are in [[01 - The Network Model and CNI]]. How packets travel in each design is in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]. Products are compared in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]. The kernel's building blocks are in [[18 - The Linux Packet Path]] and [[44 - Container and Cloud Networking]].

> [!tip] Do you need your own plugin?
> **Rule of thumb:** probably not a main plugin. A chained plugin is a much smaller promise: it adjusts what another plugin built, and a mistake in it is easier to remove. Write a main plugin when the network itself is yours, for example special hardware or an address system that nobody supports. Test the need first: list what an existing plugin cannot do, and check whether a chained plugin of 200 lines would do it.

### What was run

Everything marked as Go, shell or JSON here comes from files that were compiled and executed. Output is real. Temporary paths are shortened to `/tmp/lab`, and other cuts are marked.

| Part | Tested with | Result |
|---|---|---|
| `podlink`, main plugin, and its earlier stages | The compiled binaries on real veth pairs in private network namespaces, called directly and through `libcni` v1.3.1. Address management by `host-local` v1.10.0 | Pass |
| `podguard`, chained plugin | The same way, with real nftables rules (`nft` v1.1.3) and packets | Pass |
| `nodeipam` and `nodeipamd`, thin plugin and daemon | The compiled binaries over a Unix socket: crash, restart, garbage collection, full range, 12 parallel calls | Pass |
| Pod lookup in the API | The fake clientset of `client-go` v0.38.0 | Pass |
| Installer | Real files in a temporary folder, with the file watcher library that containerd uses | Pass |

38 test functions pass, also with the race detector. Go was 1.27.4 on Linux 6.12. The manifests were checked against the v1.38.0 schema. **Not run:** containerd, CRI-O, a kubelet, a cluster, the daemon's connection to a real API server, and the DaemonSet. No image was built. Statements about the runtimes come from reading their source at the versions named.

## Who calls you, and when

The kubelet does not know CNI. It asks the container runtime over the CRI (Container Runtime Interface, the gRPC API between the two) for a **sandbox**, and the runtime calls the plugins. containerd does it through the library `go-cni`, CRI-O through `ocicni`, and both use `libcni` from the CNI project underneath.

```mermaid
sequenceDiagram
  participant K as kubelet
  participant R as runtime (libcni)
  participant M as main plugin
  participant I as IPAM plugin
  participant C as chained plugin
  K->>R: RunPodSandbox
  R->>R: create network namespace
  R->>M: ADD
  M->>I: ADD (delegated)
  I-->>M: addresses, routes
  M-->>R: result
  R->>C: ADD with prevResult
  C-->>R: result
  R->>R: store the result, start the sandbox
  R-->>K: sandbox ID
  Note over K,C: much later
  K->>R: StopPodSandbox
  R->>R: stop the containers
  R->>C: DEL with prevResult
  R->>M: DEL with prevResult
  M->>I: DEL (delegated)
  R->>R: remove the network namespace
```

Order matters for what you may rely on. This is containerd v2.4.4, derived from `internal/cri/server/sandbox_run.go` and `sandbox_stop.go`:

| Step | What it means for you |
|---|---|
| The namespace exists before the first `ADD` | You open it. You never create it |
| The sandbox starts after the last `ADD` | No process of the pod runs yet. Nobody can watch you work |
| If a later step fails, the runtime calls `DEL` | A failed `ADD` is followed by `DEL`, usually at once, but not if the runtime itself died |
| On stop, containers end first, then `DEL`, then the namespace goes | Normally the namespace still exists in `DEL` |
| After a node restart, the namespace is gone | containerd then calls `DEL` with an empty `CNI_NETNS` |

The runtime also calls `STATUS` to decide if the node is ready, and CRI-O calls `CHECK` and `GC`. Which runtime calls what is in the table of [[01 - The Network Model and CNI]]. Plan for all of them: the other runtime, or the next version, may call what yours does not.

**Loopback is not your job.** The Kubernetes documentation says that "Kubernetes also requires the container runtimes to provide a loopback interface `lo`" (Network Plugins page).

## The specification, read as an author

The current version of the specification is **1.1.0**. The library that implements it has its own versions. This chapter uses `github.com/containernetworking/cni` v1.3.1 and `github.com/containernetworking/plugins` v1.10.0.

### Input

A call has two inputs. The environment holds what is special about this call. Standard input holds the configuration.

| Variable | `ADD` | `DEL` | `CHECK` | `STATUS` | `GC` | `VERSION` |
|---|---|---|---|---|---|---|
| `CNI_COMMAND` | required | required | required | required (see below) | required | required |
| `CNI_CONTAINERID` | required | required | required | | | |
| `CNI_NETNS` | required | **optional** | required | | | |
| `CNI_IFNAME` | required | required | required | | | |
| `CNI_ARGS` | optional | optional | optional | | | |
| `CNI_PATH` | optional | optional | optional | optional | required | |

The one word to remember is *optional* in the second column. The specification does not promise you a namespace in `DEL`. Its section on `STATUS` lists only `CNI_PATH`, but without `CNI_COMMAND` a plugin cannot know what it is asked, so read it as required.

The administrator writes a *list* of plugins. A plugin never sees that list. The runtime builds one object for each plugin, and adds to it:

- `cniVersion` and `name` from the list,
- `prevResult`: the answer of the plugin before, or in `DEL` and `CHECK` the stored final result,
- `runtimeConfig`: values for the capabilities that this plugin declared,
- `cni.dev/valid-attachments`: only for `GC`.

`ipam`, `dns` and `ipMasq` are well-known optional keys. `args` and keys that begin with `cni.dev/` are reserved. Everything else is yours.

### Output

Success is exit code 0. For `ADD`, standard output carries the result: `interfaces`, `ips`, `routes` and `dns`. For `DEL`, `CHECK`, `GC` and `STATUS`, success has no output.

Failure is any other exit code, with an error object on standard output. Standard error is for people. A plugin that prints debug text to standard output breaks its own answer.

| Code | Meaning in the specification | When to use it |
|---|---|---|
| 1 | Incompatible CNI version | The library does this for you |
| 2 | Unsupported field in network configuration | A setting that you know and do not support. "The error message must contain the key and value of the unsupported field." |
| 3 | Container unknown or does not exist | Careful: it "implies the runtime does not need to perform any container network cleanup". Do not use it after you made anything |
| 4 | Invalid necessary environment variables | "The error message must contain the names of invalid variables." |
| 5 | I/O failure | Reading standard input failed |
| 6 | Failed to decode content | The JSON is broken |
| 7 | Invalid network config | The JSON is fine and its content is not |
| 11 | Try again later | A condition that ends by itself, such as a daemon that restarts |
| 50 | The plugin is not available | `STATUS`: new pods will fail |
| 51 | The plugin is not available, and existing containers may have limited connectivity | `STATUS`: running pods suffer too |
| 100 and above | Free for your own errors | |

The Go library uses two more, 8 (invalid network namespace) and 999 (internal error). They are not in the specification's table. An ordinary Go `error` that you return becomes 999.

> [!info] The code is mostly for people
> I found no place in containerd v2.4.4 or `go-cni` v1.1.14 that treats a failed `ADD` differently because of its code. The sandbox fails, and the kubelet tries again. Use correct codes anyway. They cost nothing, and the specification allows a runtime to react to them.

### What you must do

These sentences from the specification decide the design. Each one becomes code below.

| Operation | The specification says | Consequence |
|---|---|---|
| `ADD` | A runtime "should not call `ADD` twice (without an intervening DEL)" for the same attachment | It can still happen. Refuse without harming the first one |
| `ADD` | If there is a `prevResult`, the plugin "MUST handle `prevResult` by either passing it through, or modifying it appropriately" | A chained plugin prints a result, always |
| `DEL` | Plugins "should always complete a `DEL` action without error to the fullest extent possible, even if some resources or state are missing" | "Already gone" is success |
| `DEL` | "Plugins MUST accept multiple `DEL` calls for the same" attachment | No counters, no "was already deleted" error |
| `CHECK` | "The plugin must allow for a later chained plugin to have modified networking resources, e.g. routes" | Compare with `prevResult`, not with your own configuration |
| `STATUS` | "A plugin MUST NOT rely on `STATUS` being called" | It answers a question. It prepares nothing |
| `GC` | "Plugins MUST, additionally, forward any GC calls to delegated plugins" | Your address plugin depends on you for its cleanup |
| all | "Plugins must handle being executed concurrently across different containers" | Lock what is shared |

### What the runtime promises

You may build on these: it creates the namespace first, it does not run two operations for one container at the same time, it runs no `ADD` or `DEL` during a `GC`, and it calls `DEL` even after a failed `ADD`. "The only exception is in the event of catastrophic failure, such as node loss."

One promise is weaker than it looks: "The network configuration *should* not change between *add* and *delete*." containerd uses the configuration that is loaded *now* for `DEL`. So after an update, your new plugin with its new configuration must clean up what the old one made. **Never change the name of the network, the scheme for interface names or the place of the state without keeping the code that finds the old ones.**

### Three things the library does that you should know

The package `skel` reads the environment, checks the version and calls your function. Derived from `pkg/skel/skel.go` in v1.3.1:

- **A missing function means success.** If you leave out `Status` or `GC`, the plugin answers exit code 0. The runtime cannot see the difference between "all is well" and "not implemented". I confirmed this with the first stage below.
- **It insists on `CNI_PATH`** for every command except `VERSION`, although the specification calls it optional for most.
- **Its answer without `CNI_COMMAND` is friendly.** A person who starts the binary by hand gets a line of text with the supported versions.

## The plugin we build

`podlink` connects each pod to its node with a **veth pair**: two virtual interfaces, where what enters one comes out of the other. There is no bridge. The node *routes* to each pod.

```mermaid
flowchart LR
  subgraph PA["pod a"]
    EA["eth0<br/>10.77.0.2/32<br/>default via 10.77.0.1"]
  end
  subgraph N["node (routes, IP forwarding on)"]
    HA["pl9afb49075c1f2<br/>10.77.0.1/32"]
    HB["pl9afbf2d61d88b<br/>10.77.0.1/32"]
    RT["10.77.0.2 dev pl9afb49075c1f2<br/>10.77.0.3 dev pl9afbf2d61d88b"]
  end
  subgraph PB["pod b"]
    EB["eth0<br/>10.77.0.3/32<br/>default via 10.77.0.1"]
  end
  EA --- HA
  HA --- RT
  RT --- HB
  HB --- EB
```

Why this design, and not a bridge, for a first plugin of one's own?

| Question | Routed pair (`podlink`) | Bridge |
|---|---|---|
| Shared objects on the node | None. Each pod has its own interface and route | The bridge, which the first `ADD` creates and which parallel `ADD`s fight over |
| Clean up one pod | Delete one interface. Its route and addresses go with it | The same, but the bridge stays |
| Pod to pod on one node | Always through the node's routing and its firewall hook | Through the bridge. Whether firewall rules see it depends on a kernel module and its settings |
| Two pods with one address | The second route cannot be added, so `ADD` fails | Both exist, and connections break at random |
| Broadcast between pods | None | Works |

The pod has a `/32` address, so its gateway is not in its own subnet. The kernel refuses such a gateway unless it is told that it is on the link. That is the extra route in the code. Every node side has the same gateway address, which is fine, because each is alone on its link. [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] explains the packets.

The configuration is short:

```json
{
  "cniVersion": "1.1.0",
  "name": "podnet",
  "plugins": [
    {
      "type": "podlink",
      "mtu": 1500,
      "ipam": {
        "type": "nodeipam",
        "socket": "/run/podnet/ipam.sock"
      }
    },
    {
      "type": "podguard",
      "deny": ["169.254.169.254/32"]
    }
  ]
}
```

`podguard` and `nodeipam` come later in the chapter. Until then, `ipam` names the reference plugin `host-local`.

## Stage 1: speak the protocol

The first stage does nothing except talk correctly. It is worth having, because it proves the build, the installation and the configuration before any packet is involved.

```go
func main() {
	skel.PluginMainFuncs(skel.CNIFuncs{Add: add, Del: del},
		version.VersionsStartingFrom("0.4.0"), "CNI plugin podlink, stage 1")
}

func add(args *skel.CmdArgs) error {
	conf := types.PluginConf{}
	if err := json.Unmarshal(args.StdinData, &conf); err != nil {
		return types.NewError(types.ErrDecodingFailure, "cannot read the configuration", err.Error())
	}
	return types.NewError(100, "not implemented yet",
		fmt.Sprintf("network %s, container %s, interface %s", conf.Name, args.ContainerID, args.IfName))
}

func del(*skel.CmdArgs) error { return nil }
```

You can run a plugin by hand. This script builds a private world for it: a new user namespace, in which you are root without being root on the machine, and new network, mount and process namespaces, which disappear at the end.

```sh
#!/bin/sh
# Runs a plugin by hand: byhand.sh <folder with the binaries> <plugin>
# Everything happens in new namespaces, which end with this script.
set -eu
export CNI_PATH="$1" PLUGIN="$2"
exec unshare --user --map-root-user --net --mount --pid --fork --mount-proc sh -eu <<'INSIDE'
ip link set lo up
unshare --net sleep 60 &
sleep 0.3
export CNI_CONTAINERID=demo CNI_NETNS=/proc/$!/ns/net CNI_IFNAME=eth0
state=$(mktemp -d)
trap 'rm -rf "$state"' EXIT
conf='{"cniVersion": "1.1.0", "name": "demo", "type": "'$PLUGIN'",
  "ipam": {"type": "host-local", "dataDir": "'$state'",
    "ranges": [[{"subnet": "10.77.0.0/24"}]], "routes": [{"dst": "0.0.0.0/0"}]}}'
for command in VERSION ADD DEL DEL; do
  echo "== $command"
  echo "$conf" | CNI_COMMAND=$command "$CNI_PATH/$PLUGIN" || echo "exit code $?"
  if [ $command = ADD ]; then
    ip route
    ping -n -c1 -W1 10.77.0.2 | grep ttl || true
  fi
done
kill $!
INSIDE
```

For stage 1 it prints:

```text
== VERSION
{"cniVersion":"1.1.0","supportedVersions":["0.4.0","1.0.0","1.1.0"]}
== ADD
{
    "code": 100,
    "msg": "not implemented yet",
    "details": "network demo, container demo, interface eth0"
}exit code 1
ping: connect: Network is unreachable
== DEL
== DEL
```

## Stage 2: the happy path, and why it is not enough

The second stage works. It asks the IPAM plugin (IP address management) for an address, creates the pair, sets addresses and routes, and prints the result. Packets flow in all directions. Here is its middle part, inside the pod's namespace:

```go
	err = pod.Do(func(host ns.NetNS) error {
		hostIf, podIf, err := ip.SetupVeth(args.IfName, 1500, "", host)
		if err != nil {
			return err
		}
		hostName = hostIf.Name
		link := &netlink.Device{LinkAttrs: netlink.LinkAttrs{Index: podIf.Index}}
		if err := netlink.AddrAdd(link, &netlink.Addr{IPNet: &net.IPNet{IP: addr.IP, Mask: one}}); err != nil {
			return err
		}
		if err := netlink.LinkSetUp(link); err != nil {
			return err
		}
		if err := netlink.RouteAdd(&netlink.Route{LinkIndex: podIf.Index, Scope: netlink.SCOPE_LINK,
			Dst: &net.IPNet{IP: gw, Mask: one}}); err != nil {
			return err
		}
		for _, r := range res.Routes {
			via := r.GW
			if via == nil {
				via = gw
			}
			if err := netlink.RouteAdd(&netlink.Route{LinkIndex: podIf.Index, Dst: &r.Dst, Gw: via}); err != nil {
				return err
			}
		}
		return nil
	})
```

Its `DEL` is what most people write first:

```go
func del(args *skel.CmdArgs) error {
	conf := types.PluginConf{}
	if err := json.Unmarshal(args.StdinData, &conf); err != nil {
		return err
	}
	if err := ns.WithNetNSPath(args.Netns, func(ns.NetNS) error {
		return ip.DelLinkByName(args.IfName)
	}); err != nil {
		return err
	}
	return invoke.DelegateDel(context.Background(), conf.IPAM.Type, args.StdinData, nil)
}
```

Count the ways it fails:

- Any error after the call to the IPAM plugin leaves an address reserved. Any error after `SetupVeth` leaves an interface as well.
- `DEL` returns early when the namespace is gone, so the address is never released. This is the normal case after a node restart.
- The name on the node is random. Nobody can find it later without the namespace.

The test makes the default route impossible, so `ADD` fails late. Then it removes the namespace and calls `DEL`:

```text
after a failed ADD: interfaces 1, addresses [10.77.0.2]
DEL without the namespace: failed to Statfs "/tmp/lab/netns/a": no such file or directory; addresses [10.77.0.2]
```

The address is lost for good. The kubelet tries again with a new container ID, and each attempt takes one more. The published arithmetic in [[01 - The Network Model and CNI]] shows how soon a node's range is empty.

## Stage 3: an ADD that cleans up, and a DEL that always works

From here on, `podlink` is one package that all later stages share. Its configuration embeds the library's type, which already has `name`, `cniVersion`, `ipam`, `dns` and `prevResult`:

```go
type Conf struct {
	types.PluginConf
	MTU    int  `json:"mtu,omitempty"`
	IPMasq bool `json:"ipMasq,omitempty"`
}
```

```go
// parse accepts everything that the commands can work with. DEL and GC must not
// fail over an option that only ADD uses.
func parse(stdin []byte) (*Conf, error) {
	conf := &Conf{}
	if err := json.Unmarshal(stdin, conf); err != nil {
		return nil, types.NewError(types.ErrDecodingFailure, "podlink: cannot read the configuration", err.Error())
	}
	if conf.IPAM.Type == "" {
		return nil, types.NewError(types.ErrInvalidNetworkConfig, "podlink: ipam.type is required", "")
	}
	return conf, nil
}
```

### Names that can be computed

```go
// networkPrefix is shared by the host interfaces of one network.
func networkPrefix(network string) string { return "pl" + short(network, 4) }

// HostIfName is the node's end of the pair. It can be computed from the
// attachment alone, so DEL and GC need no stored state to find it.
func HostIfName(network, containerID, ifName string) string {
	return networkPrefix(network) + short(containerID+"/"+ifName, 9)
}
```

A Linux interface name has at most 15 characters. Two letters mark our interfaces, four digits come from a hash of the network's name, and nine from a hash of the attachment. Nine hexadecimal digits are 36 bits, so with 250 pods on a node the chance that any two share a name is about 250² / 2 / 2³⁶, less than one in two million. If it ever happens, `ADD` fails with "already exists". It does not take over the other pod's interface.

The kernel can also store a free text with an interface, the *alias*. `podlink` writes the full attachment into it, for people and for a check in `GC`.

### ADD, step by step

```go
// Add must keep its result named: the deferred rollback looks at err, whichever return set it.
func Add(args *skel.CmdArgs) (err error) {
	conf, err := parse(args.StdinData)
	if err != nil {
		return err
	}
	if err := conf.validate(); err != nil {
		return err
	}
	pod, err := openPodNS(args.Netns)
	if err != nil {
		return err
	}
	defer pod.Close()
	hostName := HostIfName(conf.Name, args.ContainerID, args.IfName)
	if err := refuseExisting(pod, args.IfName, hostName); err != nil {
		return err
	}

	var undo rollback
	defer func() {
		if err != nil {
			err = undo.run(err)
		}
	}()

	undo.push("release the address", func() error { return ipamDel(conf, args.StdinData) })
	res, err := ipamAdd(conf, args.StdinData)
	if err != nil {
		return err
	}

	undo.push("delete the interface", func() error { return deleteLink(hostName) })
	if err := createPair(conf, args, pod, hostName); err != nil {
		return err
	}
	if err := configureHost(hostName, res); err != nil {
		return fmt.Errorf("podlink: node side: %w", err)
	}
	if err := pod.Do(func(ns.NetNS) error { return configurePod(args.IfName, res) }); err != nil {
		return fmt.Errorf("podlink: pod side: %w", err)
	}
	if err := describe(res, pod, args, hostName); err != nil {
		return err
	}
	if !conf.DNS.IsEmpty() {
		res.DNS = conf.DNS
	}
	return types.PrintResult(res, conf.CNIVersion)
}
```

Four decisions in it need an explanation.

**The result has a name, `err`.** The deferred function looks at that variable to decide if it must roll back. Go assigns every returned value to it, so no return can slip past, not even the last one: if standard output cannot be written, the runtime never learns of the address, and `ADD` must undo everything. The test sends standard output to a full device to prove it. The reference plugin `ptp` v1.10.0 shows how easily this goes wrong. Its `err` is a local variable, and one check has the form `if err := ip.EnableForward(...); err != nil`, which declares a *second* `err`. The deferred cleanup looks at the first one, which is still nil (derived from `plugins/main/ptp/ptp.go`).

**The undo step is registered before the action.** An action that reports failure may still have done half of its work. A delegated plugin that ran into a time limit is the usual case. This also follows the specification: "If, on `ADD`, a delegated plugin fails, the "upper" plugin should execute again with `DEL` before returning failure."

**`refuseExisting` runs before anything can be undone.** This is the trap in the sentence just quoted. Suppose the runtime repeats an `ADD` for a living pod. `host-local` refuses the second reservation. A plugin that follows the sentence to the letter now calls `DEL`, and that releases the address of the *first*, living attachment. The next pod gets the same address. I tested the sequence with the real `host-local`:

```text
failed to allocate for range 0: 10.77.0.2 has been allocated to a, duplicate allocation is not allowed
pod a still runs, and its address is free for the next pod
```

So the plugin must first find out if this attachment exists, and only then arm the rollback:

```go
// refuseExisting runs before anything can be rolled back. A repeated ADD must
// fail without touching what the first ADD built.
func refuseExisting(pod ns.NetNS, ifName, hostName string) error {
	exists := func(name string) error {
		_, err := netlinksafe.LinkByName(name)
		if err == nil {
			return fmt.Errorf("podlink: interface %s already exists", name)
		}
		if isGone(err) {
			return nil
		}
		return err
	}
	if err := exists(hostName); err != nil {
		return err
	}
	return pod.Do(func(ns.NetNS) error { return exists(ifName) })
}
```

**The namespace is checked before use.** If `CNI_NETNS` is wrong and points at the node's own namespace, a plugin would rename, address or delete interfaces of the node itself. Check this first, yourself, in every command that enters the namespace:

```go
func openPodNS(path string) (ns.NetNS, error) {
	pod, err := ns.GetNS(path)
	if err != nil {
		return nil, types.NewError(types.ErrInvalidEnvironmentVariables, "podlink: cannot open CNI_NETNS "+path, err.Error())
	}
	own, err := ns.GetCurrentNS()
	if err != nil {
		pod.Close()
		return nil, err
	}
	defer own.Close()
	same, err := sameNS(pod, own)
	if err == nil && same {
		err = types.NewError(types.ErrInvalidEnvironmentVariables, "podlink: CNI_NETNS is the node's own namespace", path)
	}
	if err != nil {
		pod.Close()
		return nil, err
	}
	return pod, nil
}
```

The call to the IPAM plugin is one line of the library, `DelegateAdd`. It searches the binary in `CNI_PATH` and passes on the environment and the whole configuration. The rest checks the answer:

```go
func ipamAdd(conf *Conf, stdin []byte) (*current.Result, error) {
	ctx, cancel := context.WithTimeout(context.Background(), ipamTimeout)
	defer cancel()
	r, err := invoke.DelegateAdd(ctx, conf.IPAM.Type, stdin, nil)
	if err != nil {
		return nil, err
	}
	res, err := current.NewResultFromResult(r)
	if err != nil {
		return nil, err
	}
	if len(res.IPs) == 0 {
		return nil, fmt.Errorf("podlink: IPAM plugin %s returned no address", conf.IPAM.Type)
	}
	for _, c := range res.IPs {
		if c.Gateway == nil {
			return nil, fmt.Errorf("podlink: IPAM plugin %s returned no gateway for %s", conf.IPAM.Type, c.Address.IP)
		}
	}
	return res, nil
}
```

The rollback itself is a list that runs backwards:

```go
// run returns the original error first. A failed undo is only logged and
// appended: the runtime will call DEL, which tries again.
func (r rollback) run(cause error) error {
	errs := []error{cause}
	for i := len(r) - 1; i >= 0; i-- {
		if err := r[i].do(); err != nil {
			fmt.Fprintf(os.Stderr, "podlink: rollback: %s: %v\n", r[i].name, err)
			errs = append(errs, fmt.Errorf("rollback: %s: %w", r[i].name, err))
			break // the earlier steps are not safe while this one is still in place
		}
	}
	if len(errs) == 1 {
		return cause
	}
	return errors.Join(errs...)
}
```

It keeps the first error in front, because that is the one that a person needs. A failed undo is added and not hidden. It also ends the rollback: if the interface cannot be deleted, its address stays reserved, and the `DEL` that follows tries both again.

### The two sides of the link

The pair is created directly between the two namespaces. The often copied way creates it in one namespace and moves one end, with a moment in between where a crash leaves a strangely named interface.

```go
func createPair(conf *Conf, args *skel.CmdArgs, pod ns.NetNS, hostName string) error {
	attrs := netlink.NewLinkAttrs()
	attrs.Name = hostName
	attrs.MTU = conf.MTU
	veth := netlink.NewVeth(attrs)
	veth.PeerName = args.IfName
	veth.PeerNamespace = netlink.NsFd(int(pod.Fd()))
	if err := netlink.LinkAdd(veth); err != nil {
		return fmt.Errorf("podlink: create %s and %s: %w", hostName, args.IfName, err)
	}
	// Only for people: "ip -d link" now says whose interface this is.
	return netlink.LinkSetAlias(veth, fmt.Sprintf("podlink %s %s %s", conf.Name, args.ContainerID, args.IfName))
}
```

The node side:

```go
func configureHost(name string, res *current.Result) error {
	link, err := netlinksafe.LinkByName(name)
	if err != nil {
		return err
	}
	// Strict reverse path filter: drop IPv4 packets whose source is not this pod's address.
	if err := os.WriteFile("/proc/sys/net/ipv4/conf/"+name+"/rp_filter", []byte("1"), 0o644); err != nil {
		return err
	}
	for _, c := range res.IPs {
		if c.Address.IP.To4() == nil {
			// The node cannot look for the pod's MAC address while its own link-local address is being checked.
			if err := os.WriteFile("/proc/sys/net/ipv6/conf/"+name+"/accept_dad", []byte("0"), 0o644); err != nil {
				return err
			}
		}
		if err := netlink.AddrAdd(link, address(c.Gateway)); err != nil {
			return fmt.Errorf("add gateway address %s: %w", c.Gateway, err)
		}
	}
	if err := netlink.LinkSetUp(link); err != nil {
		return err
	}
	for _, c := range res.IPs {
		// RouteAdd, not RouteReplace: if another interface owns this address, fail.
		r := &netlink.Route{LinkIndex: link.Attrs().Index, Dst: single(c.Address.IP), Scope: netlink.SCOPE_LINK}
		if err := netlink.RouteAdd(r); err != nil {
			return fmt.Errorf("add route to %s: %w", c.Address.IP, err)
		}
	}
	return ip.EnableForward(res.IPs)
}
```

| Line | Why |
|---|---|
| `rp_filter` = 1 | The kernel drops an IPv4 packet if the route back to its source does not lead to the same interface. A pod that uses another pod's address is stopped. In the test, a pod adds a foreign address to its own interface, and the kernel's counter `IPReversePathFilter` rises. There is no such switch for IPv6, which needs a firewall rule. [[12 - IP Forwarding and Route Lookup]] explains the mechanism |
| `accept_dad` = 0 | IPv6 checks for about a second whether an address is already used on the link. During that time the node could not reach the pod. My first version did not have this line, and the first two pings to a new pod were lost |
| `RouteAdd`, not `RouteReplace` | *Replace* would silently take the address away from another pod. *Add* fails, and the mistake is visible |
| `EnableForward` last | Without IP forwarding the node drops packets between pods. This is a setting of the whole node, so it is the one thing that `DEL` does not undo |

The addresses on both sides are single addresses, and IPv6 skips the check for duplicates:

```go
func single(a net.IP) *net.IPNet {
	if v4 := a.To4(); v4 != nil {
		return &net.IPNet{IP: v4, Mask: net.CIDRMask(32, 32)}
	}
	return &net.IPNet{IP: a, Mask: net.CIDRMask(128, 128)}
}
```

```go
// address skips duplicate address detection for IPv6: nobody else is on this link,
// and a tentative address would be unusable for the first second of the pod.
func address(a net.IP) *netlink.Addr {
	addr := &netlink.Addr{IPNet: single(a)}
	if a.To4() == nil {
		addr.Flags = unix.IFA_F_NODAD
	}
	return addr
}
```

The pod side runs inside `pod.Do`:

```go
func configurePod(name string, res *current.Result) error {
	link, err := netlinksafe.LinkByName(name)
	if err != nil {
		return err
	}
	for _, c := range res.IPs {
		if err := netlink.AddrAdd(link, address(c.Address.IP)); err != nil {
			return fmt.Errorf("add address %s: %w", c.Address.IP, err)
		}
	}
	if err := netlink.LinkSetUp(link); err != nil {
		return err
	}
	for _, c := range res.IPs {
		// The gateway is outside our /32, so the kernel must be told that it is on the link.
		r := &netlink.Route{LinkIndex: link.Attrs().Index, Dst: single(c.Gateway), Scope: netlink.SCOPE_LINK}
		if err := netlink.RouteAdd(r); err != nil {
			return fmt.Errorf("add route to gateway %s: %w", c.Gateway, err)
		}
	}
	for _, r := range res.Routes {
		if r.GW == nil {
			r.GW = gatewayFor(r.Dst.IP, res.IPs)
		}
		route := &netlink.Route{LinkIndex: link.Attrs().Index, Dst: &r.Dst, Gw: r.GW, MTU: r.MTU, AdvMSS: r.AdvMSS, Priority: r.Priority}
		if r.Table != nil {
			route.Table = *r.Table
		}
		if err := netlink.RouteAdd(route); err != nil {
			return fmt.Errorf("add route to %s via %s: %w", r.Dst.String(), r.GW, err)
		}
	}
	return nil
}
```

The routes come from the IPAM plugin. If a route has no gateway, `gatewayFor` takes the one of the same address family. At the end, `describe` reads back name, MAC address and MTU (the largest packet size on the link) from the kernel, so that the result says what is there and not what was intended.

> [!warning] Threads and namespaces
> A network namespace belongs to a *thread*, and Go moves goroutines between threads. The package `ns` locks the thread while your function runs in the other namespace. Two rules follow. Lock the main goroutine at the start (`runtime.LockOSThread` in `init`). And never start a goroutine inside `Do`: it can run on a thread that is still in the node's namespace.

### DEL

```go
// Del needs neither CNI_NETNS nor prevResult. Deleting the node's end of the
// pair removes the pod's end, the addresses and the routes with it.
func Del(args *skel.CmdArgs) error {
	conf, err := parse(args.StdinData)
	if err != nil {
		return err
	}
	// The interface goes first. An address must not be free while a route still leads to the old pod.
	if err := deleteLink(HostIfName(conf.Name, args.ContainerID, args.IfName)); err != nil {
		return fmt.Errorf("podlink: %w", err)
	}
	return ipamDel(conf, args.StdinData)
}
```

```go
func deleteLink(name string) error {
	link, err := netlinksafe.LinkByName(name)
	if err == nil {
		err = netlink.LinkDel(link)
	}
	if err == nil || isGone(err) {
		return nil
	}
	return fmt.Errorf("delete interface %s: %w", name, err)
}
```

```go
// isGone is also true for ENODEV: when the pod's namespace dies, the kernel
// removes the pair in the background and can be faster than we are.
func isGone(err error) bool {
	var missing netlink.LinkNotFoundError
	return errors.As(err, &missing) || errors.Is(err, unix.ENODEV)
}
```

It never opens the namespace. If one end of a pair is deleted, the kernel deletes the other end, with its addresses and routes. If the namespace died first, the pair is gone already, and "not there" is success.

The order is deliberate: **first the interface, then the address.** In the other order there is a moment when the address is free while the node still has a route to the old pod. A parallel `ADD` could receive it, and would then fail on the existing route.

> [!tip] Do not write "not found" into a DEL error
> `go-cni` v1.1.14 treats every `DEL` error that contains the text "not found" as success, and continues (derived from `Remove` in `cni.go`). That is meant kindly, for plugins that complain about missing things. The text "no such file or directory" has the same effect when the namespace is gone. If your error is real, such as a socket or a binary that is missing, choose other words, or the runtime will forget the pod while your resources stay. Go's own errors contain exactly these words: `executable file not found in $PATH` for a missing program, and `no such file or directory` for a missing socket. `nodeipam` therefore reports a missing socket in its own words.

The tests call `DEL` three times in each of these states, and expect success and an empty node: never added, namespace gone, `CNI_NETNS` not set, interface deleted by hand, and the reservation deleted by hand.

### Strict in ADD, tolerant in DEL

`ADD` rejects a configuration that it does not fully support. `podlink` does not implement `ipMasq` (address translation for traffic that leaves the cluster), so it says so, instead of ignoring the key:

```go
// validate is strict. A setting that we do not implement must not be ignored in silence.
func (c *Conf) validate() error {
	if c.IPMasq {
		return types.NewError(types.ErrUnsupportedField, "podlink: unsupported field ipMasq: true", "")
	}
	if c.MTU < 0 || c.MTU > 65535 {
		return types.NewError(types.ErrInvalidNetworkConfig, fmt.Sprintf("podlink: mtu %d is out of range", c.MTU), "")
	}
	if c.RawPrevResult != nil {
		return types.NewError(types.ErrInvalidNetworkConfig, "podlink: must be the first plugin in the list", "")
	}
	return nil
}
```

`DEL` and `GC` do not call `validate`. If an administrator makes a mistake in the file, new pods must fail, but pods that end must still be cleaned up. The first version of my chained plugin had this wrong. It could not read a broken list in `DEL`, `libcni` stops a `DEL` at the first plugin that fails, and so the main plugin never ran and the address leaked.

## Stage 4: CHECK, STATUS and GC

### CHECK

`CHECK` answers one question: is this attachment still as `ADD` left it? The expected state comes from `prevResult`, because later plugins may have changed things for good reasons. `podlink` finds its own interface in the result by name *and* sandbox, and compares.

```go
func checkPod(iface *current.Interface, ips []*current.IPConfig, routes []*types.Route) error {
	link, err := upLink(iface.Name)
	if err != nil {
		return err
	}
	if got := link.Attrs().HardwareAddr.String(); iface.Mac != "" && got != iface.Mac {
		return fmt.Errorf("interface %s has MAC %s, expected %s", iface.Name, got, iface.Mac)
	}
	for _, c := range ips {
		if err := hasAddress(link, c.Address.IP); err != nil {
			return err
		}
		if err := hasRoute(link, single(c.Gateway), nil); err != nil {
			return err
		}
	}
	for _, r := range routes {
		if err := hasRoute(link, &r.Dst, r.GW); err != nil {
			return err
		}
	}
	return nil
}
```

`hasAddress` and `hasRoute` list what the interface has and search for one entry. `checkHost` does the same on the node side, and `Check` calls the IPAM plugin first. The code looks for what must be there, and says nothing about what is there in addition. The tests break one thing at a time. Two of the messages:

```text
podlink: node side: route to 10.77.0.2/32 is missing on pl9afb49075c1f2
podlink: pod side: interface eth0 has MAC 02:00:00:00:00:09, expected 16:b8:62:98:bb:39
```

A runtime "may assume that a failed `CHECK` means the container is permanently in a misconfigured state". So do not fail for something that repairs itself in a second. And do not repair anything in `CHECK`: a check with side effects hides the fault that you want to find.

### STATUS

```go
// The runtime may ask every few seconds and may have no limit of its own.
const statusTimeout = 5 * time.Second

func Status(args *skel.CmdArgs) error {
	conf, err := parse(args.StdinData)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), statusTimeout)
	defer cancel()
	err = invoke.DelegateStatus(ctx, conf.IPAM.Type, args.StdinData, nil)
	if err == nil {
		return nil
	}
	var e *types.Error
	if errors.As(err, &e) && e.Code == types.ErrLimitedConnectivity {
		return e
	}
	return types.NewError(types.ErrPluginNotAvailable, "podlink: IPAM plugin "+conf.IPAM.Type+" is not available", err.Error())
}
```

`STATUS` must be passed on to the IPAM plugin. It also needs its own time limit. containerd calls it with a context that never ends (`go-cni`, `Status`), on each status request of the kubelet. A plugin that hangs there blocks the answer to the question whether this node works at all.

> [!danger] A failing STATUS can evict pods
> If `STATUS` fails, the runtime reports the network as not ready, the node becomes `NotReady`, and after about five minutes running pods are evicted, although their network works. The chain is described in [[01 - The Network Model and CNI]]. So decide carefully what counts as "not available". The specification names exhausted addresses as a reason. **Rule of thumb:** report a dead daemon, and make "no free address" an option that is off by default. In a cluster where nodes run full regularly, the pods that already run are worth more than the honest signal. To test it, fill a node in a test cluster and watch its conditions for ten minutes.

### GC

`GC` receives the list of attachments that are still valid. Everything else that belongs to this network is waste.

```go
// GC removes the interfaces of attachments that the runtime no longer lists,
// then lets the IPAM plugin do the same with its addresses.
func GC(args *skel.CmdArgs) error {
	conf, err := parse(args.StdinData)
	if err != nil {
		return err
	}
	// An empty list means "nothing is valid". A missing list means that we were not told.
	keys := map[string]json.RawMessage{}
	if err := json.Unmarshal(args.StdinData, &keys); err != nil {
		return err
	}
	if _, ok := keys["cni.dev/valid-attachments"]; !ok {
		return types.NewError(types.ErrInvalidNetworkConfig, "podlink: GC without cni.dev/valid-attachments", "")
	}

	valid := map[string]bool{}
	for _, a := range conf.ValidAttachments {
		valid[HostIfName(conf.Name, a.ContainerID, a.IfName)] = true
	}
	links, err := netlinksafe.LinkList()
	if err != nil {
		return err
	}
	var errs []error
	for _, link := range links {
		name := link.Attrs().Name
		if link.Type() != "veth" || !strings.HasPrefix(name, networkPrefix(conf.Name)) || valid[name] {
			continue
		}
		// The prefix is a short hash, so two networks could share it. The alias has the full name.
		if alias := link.Attrs().Alias; alias != "" && !strings.HasPrefix(alias, "podlink "+conf.Name+" ") {
			continue
		}
		if err := deleteLink(name); err != nil {
			errs = append(errs, err)
			continue
		}
		fmt.Fprintf(os.Stderr, "podlink: gc: deleted %s (%s)\n", name, link.Attrs().Alias)
	}
	// The call must be forwarded even after an error.
	ctx, cancel := context.WithTimeout(context.Background(), ipamTimeout)
	defer cancel()
	return errors.Join(append(errs, invoke.DelegateGC(ctx, conf.IPAM.Type, args.StdinData, nil))...)
}
```

The dangerous case is the *missing* list. An empty list means that no attachment is valid, and everything may go. A missing key means that the caller did not say. Go turns both into an empty slice. A plugin that does not look at the raw keys would delete the network of every running pod because of a mistake in its caller. `podlink` refuses with code 7. The case is real: `libcni` leaves the key out when its caller passes no arguments (derived from `GCNetworkList` in `libcni/api.go`).

`libcni` does more than forward the call. It first compares the list with its own cache, and sends a normal `DEL` for each cached attachment that is not valid. Only then does it send `GC`, and only if the configuration has version 1.1.0 or higher. So `GC` itself must find what the cache does not know: an `ADD` that was killed before the runtime wrote its cache entry.

The short prefix of the network could collide with another network of the same plugin. `GC` therefore also compares the alias, which has the full name. Deleting by pattern is always worth a second look.

The program itself is now only a table of functions:

```go
func main() {
	skel.PluginMainFuncs(skel.CNIFuncs{
		Add:    podlink.Add,
		Del:    podlink.Del,
		Check:  podlink.Check,
		Status: podlink.Status,
		GC:     podlink.GC,
	}, version.VersionsStartingFrom("0.4.0"), "CNI plugin podlink")
}
```

Not printed here are helpers that wrap one or two calls: `sameNS` (compares device and inode number of two namespaces), `ipamDel`, `gatewayFor`, `describe`, `hasAddress`, `hasRoute` and `checkHost`.

## A chained plugin

`podguard` stops pods from reaching certain addresses, for example the metadata service of a cloud (`169.254.169.254`), which can hand out credentials of the node. It creates no interface. It adds rules for the interface that the plugin before it made.

```go
func add(args *skel.CmdArgs) error {
	var c struct {
		types.PluginConf
		Deny []netip.Prefix `json:"deny"`
	}
	if err := decode(args.StdinData, &c); err != nil {
		return err
	}
	if err := version.ParsePrevResult(&c.PluginConf); err != nil {
		return types.NewError(types.ErrDecodingFailure, "podguard: cannot read prevResult", err.Error())
	}
	nft, err := table(args.StdinData)
	if err != nil {
		return err
	}
	if c.PrevResult == nil {
		return types.NewError(types.ErrInvalidNetworkConfig, "podguard: must be chained after a plugin that creates the interface", "")
	}
	host, err := hostInterface(args)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	// One transaction: either all of this is in the kernel, or nothing.
	tx := nft.NewTransaction()
	ruleset(tx, c.Deny)
	tx.Add(element(args.ContainerID, args.IfName, host))
	if err := nft.Run(ctx, tx); err != nil {
		return fmt.Errorf("podguard: %w", err)
	}
	return types.PrintResult(c.PrevResult, c.CNIVersion)
}
```

What makes it a good member of a chain:

- **It demands `prevResult`** in `ADD`, and prints it unchanged at the end. If it printed nothing, or only its own part, the runtime would not know the pod's address.
- **It keeps the pod's interface as the truth.** The specification does not define the order of `interfaces` in the result, so guessing "the first one is the node side" works only with one main plugin. `podguard` asks the kernel for the other end of `eth0` (code below).
- **It refuses what it cannot protect.** Behind a bridge, routed packets arrive from the bridge and not from the pod's interface, so its rule would match nothing. The first version accepted the `bridge` plugin and protected nothing, and only a test with packets showed it. Now it fails:

```text
plugin type="podguard" failed (add): podguard: vethfcef059d is a bridge port, only routed pods are supported
```

- **It works in one transaction.** nftables applies a whole file of changes or nothing, so a killed plugin leaves no half-written table.

```go
// hostInterface asks the kernel for the other end of the pod's interface.
// The order of prevResult.interfaces is not defined, so it cannot tell us.
func hostInterface(args *skel.CmdArgs) (string, error) {
	peer := 0
	if err := ns.WithNetNSPath(args.Netns, func(ns.NetNS) error {
		link, err := netlinksafe.LinkByName(args.IfName)
		if err != nil {
			return err
		}
		if link.Type() != "veth" {
			return fmt.Errorf("%s is a %s, not a veth", args.IfName, link.Type())
		}
		peer = link.Attrs().ParentIndex
		return nil
	}); err != nil {
		return "", fmt.Errorf("podguard: %w", err)
	}
	links, err := netlinksafe.LinkList()
	if err != nil {
		return "", err
	}
	for _, l := range links {
		if l.Attrs().Index != peer {
			continue
		}
		if l.Attrs().MasterIndex != 0 {
			// Routed packets of this pod would enter from the bridge, and our rule would never match.
			return "", fmt.Errorf("podguard: %s is a bridge port, only routed pods are supported", l.Attrs().Name)
		}
		return l.Attrs().Name, nil
	}
	return "", fmt.Errorf("podguard: no interface with index %d on the node", peer)
}
```

The rules are written again by each `ADD`:

```go
// ruleset is written again by every ADD, so a changed list or a deleted rule heals.
func ruleset(tx *knftables.Transaction, deny []netip.Prefix) {
	tx.Add(&knftables.Table{})
	tx.Add(&knftables.Set{Name: podSet, Type: "ifname"})
	tx.Add(&knftables.Set{Name: "deny4", Type: "ipv4_addr", Flags: []knftables.SetFlag{knftables.IntervalFlag}, AutoMerge: knftables.PtrTo(true)})
	tx.Add(&knftables.Set{Name: "deny6", Type: "ipv6_addr", Flags: []knftables.SetFlag{knftables.IntervalFlag}, AutoMerge: knftables.PtrTo(true)})
	tx.Flush(&knftables.Set{Name: "deny4"})
	tx.Flush(&knftables.Set{Name: "deny6"})
	for _, p := range deny {
		set := "deny4"
		if p.Addr().Is6() {
			set = "deny6"
		}
		tx.Add(&knftables.Element{Set: set, Key: []string{p.Masked().String()}})
	}
	tx.Add(&knftables.Chain{Name: "forward", Type: knftables.PtrTo(knftables.FilterType),
		Hook: knftables.PtrTo(knftables.ForwardHook), Priority: knftables.PtrTo(knftables.FilterPriority)})
	tx.Flush(&knftables.Chain{Name: "forward"})
	tx.Add(&knftables.Rule{Chain: "forward", Rule: "iifname @pods ip daddr @deny4 counter drop"})
	tx.Add(&knftables.Rule{Chain: "forward", Rule: "iifname @pods ip6 daddr @deny6 counter drop"})
}
```

This is what the kernel has after one pod and one refused ping:

```text
table inet podguard-testnet {
	set pods {
		type ifname
		elements = { "pl9afb49075c1f2" comment "a/eth0" }
	}

	set deny4 {
		type ipv4_addr
		flags interval
		auto-merge
		elements = { 192.0.2.10 }
	}

	set deny6 {
		type ipv6_addr
		flags interval
		auto-merge
		elements = { 2001:db8:bad::/48 }
	}

	chain forward {
		type filter hook forward priority filter; policy accept;
		iifname @pods ip daddr @deny4 counter packets 1 bytes 84 drop
		iifname @pods ip6 daddr @deny6 counter packets 0 bytes 0 drop
	}
}
```

One set holds the pods, and two rules hold the logic. The number of rules does not grow with the number of pods. `AutoMerge` lets the list contain a range and an address inside it. Without it, `nft` refuses the whole transaction with `conflicting intervals specified`, and no pod starts. The comment of each element carries the attachment, so `DEL` finds it without `prevResult`:

```go
// del finds its element by the comment, because prevResult may be missing.
func del(args *skel.CmdArgs) error {
	err := remove(args.StdinData, func(comment string) bool { return comment == args.ContainerID+"/"+args.IfName })
	if errors.Is(err, exec.ErrNotFound) {
		// Without nft, an element with the name of a dead interface may stay. An error would stop the whole chain.
		fmt.Fprintln(os.Stderr, "podguard: del:", err)
		return nil
	}
	return err
}
```

`DEL` succeeds even when the program `nft` is missing. In that state `ADD` fails, the runtime calls `DEL`, and an error here would keep `podlink` from releasing the address. What may stay behind is an element with the name of an interface that is gone, and `GC` finds it later.

There are three limits to know. The table belongs to the plugin alone and does not touch the rules of others, but a `drop` in any table is final. The hook is `forward`, so packets to the node itself are not covered. And `podguard` runs the program `nft`, which must be installed on the node.

## Address management

### What a pool needs

IPAM looks like a counter and is really a small database with one hard rule: **never give out an address that is still in use.** Giving out too few is a nuisance. Giving one out twice breaks two pods in a way that is very hard to see.

| Decision | Choice in `nodeipamd` | Why |
|---|---|---|
| Where do ranges come from? | One range for each address family from `spec.podCIDRs` of the node, plus named pools in a file | Each node owns its range, so allocation needs no agreement with other nodes |
| What is never given out? | Network address, broadcast address (IPv4), the gateway, and excluded blocks | Excluded blocks are for addresses that somebody set by hand |
| Which free address is next? | The one after the last one, around the range | A released address rests as long as possible. Old connections, DNS answers and ARP entries (address to MAC address) of the previous owner have time to die |
| What is the key? | Network, container ID, interface name | The same as in the specification, so that every command can find it |
| What is stored with it? | Namespace path, pod name and UID, time | Later somebody must judge whether the owner still lives |
| Where is the state? | One file on a tmpfs, a file system in memory, below `/run` | No pod survives a reboot, so no reservation should |
| A damaged state file | The daemon refuses to start | Starting empty would give the addresses of running pods to new ones |

The last two rows are often done differently. `host-local` keeps its files under `/var/lib/cni/networks` by default, which survives a reboot. Its own documentation shows a `dataDir` below `/run` as an example. After a hard power loss, a directory on disk still holds the addresses of all pods that ran before. They are released only if the runtime sends `DEL` for the old sandboxes or somebody calls `GC`.

The heart of the pool is one search:

```go
// find returns the first free address after cursor. It goes around once, so an
// address that was just released is used again as late as possible.
func (r *Range) find(cursor netip.Addr, used func(netip.Addr) bool) (netip.Addr, error) {
	first, end := r.Subnet.Addr().Next(), last(r.Subnet)
	if end.Is4() {
		end = end.Prev() // the broadcast address
	}
	start := first
	if cursor.IsValid() && !cursor.Less(first) && cursor.Less(end) {
		start = cursor.Next()
	}
	for a, wrapped := start, false; ; a = a.Next() {
		if !a.IsValid() || end.Less(a) {
			if wrapped {
				return netip.Addr{}, errFull
			}
			a, wrapped = first, true
		}
		if wrapped && !a.Less(start) {
			return netip.Addr{}, errFull
		}
		skip := false
		for _, x := range r.Exclude {
			if x.Contains(a) {
				a, skip = last(x), true // continue after the excluded block
				break
			}
		}
		if !skip && a != r.Gateway && !used(a) {
			return a, nil
		}
	}
}
```

### Three ways to get a lost address back

An address leaks when `ADD` reserved it and no `DEL` ever comes, or when `DEL` fails and nobody repeats it.

| Way | Who starts it | Finds | Limits |
|---|---|---|---|
| `DEL` again | The runtime, for sandboxes it knows | Failed or missed `DEL` | Not what the runtime itself forgot. containerd v2.4.4 also ignores a failed `DEL` when the `ADD` before it never succeeded (`sandbox_run.go`, `sandbox_stop.go`) |
| `GC` | The runtime, with the list of the living | Everything that is not in the list | Only if the runtime calls it. containerd's CRI code does not, in v2.4.4 |
| Look at the node | Your own daemon, on a timer | Reservations whose pod has left no trace | Needs a rule for "no trace" that is never wrong |

For the third way, `nodeipamd` stores the path of the namespace with each reservation. Its rule asks for two proofs of death, and for a minimum age:

```go
// alive says no only when both traces of the pod are gone: the runtime's namespace
// file and the node's end of the pair. Every doubt means yes. A young reservation
// may belong to an ADD that has not made the interface yet.
func alive(r *ipamd.Reservation) bool {
	if time.Since(r.Since) < *settle {
		return true
	}
	if _, err := os.Stat(r.NetNS); !errors.Is(err, os.ErrNotExist) {
		return true
	}
	_, err := netlinksafe.LinkByName(podlink.HostIfName(r.Network, r.ContainerID, r.IfName))
	var missing netlink.LinkNotFoundError
	return !errors.As(err, &missing)
}
```

Every other answer means "alive". An error is not a proof. The age (`-settle`, five minutes by default) protects an `ADD` that is still running. Between the reservation and the interface, the namespace file is the only trace of the pod. If the daemon looks for it in the wrong folder, the timer would release the address in that moment, and the next pod would get it too. In the test of the rule, the age is set to zero: a pod loses only its interface, and its address stays reserved, because the namespace file still exists. When the file disappears too, the address comes back within one round of the timer.

> [!warning] Do not guess from the API
> It is tempting to release every address whose pod is not in the API. But a pod can be deleted from the API with force while its containers still run on a node that lost contact. The kernel of the node knows better than the API server what runs on the node.

How large a range each node needs is calculated in [[01 - The Network Model and CNI]]. When ranges are too small, or when nodes use very different numbers of pods, products give out small blocks instead of one range for each node. Then allocation is a cluster-wide problem with a controller, custom resources and conflicts, and [[04 - Writing Controllers with controller-runtime]] is the place to begin.

## Plugin and daemon

### Where should the API call live?

A plugin often needs something from Kubernetes: an annotation that selects a pool, or the labels of the pod. containerd and CRI-O pass the pod's namespace, name and UID in `CNI_ARGS`. From there, two designs are possible.

| | The plugin calls the API server | A thin plugin asks a daemon on the node |
|---|---|---|
| Cost of one `ADD` | A new process, a new TLS connection, one or more requests | One local request. The data is already there |
| Many pods at once | Each pod is a new client for the API server, and all nodes start together after an outage | One watch for each node |
| API server unreachable | No pod starts | Pods start, as long as the cache has them |
| Credentials | A kubeconfig file on the disk of every node. Somebody must write and rotate it | The daemon's service account token, in memory |
| State between calls | Files and locks | Variables and one lock |
| Work that is not `ADD` or `DEL` | Impossible: no process | Routes to other nodes, policy, repair, metrics |
| What can fail | One thing | Two things, and the connection between them. **No pod starts while the daemon is down** |
| Update | Replace a file | Restart a pod. The binary changes rarely |

The last-but-one row is the price. The others are the reasons why Calico, Cilium and most cloud plugins have an agent on each node ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]). A plugin without a daemon is right when it needs nothing but its input, like `podguard`.

### The thin side

`nodeipam` is an IPAM plugin without any logic. It turns the call into a request over a Unix socket (a socket with a file name, for processes on one machine) and the answer into a result.

```go
// podArgs are the pairs that containerd and CRI-O put into CNI_ARGS.
type podArgs struct {
	types.CommonArgs
	K8S_POD_NAMESPACE types.UnmarshallableString
	K8S_POD_NAME      types.UnmarshallableString
	K8S_POD_UID       types.UnmarshallableString
}
```

```go
func add(args *skel.CmdArgs) error {
	c, key, err := load(args)
	if err != nil {
		return err
	}
	pod := podArgs{}
	pod.IgnoreUnknown = true
	if err := types.LoadArgs(args.Args, &pod); err != nil {
		return types.NewError(types.ErrInvalidEnvironmentVariables, "nodeipam: cannot read CNI_ARGS", err.Error())
	}
	req := ipamapi.AllocateRequest{Attachment: key, NetNS: args.Netns, Pod: ipamapi.Pod{
		Namespace: string(pod.K8S_POD_NAMESPACE), Name: string(pod.K8S_POD_NAME), UID: string(pod.K8S_POD_UID)}}
	var resp ipamapi.AllocateResponse
	if err := call(c, "/allocate", 20*time.Second, 10*time.Second, req, &resp); err != nil {
		return err
	}
	res := &current.Result{CNIVersion: current.ImplementedSpecVersion}
	for _, a := range resp.Addresses {
		bits, everything := 32, "0.0.0.0/0"
		if a.Gateway.Is6() {
			bits, everything = 128, "::/0"
		}
		gw := net.IP(a.Gateway.AsSlice())
		res.IPs = append(res.IPs, &current.IPConfig{Gateway: gw, Address: net.IPNet{
			IP: a.Address.Addr().AsSlice(), Mask: net.CIDRMask(a.Address.Bits(), bits)}})
		_, dst, _ := net.ParseCIDR(everything)
		res.Routes = append(res.Routes, &types.Route{Dst: *dst, GW: gw})
	}
	return types.PrintResult(res, c.CNIVersion)
}
```

`IgnoreUnknown` is important. The runtimes add new pairs to `CNI_ARGS` from time to time, and without this setting the parser fails on an unknown one. The CNI project's conventions call `CNI_ARGS` deprecated in favour of `args` in the configuration, but the pod's name still arrives only this way.

The client waits for a daemon that is just restarting, but it repeats only the *connection*:

```go
// dial repeats only the connection. A request that was sent is never sent twice.
func dial(ctx context.Context, socket string, wait time.Duration) (net.Conn, error) {
	deadline := time.Now().Add(wait)
	for {
		var d net.Dialer
		conn, err := d.DialContext(ctx, "unix", socket)
		if err == nil {
			return conn, nil
		}
		if time.Now().After(deadline) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, errors.Join(ctx.Err(), err)
		case <-time.After(100 * time.Millisecond):
		}
	}
}
```

A request that was sent may have been executed. Sending it again is safe only because `Allocate` is idempotent, and keeping both rules means that neither has to be perfect. The times fit into each other: 10 seconds for the connection, 20 for the request, 30 in `podlink` for the IPAM plugin, all below the limit of the runtime. If the inner limit were longer than the outer one, the caller would be killed first, and its rollback would never run.

### The daemon side

```go
// Allocate is idempotent: the same attachment gets the same addresses again.
// It is durable before it answers. canceled is asked under the lock, because
// the caller may have been killed while we were busy.
func (s *Store) Allocate(req ipamapi.AllocateRequest, pool string, canceled func() error) (*Reservation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := canceled(); err != nil {
		return nil, err
	}
	if r := s.byKey[req.Attachment]; r != nil {
		return r, nil
	}
	ranges, ok := s.pools[pool]
	if !ok {
		return nil, fmt.Errorf("pool %q does not exist", pool)
	}
	r := &Reservation{AllocateRequest: req, Pool: pool, Since: time.Now().UTC().Truncate(time.Second)}
	old := s.cursors[pool]
	next := make([]netip.Addr, len(ranges))
	copy(next, old)
	for i := range ranges {
		a, err := ranges[i].find(next[i], s.isUsed)
		if err != nil {
			return nil, fmt.Errorf("pool %s, subnet %s: %w", pool, ranges[i].Subnet, err)
		}
		next[i] = a
		r.Addresses = append(r.Addresses, ipamapi.Address{Address: netip.PrefixFrom(a, ranges[i].Subnet.Bits()), Gateway: ranges[i].Gateway})
	}
	s.insert(r)
	s.cursors[pool] = next
	if err := s.save(); err != nil {
		s.drop(r)
		s.cursors[pool] = old
		return nil, err
	}
	return r, nil
}
```

- **The same attachment gets the same address.** If the answer was lost, the next attempt does not take a second one.
- **The state is on disk before the answer leaves.** Otherwise a crash after the answer would forget a living pod.
- **A caller who is gone gets nothing.** `canceled` is the context of the HTTP request, which ends when the plugin dies. It is checked under the lock, after the waiting. A small gap remains between this check and the answer. `DEL`, `GC` or the timer closes it.
- **One daemon only.** A file lock stops a second copy, for example during an update.

The state file is replaced with a rename, so it is never half written:

```go
// save replaces the file in one step, so a reader sees the old or the new state.
// There is no fsync: the folder is meant to be on a tmpfs, because no reservation survives a reboot.
func (s *Store) save() error {
	st := state{Reservations: slices.Collect(maps.Values(s.byKey)), Cursors: s.cursors}
	data, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if err := os.WriteFile(s.path+".tmp", data, 0o600); err != nil {
		return err
	}
	return os.Rename(s.path+".tmp", s.path)
}
```

This is the log of a test in which the runtime names only the living, and in which two pods then vanish without a `DEL` (time stamps and one repeated part cut):

```text
allocated container=keep pod=shop/keep addresses="[{Address:10.77.0.2/24 Gateway:10.77.0.1}]"
allocated container=gc pod=shop/gc addresses="[{Address:10.77.0.3/24 Gateway:10.77.0.1}]"
allocated container=crash pod=shop/crash addresses="[{Address:10.77.0.4/24 Gateway:10.77.0.1}]"
allocated container=linkless pod=shop/linkless addresses="[{Address:10.77.0.5/24 Gateway:10.77.0.1}]"
released why=gc container=gc pod=shop/gc addresses="[{Address:10.77.0.3/24 Gateway:10.77.0.1}]"
released why=recover container=linkless pod=shop/linkless addresses="[{Address:10.77.0.5/24 Gateway:10.77.0.1}]"
released why=recover container=crash pod=shop/crash addresses="[{Address:10.77.0.4/24 Gateway:10.77.0.1}]"
```

### Asking the API for one pod

The daemon watches only the pods of its own node. It still has to handle a race: the kubelet starts a pod as soon as *it* knows it, and the daemon's watch may be a moment behind.

```go
// PoolFor returns the pool of exactly this pod, not of an older one with the same name.
func (l *Lookup) PoolFor(ctx context.Context, want ipamapi.Pod) (string, error) {
	pod, err := l.pods.Pods(want.Namespace).Get(want.Name)
	if err != nil || !same(pod, want) {
		// The kubelet can be faster than our watch, so ask the API server once.
		if pod, err = l.client.CoreV1().Pods(want.Namespace).Get(ctx, want.Name, metav1.GetOptions{}); err != nil {
			return "", err
		}
		if !same(pod, want) {
			return "", fmt.Errorf("the API has UID %s, the runtime asks for %s", pod.UID, want.UID)
		}
	}
	if pool := pod.Annotations[PoolAnnotation]; pool != "" {
		return pool, nil
	}
	return ipamd.DefaultPool, nil
}
```

```go
// same also accepts the mirror of a static pod. The mirror has its own UID, and
// carries the UID that the runtime knows in an annotation.
func same(pod *corev1.Pod, want ipamapi.Pod) bool {
	return want.UID == "" || string(pod.UID) == want.UID || pod.Annotations[corev1.MirrorPodAnnotationKey] == want.UID
}
```

The UID comparison prevents a quiet mistake. A StatefulSet reuses pod names, and an old cache entry with the same name could have other annotations. Static pods are the exception: the kubelet knows them by a UID from their file, and the API shows a *mirror pod* with another UID. The first UID is in the annotation `kubernetes.io/config.mirror` (derived from `pkg/kubelet/config/common.go` and `pkg/kubelet/pod/mirror_client.go`).

A deeper treatment of caches and watches is in [[02 - Programming Against the API - client-go and Friends]].

> [!danger] The socket is a way into the node
> Whoever can write to the socket can reserve all addresses or release those of living pods. The daemon creates the folder with mode 0700 and the socket with 0600, so only root on the node can use it. Do not mount it into other pods.

## Installing from a DaemonSet

### The order that never lies

containerd and CRI-O watch the configuration folder. **The moment a valid configuration appears, the runtime can report the network as ready, and pods start.** So the configuration is not a setting. It is the signal "ready", and it must be written last:

1. All binaries, also the delegated and the chained ones.
2. The daemon listens on its socket.
3. The configuration.

`go-cni` v1.1.14 loads a configuration without looking for the binaries. If the file comes first, containerd reports a ready network, and each pod fails with `failed to find plugin`. CRI-O v1.37.5 checks the version of every binary while loading, and skips a configuration whose plugins are missing. The right order works for both.

The installer uses the library's own check before it writes the file:

```go
// Config installs the network configuration, but only if the runtime could use it now:
// it parses, every plugin in it exists, and every plugin speaks its version.
func Config(ctx context.Context, src, dst, binDir, cacheDir string) error {
	list, err := libcni.ConfListFromFile(src)
	if err != nil {
		return err
	}
	cni := libcni.NewCNIConfigWithCacheDir([]string{binDir}, cacheDir, nil)
	if _, err := cni.ValidateNetworkList(ctx, list); err != nil {
		return fmt.Errorf("the network %s cannot work yet: %w", list.Name, err)
	}
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	return Replace(dst, f, 0o644)
}
```

### Replacing a file under a running system

```go
// Replace writes the new content next to dst and renames it. The rename is one step for
// every reader. A process that runs the old binary keeps the old file.
func Replace(dst string, src io.Reader, mode os.FileMode) error {
	// The name does not end in .conf, .conflist or .json, so no runtime loads it.
	tmp, err := os.CreateTemp(filepath.Dir(dst), "."+filepath.Base(dst)+".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if _, err := io.Copy(tmp, src); err != nil {
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), dst)
}
```

| Copying over the old file | Writing a new one and renaming it |
|---|---|
| A runtime can start a half-written binary | It starts the old one or the new one |
| Fails with `text file busy` while the plugin runs | Works. The running process keeps the old file |
| A crash in the middle leaves garbage | It leaves the old file and a temporary one |
| A half-written configuration is read. containerd forgets the old one first, so also `DEL` fails until the next load | The runtime sees whole files only |

Two details are easy to get wrong:

- **The temporary file must be in the same folder.** A rename across file systems is not possible. There is a second reason with containerd v2.4.4: its watcher ignores `Create` events, and a file that arrives *from another folder* causes only a `Create`. The new configuration would then wait for the next event or a restart. A rename *inside* the folder also causes a `Rename` event for the old name, and containerd reloads. I tested both cases with the watcher library that containerd uses.
- **Its name must not end in `.conf`, `.conflist` or `.json`,** or the runtime reads it too early.

Do not trust the retry in `libcni` for busy binaries. It is there: up to six attempts, one second apart. But it starts the same Go command object again, and Go 1.27.4 forbids that. In my test the binary was free again after 0.3 seconds, and the call still failed after one second:

```text
after 1s: netplugin failed with no error message: exec: already started
```

Which runtime builds are affected depends on the Go version they were built with, and I did not check that. With a rename the question does not come up.

### The manifests

The access rights are small. The daemon reads pods and its node, and writes nothing to the API:

```yaml
kind: ClusterRole
metadata:
  name: podnet-node
rules:
  - apiGroups: [""]
    resources: [pods]
    verbs: [get, list, watch]
  - apiGroups: [""]
    resources: [nodes]
    verbs: [get]
```

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: podnet-node
  namespace: podnet-system
spec:
  selector:
    matchLabels:
      app: podnet-node
  minReadySeconds: 10
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 1
  template:
    metadata:
      labels:
        app: podnet-node
    spec:
      # Without hostNetwork this pod would wait for the network that it installs.
      hostNetwork: true
      nodeSelector:
        kubernetes.io/os: linux
      tolerations:
        - operator: Exists
      priorityClassName: system-node-critical
      serviceAccountName: podnet-node
      terminationGracePeriodSeconds: 10
      initContainers:
        # Step 1: all binaries.
```

The two containers and the folders of the node:

```yaml
      initContainers:
        # Step 1: all binaries.
        - name: install
          image: registry.example.com/podnet:1.0.0
          command: [/podnet-install, -from=/plugins, -to=/host/opt/cni/bin]
          securityContext:
            runAsUser: 0
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: [ALL]
          volumeMounts:
            - name: bin
              mountPath: /host/opt/cni/bin
```

```yaml
      containers:
        # Step 2: the daemon listens. Step 3: it writes the configuration.
        - name: nodeipamd
          image: registry.example.com/podnet:1.0.0
          command:
            - /nodeipamd
            - -node=$(NODE_NAME)
            - -conf-from=/config/10-podnet.conflist
            - -conf-to=/host/etc/cni/net.d/10-podnet.conflist
            - -bin=/host/opt/cni/bin
          env:
            - name: NODE_NAME
              valueFrom:
                fieldRef:
                  fieldPath: spec.nodeName
          resources:
            requests:
              cpu: 20m
              memory: 50Mi
          securityContext:
            runAsUser: 0
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: [ALL]
          volumeMounts:
            - name: config
              mountPath: /config
            - name: bin
              mountPath: /host/opt/cni/bin
              readOnly: true
            - name: net-d
              mountPath: /host/etc/cni/net.d
            - name: run
              mountPath: /run/podnet
            - name: netns
              mountPath: /var/run/netns
```

```yaml
      volumes:
        - name: config
          configMap:
            name: podnet
        - name: bin
          hostPath:
            path: /opt/cni/bin
```

The remaining volumes follow the same pattern: `/etc/cni/net.d`, `/run/podnet` and `/var/run/netns`.

| Field | Why |
|---|---|
| `hostNetwork: true` | The pod must start before there is a pod network |
| `tolerations: Exists` | A new node has the taint `node.kubernetes.io/not-ready`, and it stays until this pod has done its work. Without the toleration, both would wait for each other |
| `priorityClassName: system-node-critical` | If a full node evicts this pod, no pod can start there |
| `minReadySeconds: 10` and `maxUnavailable: 1` | The daemon exits when it cannot install its configuration. The update then stops at the first node instead of breaking all of them. For a large cluster, use a percentage |
| No `maxSurge` | Two daemons cannot share the state and the socket. The default is 0 |
| `capabilities: drop: [ALL]` | The daemon only reads interfaces and writes files that belong to root. The plugins do the privileged work, but the *runtime* starts them, with its own rights. Many products need far more here |
| `/run/podnet` at the same path | The configuration names this path, and the plugin runs on the node |
| `/var/run/netns`, read only | For the rule about living pods. This is containerd's default folder. Check yours. If it is wrong, the daemon has only the interface and the age of the reservation as proof |
| Namespace with the label `enforce: privileged` | `hostNetwork` and `hostPath` are forbidden in the stricter levels of [[06 - Pod Security - Security Contexts and Pod Security Standards]] |

Keep the write access to `/opt/cni/bin` in the init container only. Whoever can write there runs code as root on the node.

> [!info] The first connection to the API server
> The daemon uses the address of the Service `kubernetes`. That works only if kube-proxy or its replacement already runs on the node. If your plugin replaces kube-proxy, give the daemon a direct address of the API server. [[01 - Bootstrapping a Cluster by Hand]] shows the order of a first start.

### Update, removal and node images

| Event | Running pods | New pods | Pods that end |
|---|---|---|---|
| The daemon restarts | Not affected. Their network is in the kernel | `ADD` waits up to 10 seconds, then fails with code 11. The kubelet tries again | `DEL` waits too, then fails and is repeated |
| The daemon stays down | Not affected at first | Fail. `STATUS` fails, so the node becomes `NotReady` | Stay in `Terminating`, because `DEL` fails |
| The node is `NotReady` for five minutes | Evicted | Go elsewhere | |
| The DaemonSet is deleted | As in the two rows above | The files stay on the node, and point at a daemon that is gone | As above |
| The configuration is deleted by hand | Not affected at first | The runtime reports that CNI is not initialized | `DEL` fails in containerd, because it has no configuration any more |
| The node image is replaced | Moved with the node | The DaemonSet installs everything again | |

Two conclusions follow. **Do not delete the configuration when the daemon's pod ends.** It is tempting to do this in a `preStop` hook. But the same hook runs on each update, and it would make every node `NotReady` for a moment, and take away the runtime's way to clean up. And **removal is a procedure, not a `delete`.** Drain the node so that no pod uses the network, remove the configuration, then the binaries, then the leftovers such as the `podguard` table, or simply replace the node.

## Policy is another program

A frequent question is where a CNI plugin implements NetworkPolicy. The answer is that it does not. The word does not appear in the CNI operations, and the reason is the lifecycle:

- `ADD` runs once. A policy changes at any time, and its meaning changes when *other* pods start, stop or change their labels.
- A plugin sees one pod. A policy speaks about all pods that match a selector, in all namespaces.
- A policy must hold after a restart of whatever enforces it.

So policy needs a daemon that watches pods, namespaces and policies, and programs the kernel. It is normally the same agent that serves the plugin, and that is practical for one reason. The Kubernetes documentation demands: "Implementations of NetworkPolicy must ensure that filtering is effective throughout the Pod lifecycle, even from the very first instant that any container in that Pod is started." `ADD` is the only moment at which somebody can hold the pod back. A plugin with an agent lets `ADD` return only after the rules for this pod are in place.

If your plugin has no policy support, say so clearly in its documentation. The API server accepts the objects anyway: "Creating a NetworkPolicy resource without a controller that implements it will have no effect." The alternative is a separate policy engine beside your plugin. It works if your design keeps what such engines expect, usually one interface for each pod on the node and packets that pass the `forward` hook. [[10 - Network Policies]] has the semantics and the engines.

`podguard` is not a policy engine. Its list is the same for every pod and changes only when a pod starts.

## Versions and compatibility

| Version | Who decides | Where you see it |
|---|---|---|
| Specification version | The author of the configuration, `cniVersion` | In each call and each result |
| Versions a plugin supports | You, `version.VersionsStartingFrom("0.4.0")` | The answer to `VERSION` |
| Library version | Your `go.mod` | Nowhere at run time |
| Kubernetes version | | Nowhere. CNI does not know Kubernetes |

- **Kubernetes demands little.** The Network Plugins page asks for a plugin that is compatible with version 0.4.0 of the specification or later, and recommends 1.0.0.
- **Answer in the version you were asked in.** `types.PrintResult(res, conf.CNIVersion)` converts the result. Never print your internal type directly. The tests run `podlink` with 0.4.0, 1.0.0 and 1.1.0.
- **`STATUS` and `GC` need 1.1.0 in the configuration.** With 1.0.0 `libcni` calls neither. Raising the number is therefore a change in behaviour: a problem in your daemon can now make nodes `NotReady`. Do it as its own step, after you have tested a failing `STATUS`.
- **All plugins in a list must support its version,** also the delegated ones. The error is code 1, `incompatible CNI versions`.
- **State outlives versions.** After an update, `DEL` for old pods runs with the new binary. Test the pair "`ADD` with the old one, `DEL` with the new one" before each release.

## Testing without root and without a cluster

### A private world

An ordinary user on Linux can create a **user namespace** and is root inside it. A network namespace created there belongs to that root, who may create interfaces, routes and firewall rules in it, and nothing outside. Some distributions forbid this for ordinary users. Then run the tests in a virtual machine, and not as root on your workstation.

The test program starts itself a second time in new namespaces:

```go
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:  unix.CLONE_NEWUSER | unix.CLONE_NEWNET | unix.CLONE_NEWNS | unix.CLONE_NEWPID,
		UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
		GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
		Pdeathsig:   syscall.SIGKILL,
	}
```

Before anything else, the second process proves that it is not on the machine's own network, and stops if it is:

```go
// MustBeIsolated stops the process unless it has its own network and user namespace.
func MustBeIsolated() {
	own, err := os.Readlink("/proc/thread-self/ns/net")
	if err != nil {
		fatal(err)
	}
	if parent := os.Getenv(envParent); parent == "" || own == parent {
		fatal(errors.New("lab: this is the machine's own network namespace"))
	}
	ids, err := os.ReadFile("/proc/self/uid_map")
	if err != nil {
		fatal(err)
	}
	if f := strings.Fields(string(ids)); len(f) != 3 || f[2] != "1" {
		fatal(fmt.Errorf("lab: this is not a private user namespace: %q", ids))
	}
}
```

Then it puts empty file systems over the folders where a real node keeps its CNI files. A forgotten default path can then do no harm:

```go
	for _, dir := range []string{"/run", "/var/lib", "/opt", "/etc/cni", "/var/snap"} {
		if err := unix.Mount("lab", dir, "tmpfs", 0, "size=16m"); err != nil && !errors.Is(err, unix.ENOENT) {
			return fmt.Errorf("lab: hide %s: %w", dir, err)
		}
	}
```

> [!danger] Default paths write to the real node
> `libcni` keeps its cache in `/var/lib/cni`, and `host-local` its reservations in `/var/lib/cni/networks`. On a machine that is itself a node, a careless test writes there. Set both explicitly: `NewCNIConfigWithCacheDir` for the library and `dataDir` for `host-local`. The helper `testutils.NewNS` of the plugins repository creates its namespaces below `/var/run/netns`, so the lab here makes its own files.

### What to test

| Test | What it proves | Result here |
|---|---|---|
| Packets | TCP between two pods, from the node to a pod and back, IPv4 and IPv6. The server also checks the source address | No address translation on the way. The time to live falls from 64 to 63, so the packet was routed once |
| Failure at each step | The rollback table: IPAM fails, its binary is missing, no gateway, the MTU is refused, the address is used, a route is impossible, the output is full | Seven cases, nothing left |
| Repeated `ADD` | The first attachment survives | Three refusals, and the ping still works |
| Repeated `DEL` | See above | Five states, three calls each |
| Killed `ADD` | A `SIGKILL` between the reservation and its use, then 60 at random moments | See below |
| Parallel `ADD` | 60 at once, all addresses different, all reachable | 60 `ADD`s in 158 ms, 60 `DEL`s in 161 ms, nothing left |
| Full range | A `/29` holds five pods. The sixth fails cleanly and works after one `DEL` | Pass |
| Through `libcni` | Versions, chains, cache, `GC` | Pass |

The kill test needs one trick to be exact and not lucky. A small IPAM plugin for tests calls the real one and then kills its parent:

```go
	case "kill-caller":
		// The address is reserved. Now the main plugin dies before it hears of it.
		return syscall.Kill(os.Getppid(), syscall.SIGKILL)
```

The address is now reserved, and the plugin died before it heard of it. No rollback can run. The test repairs one such case with `DEL` and one with `GC`. Then it kills 60 more at random:

```text
ADD: signal: killed:  addresses [10.77.0.2], repaired by DEL
ADD: signal: killed:  addresses [10.77.0.3], repaired by GC
60 ADDs: 40 killed in time, 25 of them had left something, DEL removed all of it
```

> [!info] A child can outlive its parent
> When the runtime kills your plugin, the IPAM plugin that you started may still run, and may reserve the address *after* your death. In this test, `DEL` came 20 milliseconds after the kill. If a real `DEL` comes even faster, it can overtake the reservation. This is one more reason to have `GC` or a timer in addition to `DEL`.

### What remains for a real node

Tests like these say nothing about SELinux or AppArmor rules for the plugin, about the firewall that is already on the node, about the environment that the runtime passes on, or about other nodes. Use a throwaway virtual machine for those. The conformance tests for networking are the next step. [[06 - Testing and Debugging Controllers]] covers tests of the daemon's API side.

## Worked examples

> [!info] How these were built
> Examples 1 and 2 follow the code and the tested sequences of this chapter. Example 3 is arithmetic from the settings shown. None of them was observed on a cluster.

### Example 1: an ADD dies, and the pod still starts

1. The kubelet asks for a sandbox for `web-0` in `shop`. containerd creates the namespace and calls `podlink ADD` with container ID `c1`.
2. `podlink` finds neither `eth0` nor its computed interface. It arms the rollback and calls `nodeipam`.
3. `nodeipamd` reserves `10.77.0.2` for (`podnet`, `c1`, `eth0`), writes the state, and answers.
4. The machine is overloaded, the runtime's time limit ends, and it kills `podlink`. No rollback runs.
5. containerd calls `DEL` for `c1`. `podguard` finds no element. `podlink` finds no interface. `nodeipamd` releases `10.77.0.2`.
6. The kubelet tries again. The new sandbox is `c2`. The pool's cursor stands on `.2`, so `c2` gets `10.77.0.3`.

If containerd itself had died in step 4, no `DEL` would come at that moment. As long as the namespace file exists, the timer in the daemon does not touch the address. When somebody removes the unfinished sandbox, `DEL` releases it, or the timer does once the reservation is five minutes old. In the worst case the address stays reserved until the next reboot. That is one lost address, and never one that is given out twice.

### Example 2: one wrong character in the configuration

An administrator changes `deny` to the text `"everything"`, and the DaemonSet installs the file on all nodes. The installer does not stop it. The JSON is valid, and the binaries exist.

1. The runtime loads the new file. `STATUS` passes, because no plugin reads `deny` there.
2. A new pod: `podlink` succeeds, and `podguard` fails with code 6 and `cannot unmarshal string`. The runtime calls `DEL` for both.
3. `podguard` does not read `deny` in `DEL`, so it succeeds. `podlink` runs and releases the address.
4. The pod stays in `ContainerCreating`, and its event has the error text. Pods that end are cleaned up normally.

If `DEL` had read the list as well, step 3 would stop at `podguard`, and each attempt would leak one address. One improvement remains: let `STATUS` of `podguard` read the list, and the mistake would be visible as a node condition. But then a wrong file could evict pods on all nodes. Better, let the installer validate the content before it writes the file.

### Example 3: how long may the daemon be away?

The client waits 10 seconds for the connection. A pod that starts while the daemon restarts in 3 seconds is 3 seconds late, and nobody sees an error.

An update that pulls a new image takes longer, say 40 seconds. `ADD` fails after 10 seconds, and the kubelet repeats it. In the same time, `STATUS` fails after 3 seconds of waiting, and the node becomes `NotReady`, probably within the first 20 seconds. It is `Ready` again soon after the new daemon listens. The default toleration for `not-ready` is 300 seconds, so nothing is evicted. The margin is 300 - 40 = 260 seconds. With an image registry that is down, it is gone in five minutes. **So pull the new image before the old pod stops**, for example with a separate DaemonSet that only pulls it.

## Good practice

**Documented**

- Forward `CHECK`, `STATUS`, `GC` and `DEL` to delegated plugins (CNI specification, sections 2 and 4).
- Support specification version 0.4.0 or later, better 1.0.0 (Kubernetes, Network Plugins).
- Isolate a pod before its first container starts, if you support NetworkPolicy (Kubernetes, Network Policies).

**Rule of thumb**

- *Compute names, do not store them.* It removes a whole class of leaks. Test: delete all state files, then call `DEL`.
- *Register the undo before the action.* A failed action may be half done. Test: kill the plugin at random moments and count what is left.
- *Write the configuration last, and keep it when the daemon stops.* Test: restart the daemon while pods start and stop.
- *Give every wait a limit, and let the inner one end first.* Test: stop the daemon with `SIGSTOP`, so that it accepts connections and never answers.
- *Log one line for each allocation and release, with container ID, pod and address.* You will search for an address months later. Test: pick a random address and find its history.
- *Do not change the network's name.* State on disk and in the kernel is filed under it. If you must, drain each node first.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `failed to find plugin "x" in path` | The configuration arrived before the binary, or the wrong `CNI_PATH` | Install in the right order. Check the runtime's binary folder |
| `exec format error` | A binary for another processor architecture | Build an image for each architecture |
| `no such file or directory` for a binary that exists | It was linked against a C library that the node does not have | Build with `CGO_ENABLED=0` |
| Pods start, and the runtime cannot read the result | Something else was printed to standard output | Log to standard error only |
| `incompatible CNI versions` | One plugin of the list is older than `cniVersion` | Update it, or lower the version |
| `interface … already exists` in `ADD` | An `ADD` without the `DEL` between, or a leftover | Find out who skipped `DEL`. Do not "fix" it by deleting |
| `file exists` when the route is added | Another interface has this address: a leak, or two IPAM states | Compare the routes with the reservations |
| `no IP addresses available` with few pods | Leaked addresses | Compare the reservations with the living sandboxes. Then `GC` or the timer |
| Two pods with one address | A lost or copied state, two daemons, or a `DEL` that hit a living pod | Lock the state. Never start with a damaged file |
| Pods hang in `Terminating` | `DEL` fails: the daemon is gone, or a namespace is demanded | Make `DEL` tolerant. Start the daemon |
| Node `NotReady` soon after an update to `cniVersion` 1.1.0 | `STATUS` is called for the first time, and fails | Read its message, then fix the cause |
| All pods of a node lose the network after a runtime restart | `GC` without a list was understood as "nothing is valid" | Refuse a missing list |
| Pods reach each other, but not other nodes | Routes between nodes are not the plugin's work | A routing daemon, or the cloud's route table |
| Large packets disappear | The MTU does not include the encapsulation | [[05 - Troubleshooting Cluster Networking]] |
| The first IPv6 packets of a pod are lost | Duplicate address detection | `nodad` for the address, `accept_dad` = 0 on the node side |

## Debugging

### From the outside in

1. **Events of the pod.** `FailedCreatePodSandBox` carries the plugin's message. The plugin's `type` in the text shows which one failed.
2. **The runtime's log on the node.** It has the plugin's standard error.
3. **The configuration in use.** List the folder in lexical order. The first file wins.
4. **The kernel.** Compare what should be there with what is there:

```text
ip -d link show type veth        # interfaces, with the alias of podlink
ip route                         # one /32 for each pod
nft list table inet podguard-podnet
nsenter --net=<path of the namespace> ip address
```

5. **The plugin alone.** Take the configuration of one plugin from the list, add `name` and `cniVersion`, and call the binary in a private namespace as `byhand.sh` does. Do not call it by hand on a living node with the ID of a real pod.

### Record what the runtime sends

When the input itself is in doubt, put a wrapper script in place of the binary on a test node. It writes the variables that begin with `CNI_` and the standard input to a file with a name of its own for each call, then starts the real plugin with the same input. The result must go to standard output unchanged. Remove it afterwards: the files contain names of pods and possibly secrets from the configuration.

### Where the docs and the code differ

| Topic | The docs say | The code does | What it means |
|---|---|---|---|
| Where errors go | The specification's overview: errors on standard error. Its sections on `STATUS` and on result types: standard output | `libcni` v1.3.1 reads the error from standard output (`pkg/invoke/raw_exec.go`) | Use standard output |
| List of operations | "CNI defines 5 operations: `ADD`, `DEL`, `CHECK`, `GC`, and `VERSION`" | `STATUS` has its own section in the same document, and `libcni` calls it | There are six |
| `CNI_PATH` | Optional for `ADD`, `DEL`, `CHECK` and `STATUS` (specification) | `pkg/skel/skel.go` demands it | Set it in tests |
| Error codes | The table ends at 51, and 8 and 999 are not in it | `pkg/types/types.go` has both | Do not be surprised in logs |
| `cniVersion` in errors | A key of the error object (specification) | The library's error type has no such field | Parsers must not depend on it |
| Name of the list for `GC` | `cni.dev/valid-attachments` | `libcni` sends `cni.dev/attachments` as well, for an earlier mistake in the specification (comment in `libcni/api.go`) | Read the first name |
| Forwarding `GC` | "Plugins MUST" (specification) | `ptp` and `bridge` v1.10.0 do not | With them, `GC` does not reach `host-local` |
| Busy binaries | `libcni` comments promise a retry | With Go 1.27.4 the second attempt fails with `exec: already started` (tested) | Rename, never copy over |

## Checklist

- [ ] `ADD` refuses an existing attachment *before* anything can be rolled back.
- [ ] Each step registers its undo first. The returned error is a named result.
- [ ] A failure to print the result is a failure of `ADD`.
- [ ] `DEL` works three times in a row, without `CNI_NETNS`, without `prevResult` and without state.
- [ ] `DEL` and `GC` do not validate options that only `ADD` uses.
- [ ] No `DEL` error contains "not found" or "no such file or directory".
- [ ] A timer that looks for leaks leaves young reservations alone.
- [ ] The plugin checks that `CNI_NETNS` is not the node's own namespace.
- [ ] `GC` refuses a missing list and accepts an empty one.
- [ ] `CHECK`, `STATUS`, `GC` and `DEL` reach the IPAM plugin.
- [ ] `STATUS` has a time limit, and somebody decided what it reports when addresses run out.
- [ ] A chained plugin prints `prevResult`, and fails when it cannot do its work.
- [ ] Unsupported settings are an error with code 2.
- [ ] The state is locked, replaced with a rename, and gone after a reboot.
- [ ] Binaries are static, installed by rename, and complete before the configuration is written.
- [ ] The tests kill the plugin, run it in parallel, fill the range, and send packets.
- [ ] No test uses a default path.

## Try it yourself

Use a throwaway cluster on virtual machines that you can delete, or only the private namespaces from the section on testing.

1. Remove the line with `accept_dad` from `podlink` and measure how long a new pod is unreachable over IPv6. Does IPv4 change?
2. Give `podlink` address translation for traffic that leaves the pod range. Which commands must change, and which of the tests must learn something new?
3. Change the scheme of the interface names, then delete pods that were created with the old one. What is left on the node? Write the code that makes this update safe.
4. Stop the daemon with `SIGSTOP` instead of killing it. Compare the behaviour of `ADD`, `DEL` and `STATUS` with a dead daemon.

## Sources

Read on 2026-12-31.

**CNI project**

- Container Network Interface (CNI) Specification, version 1.1.0, the GitHub repository `containernetworking/cni` at tag v1.3.1, `SPEC.md`. All quotations about CNI are from this file unless marked
- Extension conventions, the same repository, `CONVENTIONS.md`
- Library source, the same repository: `libcni/api.go`, `pkg/skel/skel.go`, `pkg/invoke/raw_exec.go`, `pkg/invoke/delegate.go`, `pkg/types/types.go`, `pkg/version/`
- Reference plugins, the GitHub repository `containernetworking/plugins` at tag v1.10.0: `plugins/main/ptp/ptp.go`, `plugins/main/bridge/bridge.go`, `plugins/ipam/host-local/`, `pkg/ns/ns_linux.go`, `pkg/ip/`
- Documentation of `host-local`, the GitHub repository `containernetworking/cni.dev`

**Kubernetes documentation (v1.38)**

- Network Plugins, `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`
- Network Policies, section on the pod lifecycle, `/docs/concepts/services-networking/network-policies/`

**Runtimes and libraries**

- The GitHub repository `containerd/containerd` at tag v2.4.4: `internal/cri/server/sandbox_run.go`, `sandbox_stop.go`, `cni_conf_syncer.go`, `status.go`
- The GitHub repository `containerd/go-cni` at tag v1.1.14: `cni.go`, `opts.go`
- The GitHub repository `cri-o/cri-o` at tag v1.37.5: `server/server.go`, `server/sandbox_network.go`, and the GitHub repository `cri-o/ocicni` at tag v0.5.1: `pkg/ocicni/ocicni.go`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/kubelet/kuberuntime/kuberuntime_sandbox.go`, `pkg/kubelet/config/common.go`, `pkg/kubelet/pod/mirror_client.go`
- `github.com/vishvananda/netlink` v1.3.1, `sigs.k8s.io/knftables` v0.0.22, `github.com/fsnotify/fsnotify` v1.10.1
- Go 1.27.4, `src/os/exec/exec.go`

## Self-check questions

1. Why does `podlink` look for an existing interface before it registers any undo step? Describe what happens otherwise when the runtime repeats an `ADD`.
2. `DEL` is called with an empty `CNI_NETNS` after a node restart. How does `podlink` find what it must remove?
3. A `GC` call arrives without the key `cni.dev/valid-attachments`. Why is it wrong to treat it like an empty list?
4. Why does the installer write the configuration last, and why does it not delete it when the daemon stops?
5. Your chained plugin prints nothing in `ADD` because it changed nothing. What breaks?
6. The daemon answers "address reserved", but the plugin was killed a moment before. Name three mechanisms that return the address.
7. Why can a plugin without a daemon not implement NetworkPolicy?
8. You raise `cniVersion` from 1.0.0 to 1.1.0 and change nothing else. Why can nodes become `NotReady`?

> [!success]- Answers
> 1. The second `ADD` fails, for example because the IPAM plugin refuses it. An armed rollback would then call `DEL` for the IPAM plugin and release the address of the living first attachment. The next pod would get the same address.
> 2. It computes the interface's name from the network's name, the container ID and the interface name, and all three are still in the call. The IPAM plugin finds the address by the same key. In fact the interface is gone after a restart, and that is success.
> 3. An empty list says that no attachment is valid. A missing key says nothing, because the caller did not pass a list. Treating it as empty would remove the network of all running pods.
> 4. The configuration tells the runtime that pods can start, so binaries and daemon must work before. It stays because the runtime needs it for `DEL` of running pods, and because each update would otherwise make the node `NotReady`.
> 5. The runtime does not get a valid result, so it does not know the pod's address. The specification demands a result equivalent to `prevResult`.
> 6. `DEL` from the runtime after the failed `ADD`, `GC` with the list of valid attachments, and the daemon's own timer once the namespace and the interface are gone and the reservation is old enough. The check for a cancelled request prevents most such cases before they happen.
> 7. Policies change after `ADD`, and depend on the labels of other pods. Somebody must watch and change rules while no plugin process exists.
> 8. `libcni` calls `STATUS` only from 1.1.0 on. A plugin or daemon that fails it now makes the runtime report that the network is not ready.

**Next:** [[02 - Writing a CSI Driver]]
