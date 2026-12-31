#kubernetes #extending #storage

# Writing a CSI Driver

> [!abstract] What you will learn
> - What the Container Storage Interface (CSI) demands from a driver, and what each capability obliges you to do once you announce it.
> - Which gRPC error code makes which caller repeat, wait or forget, read from the source of the kubelet and the sidecars.
> - How to write a complete driver in Go in stages: identity, a naive version that works on good days, and one that survives being killed at any step.
> - How to make calls idempotent with state on disk, atomic renames, locks that die with their owner, and work that outlives its call.
> - How to mount safely as root when every path comes from a request, and what staging, publishing, access modes and topology mean in code.
> - What `CSIDriver`, the sidecar containers, their RBAC rules and every mount in the manifests are for.
> - What `csi-sanity` proves, and how a driver that never mounts anything passes it.
> - How a driver behaves in crashes, lost storage, forced detach and its own upgrades.

## Summary

A CSI driver is a gRPC server on a Unix socket. It answers about a dozen calls: make a volume, attach it to a node, show it in a folder, and all of that backwards. The happy path fits into a hundred lines, and this chapter shows them.

The rest exists because of what happens around those calls:

1. **The caller gives up before you do.** It has a timeout of seconds. Your copy may need minutes. The caller then asks again, with the same arguments.
2. **You are killed between two steps.** The new process knows only what is on disk, in the storage system and in the kernel.
3. **The error code is an instruction.** One code makes Kubernetes repeat a call for ever. Another makes it forget the volume, and what you left behind is then lost for good.
4. **You are root on every node.** Each request carries paths and names. The driver must not follow them out of its own area.
5. **"I cannot see it" is not "it does not exist".** A driver that confuses them reports success for the deletion of a volume that is still there, or creates a second, empty one.

The answer to the first three is one design rule: **every step must be findable and repeatable from the request alone.** The name leads to the volume, the volume leads to its record, and the kernel says what is mounted. The driver itself remembers nothing.

This chapter is about the driver's side. How Kubernetes drives one, with all its loops, timers and objects, is in [[03 - CSI and How Storage Drivers Work]]. Claims and classes are in [[02 - Persistent Volumes, Claims and Storage Classes]], snapshots from the user's side in [[04 - Volume Snapshots, Clones and Data Sources]]. [[01 - Writing a CNI Plugin]] solves the same kind of problem for networks.

> [!tip] Do you need your own driver?
> **Rule of thumb:** only if you own a storage system that has none. For folders on a shared server or disks on a node, drivers exist; see [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]. A driver is a program that runs as root on every node and can lose data, so the cost is in the years after the first release. Test the need first: write down what an existing driver cannot do.

### What was run

Everything marked as Go or YAML here comes from files that were compiled or applied. Output is real. Cuts are marked.

| Part | Tested with | Result |
|---|---|---|
| Store: records, locks, copies | A process killed with `SIGKILL` at each of its marked steps, 30 parallel calls, lost storage, hostile IDs | Pass |
| Mount code | Real mounts, symbolic links, `..`, mount propagation | Pass |
| The compiled driver over its socket | Kill and restart after every step of a volume's life, 20 parallel calls per step | Pass |
| `csi-sanity` v5.7.0 against the compiled driver | 108 specifications: 80 pass, 0 fail, 27 skipped, 1 pending | Pass |
| The driver in Kubernetes v1.38.0 | Real API server, scheduler, volume controllers, five released sidecars and the snapshot controller, plus the kubelet's volume manager, plugin manager and CSI plugin as a library | Pass |

42 test functions pass, those of the driver also with the race detector. Go was 1.27.4 on Linux 6.12. All mounts were made in private user and mount namespaces with a root file system of their own. **Not run:** a kubelet as a whole, a container runtime, any container, a second node, a system with SELinux, a kernel without `mount_setattr`, and a network file system below the store. No image was built. The section on tests says what follows from that.

## The specification, read as an author

The current version is **1.14.0**. It is written for any orchestrator, so it says "CO" (container orchestrator) for Kubernetes and "SP" (storage provider) for you.

### Three services, one socket

| Service | Runs | Must have | Job |
|---|---|---|---|
| Identity | Everywhere | All three calls | Who are you, what can you do, are you ready |
| Controller | Anywhere, usually one active copy | Optional as a whole | Volumes and snapshots as objects: create, delete, attach, grow, list |
| Node | On every node | Yes | Volumes as folders or devices: stage, publish, and back |

The rules for the process are short and easy to miss:

- The socket's address arrives in the environment variable `CSI_ENDPOINT`. Names that begin with `CSI_` are reserved.
- "Only UNIX Domain Sockets MAY be used as endpoints", and their path ends with `.sock`.
- The driver must not create other files next to its socket. The specification calls that "abuse".
- The driver's name has the form of a domain name and at most 63 characters. Kubernetes stores it in every volume, so you can never change it.
- A status message is required for an error, and `details` must be empty. The message "MAY be surfaced by CO to end users", so it must not contain a secret.

### Capabilities are promises

A driver announces what it can do, and nothing is called that was not announced. The announcement binds you to more than the one call. This is the list that matters on Kubernetes:

| Capability | What you owe after announcing it |
|---|---|
| `CONTROLLER_SERVICE` (plugin) | A controller service somewhere |
| `VOLUME_ACCESSIBILITY_CONSTRAINTS` (plugin) | `accessible_topology` in the answers of `NodeGetInfo` and `CreateVolume`, and respect for the topology in requests |
| `VolumeExpansion` `ONLINE` or `OFFLINE` (plugin) | The truth about growing a volume that is in use |
| `CREATE_DELETE_VOLUME` | Both calls, idempotent by name and by ID |
| `PUBLISH_UNPUBLISH_VOLUME` | Attach and detach, including `FAILED_PRECONDITION` when the volume is attached elsewhere and may not be shared |
| `PUBLISH_READONLY` | Respect for `readonly` when attaching |
| `LIST_VOLUMES` | Pages, and `ABORTED` for a token that is not valid |
| `LIST_VOLUMES_PUBLISHED_NODES` | The nodes in that list, and `PUBLISH_UNPUBLISH_VOLUME` too. The external-attacher repairs attachments by it, so a wrong list does harm |
| `GET_CAPACITY` | An honest number per topology. The scheduler decides by it |
| `CREATE_DELETE_SNAPSHOT` | Also creating a volume **from** a snapshot |
| `CLONE_VOLUME` | A volume as the source of another. "Not all volume sources and parameters combinations MAY work." |
| `SINGLE_NODE_MULTI_WRITER` (controller and node) | The two exact single-node modes, and still the old `SINGLE_NODE_WRITER` |
| `EXPAND_VOLUME` (controller, node) | Growing on that side |
| `STAGE_UNSTAGE_VOLUME` (node) | Both calls. `NodePublishVolume` then receives the staging path |
| `GET_VOLUME_STATS` (node) | Usage numbers |
| `VOLUME_MOUNT_GROUP` (node) | You apply the pod's `fsGroup` yourself. The kubelet then does not |

**Announce little.** Each line is a promise that must hold at three in the morning. Adding a capability later is easy. Removing one leaves volumes behind that depend on it.

### The life of a volume

With all capabilities of the example, a volume moves through four states. Each call has one that undoes it:

```mermaid
stateDiagram-v2
  [*] --> CREATED: CreateVolume
  CREATED --> NODE_READY: ControllerPublishVolume
  NODE_READY --> VOL_READY: NodeStageVolume
  VOL_READY --> PUBLISHED: NodePublishVolume
  PUBLISHED --> VOL_READY: NodeUnpublishVolume
  VOL_READY --> NODE_READY: NodeUnstageVolume
  NODE_READY --> CREATED: ControllerUnpublishVolume
  CREATED --> [*]: DeleteVolume
```

The names of the states are from the specification. Without `PUBLISH_UNPUBLISH_VOLUME` or `STAGE_UNSTAGE_VOLUME`, the matching state drops out. The driver may rely on the order in normal times. It may not rely on it after a failure: a forced detach jumps from `PUBLISHED` to `CREATED` without any call on the node.

### Idempotency, in the words of the specification

> Idempotency requirements ensure that a retried call with the same fields continues where it left off when retried.

And directly after it:

> The only way to cancel a call is to issue a "negation" call if one exists.

So a timeout cancels nothing. After a `CreateVolume` that ran out of time, the caller does not know the ID and cannot even call `DeleteVolume`. All it can do is repeat. Each call has its own form of "again":

| Call | Same thing again | Same key, other arguments |
|---|---|---|
| `CreateVolume`, `CreateSnapshot` | The same object, `OK` | `ALREADY_EXISTS` |
| `DeleteVolume`, `DeleteSnapshot` | `OK`, although it is gone | |
| `ControllerPublishVolume` | The same `publish_context`, `OK` | `ALREADY_EXISTS` |
| `ControllerUnpublishVolume` | `OK` | |
| `NodeStageVolume`, `NodePublishVolume` | `OK`, and still one mount | `ALREADY_EXISTS` |
| `NodeUnstageVolume`, `NodeUnpublishVolume` | `OK` | |

The caller promises only a best effort in return. In general there is one call at a time per volume, but the caller "MAY lose state" and "MAY issue multiple calls simultaneously for the same volume". For that case the specification offers `ABORTED`.

### Status codes are instructions

What does the caller do with your error? The specification gives advice. The code of the callers decides:

| Code you return | kubelet (stage, publish) | external-provisioner (create) | external-resizer (grow) |
|---|---|---|---|
| `ABORTED`, `UNAVAILABLE`, `DEADLINE_EXCEEDED`, `CANCELED` | **Uncertain.** Repeats. Will clean up later | **Uncertain.** Repeats until there is a clear answer, even if the claim is deleted | **Uncertain.** Repeats with the same size |
| `RESOURCE_EXHAUSTED` | **Uncertain** | **Final.** With topology and a chosen node: gives the pod back to the scheduler | **Uncertain** |
| `INVALID_ARGUMENT`, `OUT_OF_RANGE`, `NOT_FOUND` | Final | Final | Final and **infeasible**: slow retries, and the user may ask for less |
| `FAILED_PRECONDITION` | Final | Final | Final. Taken as "cannot grow while in use" |
| Everything else, such as `INTERNAL` | Final | Final | Final |

Derived from `isFinalError` in `pkg/volume/csi/csi_client.go`, `checkError` in the provisioner's `pkg/controller/controller.go` and the resizer's `pkg/util/util.go`. The external-attacher and the external-snapshotter use the kubelet's list. In the attacher the difference has no effect: once it has tried to attach, it always calls `ControllerUnpublishVolume` before it lets the attachment go.

**Uncertain** means: something may exist or may still run. **Final** means: nothing exists and nothing runs. Final does not mean that there is no retry. It means what the caller believes in the meantime:

- The provisioner forgets a volume whose claim is deleted after a final error. If you had already created something, nobody will ever call `DeleteVolume` for it.
- The kubelet removes its folder and its notes after a final error of `NodeStageVolume` or `NodePublishVolume`. It does not call the opposite. If you left a mount, it stays until somebody finds it. There is one exception: when it publishes again a volume that is already in use (`requiresRepublish`), or one that it found on disk after its own restart, it keeps the target folder after an error, because the pod may be using it.

> [!danger] The rule for error codes
> Return a final code only when you have removed everything that this call made. If you cannot, or do not know, return `ABORTED`. A handler that ends with a bare `return nil, err` is wrong in most languages' gRPC libraries: in Go the caller sees `UNKNOWN`, and `UNKNOWN` is final.

`RESOURCE_EXHAUSTED` is the odd one. The same code is final for one caller and uncertain for another. Use it only where the specification names it, and only when nothing is left, so that both readings are true.

## The example: a driver over local folders

The driver is called `shelf`. A volume is a folder. All folders lie in one tree that several machines can reach, and that tree plays the storage system:

```text
/srv/shelf/
  locks/                        lock files, meaningful only while a process holds them
  pool-a/
    pool.json                   {"bytes":10737418240}
    nodes/node-1.json           nodes that this pool can serve, with their limit
    volumes/pool-a.0db62a.../   one volume
      object.json               name, size, source, ready, attachments
      data/                     what the pod sees
    snapshots/                  the same form as volumes/
    trash/                      deleted, and not yet removed
```

A **pool** is a part of the storage that only some nodes reach. It is the topology of this driver. The program has these parts:

| Package | Lines | Job |
|---|---|---|
| `internal/store` | 857 | The storage system: records, locks, copies. Knows nothing of CSI |
| `internal/mount` | 303 | Paths and mounts. Knows nothing of CSI |
| `internal/driver` | 1077 | The three services, codes, metrics |
| `cmd/shelfd` | 113 | Flags and start |

Real drivers have the same shape. In them, the first package calls the API of a storage system, and the rest stays.

**What this driver cannot do**, said once and clearly:

- **It does not enforce sizes.** A volume of 1 MiB accepts 8 MiB, and a test proves it. The size is only a number in a ledger. Real enforcement needs project quotas, or one file system per volume.
- **It cannot cut off a node.** After a forced detach, an old mount still writes.
- **It refuses snapshots of attached volumes**, because copying files that change gives a mixture of old and new.
- **It is not a product.** It exists to show the problems.

## Stage 1: say who you are

The smallest driver has one service. Its three calls run before all others, so they must be quick and must not touch the storage.

```go
func (identity) GetPluginInfo(context.Context, *csi.GetPluginInfoRequest) (*csi.GetPluginInfoResponse, error) {
	return &csi.GetPluginInfoResponse{Name: "shelf.csi.example.com", VendorVersion: "0.1.0"}, nil
}

func (identity) GetPluginCapabilities(context.Context, *csi.GetPluginCapabilitiesRequest) (*csi.GetPluginCapabilitiesResponse, error) {
	return &csi.GetPluginCapabilitiesResponse{}, nil
}

func (identity) Probe(context.Context, *csi.ProbeRequest) (*csi.ProbeResponse, error) {
```
```go
func main() {
	l, err := net.Listen("unix", strings.TrimPrefix(os.Getenv("CSI_ENDPOINT"), "unix://"))
	if err != nil {
		log.Fatal(err)
	}
	s := grpc.NewServer()
	csi.RegisterIdentityServer(s, identity{})
	log.Fatal(s.Serve(l))
}
```

(The body of `Probe` returns an empty answer.) This is enough for a registrar to connect, and useless otherwise. The final driver answers `Probe` with more care:

```go
// Probe says "not ready" until the pools were seen once. Later it does not look at them again:
// the answer decides about a restart of this process, and a restart does not repair the storage.
func (i *Identity) Probe(context.Context, *csi.ProbeRequest) (*csi.ProbeResponse, error) {
	if !i.started.Load() && i.Ready() {
		i.started.Store(true)
	}
	return &csi.ProbeResponse{Ready: wrapperspb.Bool(i.started.Load())}, nil
}
```

`Probe` has three answers, and they are easy to mix up. An error means that the driver is broken. `ready=false` means that it still starts. An empty answer or `ready=true` means that it works. Who listens?

- **The sidecars** ask in a loop at their start. They wait for ever while the answer is `ready=false` or a timeout. Any other error ends them (`ProbeForever` in `csi-lib-utils`).
- **The liveness probe sidecar** asks each time the kubelet probes the container. It returns HTTP status 500 for an error **and** for `ready=false`. The kubelet then restarts the driver.

That is why the answer above never goes back from "ready" to "not ready". If the storage is away for an hour, a restart does not bring it back. It only adds a restarting driver to the problem, and calls that could end, such as an unmount, fail as well.

## Stage 2: works until something goes wrong

The second stage creates, mounts, unmounts and deletes. All of it, in four methods:

```go
func (d driver) CreateVolume(_ context.Context, req *csi.CreateVolumeRequest) (*csi.CreateVolumeResponse, error) {
	id := rand.Text()
	if err := d.data.Mkdir(id, 0o755); err != nil {
		return nil, err
	}
	return &csi.CreateVolumeResponse{Volume: &csi.Volume{VolumeId: id, CapacityBytes: req.GetCapacityRange().GetRequiredBytes()}}, nil
}

func (d driver) DeleteVolume(_ context.Context, req *csi.DeleteVolumeRequest) (*csi.DeleteVolumeResponse, error) {
```
```go
func (d driver) NodePublishVolume(_ context.Context, req *csi.NodePublishVolumeRequest) (*csi.NodePublishVolumeResponse, error) {
	if err := os.MkdirAll(req.GetTargetPath(), 0o750); err != nil {
		return nil, err
	}
	source := d.data.Name() + "/" + req.GetVolumeId()
	return &csi.NodePublishVolumeResponse{}, unix.Mount(source, req.GetTargetPath(), "", unix.MS_BIND, "")
}

func (driver) NodeUnpublishVolume(_ context.Context, req *csi.NodeUnpublishVolumeRequest) (*csi.NodeUnpublishVolumeResponse, error) {
```

(Each block ends with the first line of the next method.) With one pod and no trouble this works. Now read it with the five facts from the summary:

| Line | What goes wrong |
|---|---|
| `id := rand.Text()` | A repeated `CreateVolume` makes a second volume. The first one belongs to nobody |
| `return nil, err` | The caller sees `UNKNOWN`, a final code |
| `CapacityBytes: ...GetRequiredBytes()` | Nobody checked that there is room |
| `d.data.Name() + "/" + req.GetVolumeId()` | An empty ID gives the folder of **all** volumes, and the pod gets it |
| `unix.Mount(...)` | A second call mounts on top of the first. One `umount` later the volume is still there |
| `os.MkdirAll(req.GetTargetPath())` | It creates any folder on the node, and it follows symbolic links |

`csi-sanity`, the conformance test of the CSI project, fails against this stage, and with a different count each time. One of my runs had 8 specifications passed and 49 failed, and others had between 40 and 104 failures. The suite shuffles its groups of tests, so the count depends on what runs before the first leftover. Most failures are one failure: a request without a volume ID should have been refused, but the driver mounted the folder of all volumes, so the mount stayed and every later test stopped with `mkdir ...: file exists`. This is a small picture of production. One leftover breaks the work that comes after it.

## State that survives you

The store is the heart of the driver. It answers one question for every call: how far did the earlier attempt get?

### The name leads to the ID

```go
func makeID(pool, name string) string {
	sum := sha256.Sum256([]byte(name))
	return pool + "." + hex.EncodeToString(sum[:16])
}
```

`CreateVolume` has a name and no ID. Kubernetes derives the name from the UID of the claim, so it is unique and the same in every attempt. Since the ID is computed from the name, a repeated call finds the first attempt without a search. A random ID would need a table from names to IDs, and that table could be lost between two steps.

The hash has a second use. A name in CSI may contain almost any Unicode character, `/` and `..` included. The hash contains only letters and digits.

If your storage system chooses the IDs itself, store the name with the volume, as a label or tag, and search for it. If creating and labelling are two steps, a crash between them leaves a volume that nobody finds. Prefer an API that takes a client token or the name in the same call.

### One rename decides

```go
func (s *Store) reserveIn(ctx context.Context, pool string, spec Spec) (*Object, error) {
	unlock, err := s.wait(ctx, "pool-"+pool)
	if err != nil {
		return nil, err
	}
	defer unlock()
	free, err := s.Free(pool)
	if err != nil {
		return nil, err
	}
	if spec.Bytes > free {
		return nil, fmt.Errorf("%d bytes asked, %d free in pool %s: %w", spec.Bytes, free, pool, ErrFull)
	}
	o := &Object{ID: makeID(pool, spec.Name), Name: spec.Name, Bytes: spec.Bytes, Ready: spec.From == nil, From: spec.From, Created: time.Now().UTC()}
	final := objectDir(spec.Kind, o.ID)
	draft := path.Join(pool, spec.Kind, ".new-"+o.ID)
	if err := s.root.RemoveAll(draft); err != nil {
		return nil, err
	}
	s.step("mkdir draft")
	if err := s.root.MkdirAll(path.Join(draft, "data"), 0o755); err != nil {
		return nil, err
	}
	if err := s.writeJSON(path.Join(draft, "object.json"), o); err != nil {
		return nil, err
	}
	s.step("commit")
	if err := s.root.Rename(draft, final); err != nil {
		return nil, err
	}
	if err := s.sync(path.Dir(final)); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnsure, err)
	}
	return o, nil
```

(The closing brace is cut.) The volume is built in a folder whose name begins with `.new-`. Then **one** rename makes it exist. Before that line there is no volume, after it there is a complete one. `sync` makes the rename survive a power failure.

Three details carry the weight:

- **Capacity is counted under the lock of the pool.** Without it, two calls would both see the last free gigabyte.
- **The record contains `Ready`.** A volume with a source is reserved first and filled later. A repeated call sees `Ready: false` and continues.
- **An old draft is removed first.** It can only be from an attempt that has ended, because this one holds the lock.

### Locks that die with their owner

```go
// try takes a lock without waiting. The kernel frees it when the process dies, so no lock is ever left behind.
func (s *Store) try(name string) (unlock func(), err error) {
	if err := s.root.MkdirAll(locks, 0o755); err != nil {
		return nil, err
	}
	file := path.Join(locks, name)
	for {
		f, err := s.root.OpenFile(file, os.O_RDWR|os.O_CREATE, 0o600)
		if err != nil {
			return nil, err
		}
		if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
			f.Close()
			if errors.Is(err, unix.EWOULDBLOCK) {
				return nil, fmt.Errorf("%s: %w", name, ErrBusy)
			}
			return nil, err
		}
		// The holder before us may have removed the file. Then we hold a lock that nobody else can see.
		mine, err1 := f.Stat()
		now, err2 := s.root.Stat(file)
		if err1 == nil && err2 == nil && os.SameFile(mine, now) {
			return func() {
				s.root.Remove(file)
				f.Close()
			}, nil
		}
		f.Close()
	}
}

// wait takes the lock of a pool. It is held only for short file operations.
```

A lock file that merely exists is a trap: after a crash it stays, and somebody must decide how old is too old. `flock` belongs to the open file. When the process dies, the kernel closes the file and the lock is free. It also works between two processes, which matters when two copies of the controller run during an update.

A busy lock is not waited for. The call returns `ABORTED` at once, and the caller comes back. Waiting would tie up one of the caller's few workers.

> [!warning] Know the lock of your storage
> `flock` works between processes on one machine. Whether it works between machines depends on the file system. For a real storage system, use its own means: conditional writes, or an API that is idempotent by itself. Leader election in the sidecars reduces parallel calls but does not exclude them, see [[02 - Leader Election and Leases]].

### Tell the truth about leftovers

```go
// Create makes an object and fills it. If an earlier attempt was interrupted, it continues that attempt.
func (s *Store) Create(ctx context.Context, spec Spec) (*Object, error) {
	unlock, err := s.try(lockName(spec.Kind, makeID("x", spec.Name)))
	if err != nil {
		return nil, err
	}
	defer unlock()
	o, err := s.Find(spec.Kind, spec.Name)
	if errors.Is(err, ErrNotFound) {
		o, err = s.reserve(ctx, spec)
	}
	if err != nil || o.Ready {
		return o, err
	}
	if err := s.fill(ctx, spec.Kind, o); err != nil {
		if ctx.Err() != nil {
			return nil, err // stopped from outside: the next attempt goes on
		}
		if left := s.discard(spec.Kind, o.ID); left != nil {
			return nil, fmt.Errorf("%w: %w (after %w)", ErrLeftover, left, err)
		}
		return nil, err
	}
	o.Ready = true
	return o, s.save(spec.Kind, o)
```

(The closing brace is cut.) Follow the errors. If the copy fails, the driver removes the reservation and returns the error. That is final, and it is true, because nothing is left. If the removal fails too, the error becomes `ErrLeftover`, which turns into `ABORTED`. The caller then keeps asking until it is resolved. The same holds for the last line. If the record cannot be written, perhaps because the copy has filled the disk, the object exists all the same. `save` therefore wraps its error in `ErrUnsure`, which is `ABORTED` too. And if the driver is being stopped, nothing is removed, because the next process will go on.

Deleting works the other way around:

```go
// discard first renames, so that the object is gone in one step. The files follow, however long that takes.
func (s *Store) discard(kind, id string) error {
	pool, _, _ := split(id)
	grave := path.Join(pool, "trash", id+"."+rand.Text())
	s.step("rename to trash")
	if err := s.root.Rename(objectDir(kind, id), grave); err != nil {
		return err
	}
	if err := s.sync(path.Join(pool, kind)); err != nil {
		return err
	}
	s.step("empty trash")
	s.root.RemoveAll(grave) // what stays is removed by Sweep
	return nil
}
```

First one rename to `trash/`, then the slow removal. The volume disappears in one step, and a crash leaves only rubbish that a sweep at the next start removes. Without the rename, a crash would leave half of a volume that still looks like one.

### "Not found" needs a proof

```go
// checkPool must succeed before any answer "not found". An unmounted file system looks exactly like an empty pool.
func (s *Store) checkPool(pool string) (poolFile, error) {
	var p poolFile
	if !poolName.MatchString(pool) {
		return p, fmt.Errorf("pool %q: %w", pool, ErrNotFound)
	}
	if err := s.readJSON(path.Join(pool, "pool.json"), &p); err != nil {
		return p, fmt.Errorf("pool %s: %w: %w", pool, ErrOffline, err)
	}
	return p, nil
}
```

This is the most expensive mistake in this chapter. The specification demands `OK` when `DeleteVolume` finds no volume. Suppose the file system of the pool is not mounted after a reboot. The folder is empty, the volume is "not found", and the driver answers `OK`. Kubernetes removes the PersistentVolume, and the data stays for ever without an owner. In `CreateVolume` the same mistake makes a second, empty volume with the same ID.

So the store first reads a file that must be there. If it is missing, the answer is `UNAVAILABLE`, for every call that needs this pool. With a real storage system the same trap has other faces: an API that answers "404" for a wrong region, a permission that hides objects, a list that is not yet up to date.

### Killing it at every step

Reading is not enough to get this right, so the test does the worst case for every line. The store calls a hook before each step that changes the disk. The test starts a process that kills itself with `SIGKILL` at step 1, then lets a new process repeat the call, and compares all files with those of an undisturbed run. Then step 2, and so on, until the operation has no more steps.

```go
			for at := 1; ; at++ {
				_, dir := prepared(t)
				cmd := exec.Command("/proc/self/exe", "-test.run=^TestCrashChild$")
				cmd.Env = append(os.Environ(), "CRASH_OP="+name, "CRASH_DIR="+dir, "CRASH_AT="+strconv.Itoa(at))
				out, err := cmd.CombinedOutput()
				if err == nil {
					t.Logf("%d points", at-1)
					if at == 1 {
						t.Error("the operation has no step")
					}
					return
				}
				if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); !ok || ws.Signal() != syscall.SIGKILL {
```

(The comparison follows.) A snapshot has 11 points, a creation 4, everything else 2. On its first run this test failed, in code that looked finished: a crash between writing a temporary file and renaming it left the temporary file for ever, because its name was random. The repair was to give it a fixed name, so that the next writer uses it again. `csi-sanity` cannot find such a fault, because it never kills the driver.

This test has a blind spot of its own: it repeats the same call, and nothing happens in between. In reality the world moves on. An earlier version of this driver looked for the source of a new volume first, and for the volume itself afterwards. Now let a copy be interrupted, and let somebody delete the source before the call is repeated. The driver answered `NOT_FOUND`. That code is final, but the half-filled volume still existed, and nobody would ever delete it. The same happened to a finished snapshot whose answer was lost. Another test now stops a copy, deletes or grows the source, and repeats the call. The rule behind it: **look for your own earlier attempt before you check anything that can change.**

## The controller service

### Create

```go
func (c *Controller) CreateVolume(ctx context.Context, req *csi.CreateVolumeRequest) (*csi.CreateVolumeResponse, error) {
	if req.GetName() == "" {
		return nil, invalid("name is missing")
	}
	if len(req.GetVolumeCapabilities()) == 0 {
		return nil, invalid("volume capabilities are missing")
	}
	for _, vc := range req.GetVolumeCapabilities() {
		if _, err := checkCapability(vc); err != nil {
			return nil, err
		}
	}
	for key := range req.GetParameters() {
		return nil, invalid("unknown parameter %q", key) // a typing error in a class must not pass silently
	}
	bytes, err := size(req.GetCapacityRange())
	if err != nil {
		return nil, err
	}
	from, err := c.source(req.GetVolumeContentSource())
	if err != nil {
		return nil, err
	}
	spec := store.Spec{Kind: store.Volumes, Name: req.GetName(), Bytes: bytes, From: from}
	if r := req.GetCapacityRange(); from != nil && r.GetRequiredBytes() == 0 && r.GetLimitBytes() == 0 {
		spec.Bytes = 0 // as large as the source
	}
	if spec.Pools, err = c.pools(req.GetAccessibilityRequirements()); err != nil {
		return nil, err
	}
	v, err := c.make(ctx, spec)
	if err != nil {
		return nil, toStatus(err)
	}
	if err := sameVolume(v, req, spec); err != nil {
		return nil, err
	}
	return &csi.CreateVolumeResponse{Volume: describe(v)}, nil
```

(The closing brace is cut.) The order is: check the request, find out what the volume must be, make it or find it, compare, describe. Whether the source exists and is small enough is not asked here. The store checks that under its locks, after it has looked for an earlier attempt.

**Refuse what you do not know.** An unknown parameter in a StorageClass is usually a typing error. A driver that ignores it creates volumes with the wrong properties for months. The external-provisioner removes its own keys, those with the prefix `csi.storage.k8s.io/`, so what arrives is meant for you. With the flag `--extra-create-metadata`, three such keys do arrive, with the names of the claim and the volume.

**Compare with the request, not with a stored copy of it.** The first call may have had a range, and you chose a size in it. The second call is compatible if your volume fits its range:

```go
// sameVolume compares an existing volume with what this request would have made.
func sameVolume(v *store.Object, req *csi.CreateVolumeRequest, spec store.Spec) error {
	r := req.GetCapacityRange()
	pool := store.PoolOf(v.ID)
	switch {
	case v.Bytes < r.GetRequiredBytes() || (r.GetLimitBytes() > 0 && v.Bytes > r.GetLimitBytes()):
		return status.Errorf(codes.AlreadyExists, "volume %s exists with %d bytes", v.ID, v.Bytes)
	case (v.From == nil) != (spec.From == nil) || (v.From != nil && *v.From != *spec.From):
		return status.Errorf(codes.AlreadyExists, "volume %s exists with another source", v.ID)
	case !slices.Contains(spec.Pools, pool):
		return status.Errorf(codes.AlreadyExists, "volume %s exists in pool %s, which the request does not allow", v.ID, pool)
	}
	return nil
}
```

**The answer is checked too.** The provisioner deletes a new volume again if the returned size is smaller than the requested one, or if the claim had a source and `content_source` is missing in the answer. The second check protects you from older drivers that would ignore the source and hand out an empty volume. Do not forget the field.

### Work that outlives its call

A copy may take ten minutes, and the caller waits one. If the copy stopped with the call, each attempt would start again and none would finish.

```go
func (j *jobs) do(ctx context.Context, key string, work func(context.Context) error) error {
	j.mu.Lock()
	w, ok := j.open[key]
	if !ok {
		w = &job{done: make(chan struct{})}
		if j.open == nil {
			j.open = map[string]*job{}
		}
		j.open[key] = w
		go func() {
			w.err = work(j.ctx)
			j.mu.Lock()
			delete(j.open, key)
			j.mu.Unlock()
			close(w.done)
		}()
	}
	j.mu.Unlock()
	select {
	case <-w.done:
		return w.err
	case <-ctx.Done():
		return ctx.Err() // the work goes on
	}
}
```

The work runs in its own goroutine with the context of the driver, not of the call. A repeated call finds it by its key and waits for the same result. In the test, each call had 5 milliseconds; on one run, 15 calls ended with `DEADLINE_EXCEEDED` before the next one brought the finished snapshot.

One trap: the second call may have other arguments than the one that started the work. So `CreateVolume` reads the finished object again and compares it, as above.

### Topology

```go
// pools turns the topology of a request into a list of pools, the preferred ones first.
func (c *Controller) pools(req *csi.TopologyRequirement) ([]string, error) {
	have, err := c.store.Pools()
	if err != nil {
		return nil, toStatus(err)
	}
	if req == nil {
		if len(have) == 0 {
			return nil, toStatus(store.ErrOffline)
		}
		return have, nil
	}
	var out []string
	for _, t := range slices.Concat(req.GetPreferred(), req.GetRequisite()) {
		pool, ok := t.GetSegments()[TopologyKey]
		if !ok {
			return nil, invalid("topology without the key %s", TopologyKey)
		}
		if !slices.Contains(out, pool) {
			out = append(out, pool)
		}
	}
	return out, nil
```

(The closing brace is cut.) The request carries two lists. **Requisite** lists where the volume may be. **Preferred** is an order of wishes from the same set. The specification says that a volume must be accessible from at least one requisite topology. So the driver tries the preferred pools first and accepts the others. For a class with `WaitForFirstConsumer`, the first preferred entry belongs to the node that the scheduler chose.

The answer names the topology where the volume really is. The provisioner turns it into the `nodeAffinity` of the PersistentVolume, and from then on the scheduler and the kubelet hold every pod to it. If no allowed pool has room, the answer is `RESOURCE_EXHAUSTED`. The provisioner then gives the pod back to the scheduler, which can try another node.

Topology keys cannot be changed later. They are in every PersistentVolume, and that field is immutable. Take one key with your own prefix. The keys of one driver should all have the same prefix.

### Attach

For a folder, attaching is only a record. It still has two uses, and they are the reason to have the call at all:

```go
// Attach allows a node to use a volume.
func (s *Store) Attach(ctx context.Context, id, node string, a Attachment) (*Object, error) {
	return s.change(ctx, id, func(pool string, o *Object) error {
		if !o.Ready {
			return fmt.Errorf("volume %s is not ready: %w", id, ErrInUse)
		}
		limit, err := s.node(pool, node)
		if err != nil {
			return err
		}
		if old, ok := o.Attached[node]; ok {
			if old.ReadOnly != a.ReadOnly || old.Mode != a.Mode {
				return fmt.Errorf("volume %s is attached to %s with mode %s, readonly %v: %w", id, node, old.Mode, old.ReadOnly, ErrConflict)
			}
			return nil
		}
		for other, b := range o.Attached {
			if !a.Shared || !b.Shared {
				return fmt.Errorf("volume %s is attached to node %s: %w", id, other, ErrInUse)
			}
		}
		used, err := s.usedSlots(pool, node)
		if err != nil {
			return err
		}
		if limit > 0 && used >= limit {
			return fmt.Errorf("node %s has %d of %d volumes: %w", node, used, limit, ErrLimit)
		}
		if o.Attached == nil {
			o.Attached = map[string]Attachment{}
		}
		a.Token = rand.Text()
```

(The rest stores the record.)

- **It is the guard for one writer.** Mode `ReadWriteOnce` means one *node*. Only the controller can see two nodes, so only it can refuse the second one.
- **It is the place for the limit per node.** The kubelet and the scheduler count volumes from their own view, and both can be late. The storage has the last word. The answer is `RESOURCE_EXHAUSTED`.

The **token** is random and new for each attachment. It travels in `publish_context` through the VolumeAttachment object to the node, and the node service compares it. A node that was cut off by a forced detach comes back with an old token, and cannot stage the volume again. It is not a secret; it only tells attachments apart.

**Detach must succeed whenever the volume is not attached**, also for a node or a volume that no longer exists. If it fails, the volume stays bound to a dead node.

If your storage has no attach step, leave the capability out and set `attachRequired: false` in the CSIDriver object. That saves an API object and the wait for it at each pod start. You then have no guard against two nodes, see [[03 - CSI and How Storage Drivers Work]].

### Lists and capacity

```go
// page cuts a sorted list. The token is the last ID of the page before, so it stays valid when that object is deleted.
func page(all []*store.Object, token string, limit int32) (part []*store.Object, next string, err error) {
	if limit < 0 {
		return nil, "", invalid("max_entries is negative")
	}
	if token != "" {
		if store.PoolOf(token) == "" {
			return nil, "", status.Errorf(codes.Aborted, "starting_token %q is not valid", token)
		}
		all = slices.DeleteFunc(all, func(o *store.Object) bool { return o.ID <= token })
	}
	if n := int(limit); n > 0 && len(all) > n {
		return all[:n], all[n-1].ID, nil
	}
	return all, "", nil
```

(The closing brace is cut.) The token is the last ID of the page before, and not a number. If volumes are deleted between two pages, a position in the list would skip some. "Everything after this ID" stays correct.

If one pool is away, both lists fail with `UNAVAILABLE`. A list without its volumes would look complete, and the external-attacher would read from it that they are attached to no node.

`GetCapacity` is asked per StorageClass and topology. The provisioner writes the answer into CSIStorageCapacity objects, and by default it asks again every minute. So it is always a little old, and `CreateVolume` must check for itself. If you serve several pools at once, return `maximum_volume_size` as well: a sum of 100 GiB in ten pools does not hold a volume of 20 GiB.

### Growing a volume

Two calls can be needed: the controller makes the volume larger, then the node makes the file system larger. The answer of the first one says with `node_expansion_required` if the second is needed. A folder has no file system of its own, but the driver asks for the call anyway, to show it.

The error code needs thought. A full pool is `RESOURCE_EXHAUSTED` in `CreateVolume`. In `ControllerExpandVolume` this driver returns `OUT_OF_RANGE`:

```go
	v, err := c.store.Expand(ctx, req.GetVolumeId(), bytes)
	if errors.Is(err, store.ErrFull) {
		return nil, status.Error(codes.OutOfRange, err.Error()) // see "Growing a volume"
	}
```

The reason is in the table above. For the resizer, `RESOURCE_EXHAUSTED` is uncertain. It would ask for the same size for ever, and the user could not correct the claim to a smaller one. `OUT_OF_RANGE` is final and infeasible. The user can then lower the request, as [[02 - Persistent Volumes, Claims and Storage Classes]] describes. Both the specification ("Unsupported `capacity_range`") and the resizer accept this reading.

### Snapshots and clones, in outline

A snapshot here is a copy of the folder with its own record. The steps are those of a volume with a source: reserve, copy, mark as ready. What the interface demands beyond that:

- **`CreateSnapshot` returns when the snapshot is cut**, not when it is uploaded. After the cut, the application may write again. If more work follows, return `ready_to_use: false`. The sidecar asks again until it is true.
- **A snapshot outlives its volume**, unless your storage cannot do that. Then `DeleteVolume` must return `FAILED_PRECONDITION` while snapshots exist.
- **Restoring is part of the capability.** The new volume may be larger than the snapshot, and never smaller.
- **While copying, the source needs protection.** The driver holds the source's lock during the copy, so nobody attaches or deletes it. Kubernetes protects source claims with finalizers too, but another caller might not.
- **Copy links as links.** The content of a volume belongs to a pod. A symbolic link to `/etc/shadow` must stay a link. The copy here runs inside `os.Root`, a Go type that refuses to leave its folder.

## Touching the node safely

The node service runs as root in the mount namespace of a privileged container, with the kubelet's folder shared with the host. The paths come from the kubelet, and most of the time they are good. "Most of the time" is not enough: another process with access to the socket can call too, a pod may have placed a symbolic link, and an empty field turns one folder into all folders.

### One guard for all paths

```go
func (g *Guard) relative(path string) (string, error) {
	rel, ok := strings.CutPrefix(path, g.dir+"/")
	if !ok || filepath.Clean(path) != path || strings.ContainsRune(path, 0) {
		return "", fmt.Errorf("%w: %q is not a clean path below %s", ErrPath, path, g.dir)
	}
	return rel, nil
}

// open walks from the root folder. The kernel refuses "..", symbolic links and magic links on the way.
```
```go
// open walks from the root folder. The kernel refuses "..", symbolic links and magic links on the way.
func (g *Guard) open(rel string) (*os.File, error) {
	how := unix.OpenHow{
		Flags:   unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS,
	}
	for {
		fd, err := unix.Openat2(int(g.root.Fd()), rel, &how)
		switch {
		case errors.Is(err, unix.EAGAIN): // a rename or a mount happened during the walk
			continue
		case errors.Is(err, unix.ELOOP), errors.Is(err, unix.EXDEV):
			return nil, fmt.Errorf("%w: %q contains a symbolic link or leaves the folder", ErrPath, rel)
		case err != nil:
			return nil, &os.PathError{Op: "openat2", Path: filepath.Join(g.dir, rel), Err: err}
		}
		return os.NewFile(uintptr(fd), filepath.Join(g.dir, rel)), nil
```

(The end of the loop is cut.) The first function checks the text. The path must be absolute, clean and below one folder that the administrator has set. The second lets the kernel check the reality. `openat2` with these flags refuses `..`, symbolic links and the magic links of `/proc` in **every** part of the path, during the walk. A check with `filepath.EvalSymlinks` before the use would have a gap between the check and the use.

The result is a handle to a folder, and from then on the driver works with the handle. A rename behind its back changes nothing.

Removing is just as careful: `Rmdir` can remove only an empty folder. **A driver should never call a recursive delete on a target path.** If an unmount failed without notice, that call deletes the user's data through the mount.

### Ask the kernel, not a list

```go
// Point is what the kernel knows about one path.
type Point struct {
	Exists  bool
	Mounted bool
	Flags   Flags
	Dir     ID
}

// ID names a folder on this machine, whatever path leads to it.
type ID struct{ Dev, Ino uint64 }
```

`Look` fills this structure from the kernel, with `statx` and `fstatfs`. It is the reason why the node service needs no state of its own. A list of mounts in a file would be wrong after a reboot, and a list in memory would be wrong after a restart. `Dir` is the device and inode number of what is visible at the path. It answers the question that "is something mounted?" leaves open: is it *our* volume?

### All or nothing

```go
// Bind shows the folder src at path. The mount appears complete, with all its flags, or not at all.
func (g *Guard) Bind(src *os.File, path string, flags Flags) error {
	target, err := g.Open(path)
	if err != nil {
		return err
	}
	defer target.Close()
	tree, err := unix.OpenTree(int(src.Fd()), "", unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC|unix.AT_EMPTY_PATH)
	if err != nil {
		return fmt.Errorf("open_tree %s: %w", src.Name(), err)
	}
	defer unix.Close(tree)
	attr := unix.MountAttr{Attr_set: uint64(flags)}
	if flags&unix.MOUNT_ATTR_NOATIME != 0 {
		attr.Attr_clr = unix.MOUNT_ATTR__ATIME
	}
	if err := unix.MountSetattr(tree, "", unix.AT_EMPTY_PATH, &attr); err != nil {
		return fmt.Errorf("mount_setattr: %w", err)
	}
	err = unix.MoveMount(tree, "", int(target.Fd()), "", unix.MOVE_MOUNT_F_EMPTY_PATH|unix.MOVE_MOUNT_T_EMPTY_PATH)
	if err != nil {
		return fmt.Errorf("move_mount %s: %w", path, err)
	}
	return nil
}
```

A classic read-only bind mount takes two system calls: bind, then remount as read-only. A crash between them leaves a **writable** mount that looks finished. Here the mount is first built where nobody sees it (`open_tree`), gets its options (`mount_setattr`), and then appears at its place in one step (`move_mount`). `mount_setattr` needs Linux 5.12.

`Unmount` removes mounts until none is left at the path. It looks for them in the kernel's mount table before it touches the path. A file system whose server is gone fails or blocks every question, `statx` included, and exactly then the unmount must work. A test mounts a FUSE file system (a file system in user space) without a server and removes it. `Unmount` does not use a lazy unmount. A lazy unmount always reports success, while a process may still write. The controller would then attach the volume to another node.

## The node service

### Tell the cluster about this node

```go
func (n *Node) NodeGetInfo(context.Context, *csi.NodeGetInfoRequest) (*csi.NodeGetInfoResponse, error) {
	if err := n.Store.PutNode(n.Pool, n.ID, n.MaxVolumes); err != nil {
		return nil, toStatus(err)
	}
	return &csi.NodeGetInfoResponse{NodeId: n.ID, MaxVolumesPerNode: n.MaxVolumes, AccessibleTopology: topology(n.Pool)}, nil
}
```

The kubelet calls this once, when the driver registers. `node_id` is the name that comes back in `ControllerPublishVolume`. It should be what your storage calls the machine. The limit and the topology keys go into the CSINode object, and the topology becomes labels on the Node object.

If the call fails, registration fails, and the registrar ends and is started again. So a node whose storage is not there yet simply appears a little later.

`max_volumes_per_node: 0` means that there is no known limit. Then the scheduler does not limit anything. If the number can change, for example because network cards share slots with disks, the CSIDriver field `nodeAllocatableUpdatePeriodSeconds` makes the kubelet ask again (stable since v1.36).

### Staging versus publishing

| | `NodeStageVolume` | `NodePublishVolume` |
|---|---|---|
| How often | Once per volume and node | Once per pod |
| Path | `.../plugins/kubernetes.io/csi/<driver>/<hash>/globalmount` | `.../pods/<pod UID>/volumes/kubernetes.io~csi/<volume>/mount` |
| Who creates the path | The caller | The driver, and it also removes it |
| Work for a disk | Find the device, check and format it, mount it | Bind mount from the staging path |
| Work for a network share | One connection for all pods of the node | Bind mount |

The split exists because a disk's file system must be mounted only once per node, while five pods may use it. Without the capability `STAGE_UNSTAGE_VOLUME`, there is only publish. That is right for drivers whose volumes are cheap to mount for each pod.

For this driver, staging is not needed, since a folder can be bound any number of times. It is here because most drivers need it, and because the staging mount makes it easy to find all other mounts of the same volume.

```go
func (n *Node) NodeStageVolume(_ context.Context, req *csi.NodeStageVolumeRequest) (*csi.NodeStageVolumeResponse, error) {
	if req.GetVolumeId() == "" || req.GetStagingTargetPath() == "" {
		return nil, invalid("volume ID or staging target path is missing")
	}
	flags, err := checkCapability(req.GetVolumeCapability())
	if err != nil {
		return nil, err
	}
	unlock, err := n.lock(req.GetVolumeId())
	if err != nil {
		return nil, err
	}
	defer unlock()
	data, readOnly, err := n.attached(req.GetVolumeId(), req.GetPublishContext())
	if err != nil {
		return nil, toStatus(err)
	}
	defer data.Close()
	if readOnly {
		flags |= mount.ReadOnly
	}
	if err := n.bind(data, req.GetStagingTargetPath(), flags); err != nil {
		return nil, toStatus(err)
	}
	return &csi.NodeStageVolumeResponse{}, nil
```
```go
// bind shows the folder at path, unless it is there already.
func (n *Node) bind(data *os.File, path string, flags mount.Flags) error {
	want, err := mount.Identify(data)
	if err != nil {
		return err
	}
	at, err := n.Mounts.Look(path)
	switch {
	case err != nil:
		return err
	case !at.Exists:
		return status.Errorf(codes.InvalidArgument, "%s does not exist", path)
	case !at.Mounted:
		return n.Mounts.Bind(data, path, flags)
	case at.Dir != want:
		return fmt.Errorf("%s has a mount of something else: %w", path, store.ErrConflict)
	case at.Flags&flags != flags || (at.Flags^flags)&mount.ReadOnly != 0:
		return fmt.Errorf("%s is mounted with other options: %w", path, store.ErrConflict)
	}
	return nil
}
```

The second function is the whole idempotency of the node: missing, free, ours, somebody else's, or ours with other options. Each case has one answer.

Publishing has one more step at the end:

```go
	if err = n.Mounts.Mkdir(req.GetTargetPath()); err == nil {
		err = n.bind(data, req.GetTargetPath(), flags)
	}
	if err != nil {
		if left := n.undo(req.GetVolumeId(), req.GetTargetPath()); left != nil {
			err = fmt.Errorf("%w: %w (after %v)", store.ErrLeftover, left, err)
		}
		return nil, toStatus(err)
	}
	return &csi.NodePublishVolumeResponse{}, nil
}

// undo removes what a failed publish made. It takes only empty folders, so the data of a pod stays.
func (n *Node) undo(id, target string) error {
	at, err := n.Mounts.Look(target)
	switch {
	case errors.Is(err, mount.ErrPath):
		err = nil // nothing was made outside
	case err != nil || at.Mounted:
		return err // a mount here is from an earlier call, and that call has succeeded
	default:
		err = n.Mounts.Rmdir(target)
	}
	if ephemeralID.MatchString(id) {
		if left := n.Scratch.Remove(id); !errors.Is(left, os.ErrNotExist) {
			err = errors.Join(err, left)
		}
	}
	return err
}
```

If the mount fails, everything that this call made is removed before the error is returned. The reason is the rule for error codes: the kubelet takes `INTERNAL` as "nothing happened". For an inline volume (below) that includes the volume's new folder on the node, because the kubelet will not call `NodeUnpublishVolume` for it. `undo` removes only empty folders. If there is data from before a restart of the node, it stays, and the code becomes `ABORTED`, so the kubelet cleans up later.

> [!warning] Formatting a disk
> A driver for disks has to decide in `NodeStageVolume` whether to format. "The tool found no file system" is not enough, because a read error looks the same. Format only when the tool says clearly that the device is empty. The Go module `k8s.io/mount-utils` has this logic in `FormatAndMount`. Do not write it yourself.

### Access modes

The specification knows more modes than Kubernetes. Which one arrives depends on you:

| Claim | With `SINGLE_NODE_MULTI_WRITER` | Without |
|---|---|---|
| `ReadWriteOnce` | `SINGLE_NODE_MULTI_WRITER` | `SINGLE_NODE_WRITER` |
| `ReadWriteOncePod` | `SINGLE_NODE_SINGLE_WRITER` | `SINGLE_NODE_WRITER` |
| `ReadOnlyMany` | `MULTI_NODE_READER_ONLY` | the same |
| `ReadWriteMany` | `MULTI_NODE_MULTI_WRITER` | the same |

Two layers enforce them. The controller guards nodes, in `ControllerPublishVolume`. The node service guards pods. With `SINGLE_NODE_SINGLE_WRITER`, a second target path on the same node must be refused with `FAILED_PRECONDITION`:

```go
	if err == nil && !severalTargets(req.GetVolumeCapability().GetAccessMode().GetMode()) {
		var others []string
		others, err = n.Mounts.Twins(staging)
		others = slices.DeleteFunc(others, func(p string) bool { return p == req.GetTargetPath() })
		if len(others) > 0 {
			err = status.Errorf(codes.FailedPrecondition, "volume %s is already published at %s", req.GetVolumeId(), others[0])
		}
	}
```

`Twins` reads the kernel's mount table and lists every other place where the staged folder is visible. For a volume with several modes, the kubelet uses only the first one of the PersistentVolume (`csi_attacher.go`).

This driver mounts read-only when the mode is `MULTI_NODE_READER_ONLY`, when the attachment is read-only, or when the pod asks for it. It refuses `MULTI_NODE_SINGLE_WRITER`, because nothing here could stop a second writer. Refusing a mode is honest. Accepting one that you cannot guard is not.

### Going back

`NodeUnpublishVolume` and `NodeUnstageVolume` need only the ID and the path. They must not ask the storage for anything. The volume may be deleted, the storage may be away, and the node must still be able to clean up. That is why the driver looks up no volume there.

If a process still uses the mount, the kernel says `EBUSY`, the driver returns an error, and the kubelet repeats. That is right. The mount is not free, and nobody should believe that it is.

### Inline volumes

An **ephemeral inline volume** is written directly into a pod. There is no claim, no PersistentVolume and no controller. The only calls are `NodePublishVolume`, which must create the volume, and `NodeUnpublishVolume`, which must delete it. The driver tells them apart by a key that the kubelet adds when `podInfoOnMount` is on:

```go
// scratch makes the folder of an ephemeral volume. This one call has to do what create, attach and stage do otherwise.
func (n *Node) scratch(id string, attributes map[string]string) (*os.File, error) {
	if !ephemeralID.MatchString(id) {
		return nil, invalid("%q is not the ID of an ephemeral volume", id)
	}
	for key := range attributes {
		if !slices.Contains(podInfo, key) {
			return nil, invalid("unknown volume attribute %q", key) // the author of the pod wrote it
		}
	}
	if err := n.Scratch.Mkdir(id, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	return n.Scratch.Open(id)
```

(The closing brace is cut.) Two warnings:

- **The attributes come from the author of the pod**, not from an administrator. The CSI documentation says that such a driver is "not suitable" if attributes "should be restricted to an administrator". A path, a server name or a pool in an attribute would let any user of a namespace choose it. This driver accepts none.
- **At unpublish time you have only the ID.** The kubelet makes it from the pod's UID and the volume's name: `csi-` and 64 hexadecimal digits. The driver checks that form before it deletes anything. No ID of a persistent volume of this driver looks like that.

### Statistics and health

`NodeGetVolumeStats` feeds the metrics `kubelet_volume_stats_*`. Return `NOT_FOUND` if the volume is not at that path. For this driver the numbers are those of the whole pool, because folders share one file system. That is another reason to prefer one file system per volume.

`NodeGetVolumeHealth` is alpha in the specification, and the kubelet calls it only with the feature gate `CSIVolumeHealth`, which is alpha and off in v1.38. An empty list means that no problem is known. A typical entry is:

```go
		health.HealthStatuses = []*csi.VolumeHealth_VolumeHealthEntry{{
			Status: csi.VolumeHealthErrorType_INACCESSIBLE, Reason: "PoolNotAvailable", Message: err.Error(),
		}}
```

## Telling Kubernetes how to treat you

The CSIDriver object is a set of answers that Kubernetes needs before it calls you. It has the driver's name, and you ship it with the driver:

```yaml
apiVersion: storage.k8s.io/v1
kind: CSIDriver
metadata:
  name: shelf.csi.example.com
spec:
  attachRequired: true
  podInfoOnMount: true
  storageCapacity: true
  fsGroupPolicy: File
  seLinuxMount: false
  volumeLifecycleModes: ["Persistent", "Ephemeral"]
```

| Field | Question it answers | Choose |
|---|---|---|
| `attachRequired` | Must Kubernetes wait for an attachment? | `false` only if you have no `ControllerPublishVolume`. Immutable. If the whole object is missing, the answer is yes |
| `podInfoOnMount` | Do you want to know the pod? | `true` if you serve inline volumes, or keep an audit log |
| `volumeLifecycleModes` | Persistent, inline, or both? | `Ephemeral` only if every user may use it. Immutable |
| `storageCapacity` | Should the scheduler look at capacity? | `true` once the provisioner runs with `--enable-capacity`. Before, pods wait |
| `fsGroupPolicy` | May the kubelet change owners? | See below |
| `seLinuxMount` | Can each volume be mounted with its own label? | See below |
| `tokenRequests` | Do you need a token of the pod's service account? | Only with a backend that knows workload identity |
| `serviceAccountTokenInSecrets` | Where does that token go? | `true` for new drivers. Stable since v1.36 |
| `requiresRepublish` | Call `NodePublishVolume` again and again? | Only if the content must be renewed, as with tokens |
| `preventPodSchedulingIfMissing` | Keep pods from nodes without this driver? | `true` helps on fresh nodes. Beta, on by default since v1.37 |

### fsGroup

A new volume belongs to root. A container that runs as another user cannot write to it. The pod's `fsGroup` solves this, and the policy says who does the work:

- **`File`**: the kubelet changes group and permissions after your publish call, for every access mode. Right for folders and for disks.
- **`ReadWriteOnceWithFSType`**: the default. It happens only if the volume has an `fsType` and the mode `ReadWriteOnce`. This driver has no `fsType`, so with the default nothing would happen, and pods without root would fail.
- **`None`**: nothing happens. Right for shares where the server decides about owners.

With the node capability `VOLUME_MOUNT_GROUP` you get the group in the request and must apply it yourself, for example as a mount option. The kubelet then changes nothing.

In the integrated test, the driver creates the data folder with mode 0755, and after the mount it had `dgrwxrwxr-x`. That was the kubelet's own code after `NodePublishVolume`.

### SELinux

On a system with SELinux, each file has a label, and a container may touch only files with a fitting one. Without help, the runtime changes the label of every file at each start. With `seLinuxMount: true`, the kubelet instead adds one mount option `context=...` to your calls, and all files get the label at once.

This works only if every volume is a file system of its own. The kernel keeps one such label per file system. For folders of one file system it is impossible, so the value here is `false`. The API's description says the same: `false` is "typical for volumes that represent subdirectories of a bigger shared filesystem". Since v1.37 the option is used for all access modes. If you say `true`, you must pass the option on, and both stage and publish must accept it. This part was not tested here.

### Secrets

There are two kinds. A secret for the **whole driver**, such as the storage system's API key, is an ordinary Secret mounted into the driver's pod. A secret **per class or volume** goes through CSI. The administrator names it in the StorageClass, the sidecar or the kubelet reads it, and it arrives in the field `secrets` of a call:

| StorageClass parameter prefix | Arrives in | Read by |
|---|---|---|
| `csi.storage.k8s.io/provisioner-secret-` | `CreateVolume`, `DeleteVolume` | external-provisioner |
| `csi.storage.k8s.io/controller-publish-secret-` | `ControllerPublishVolume` and back | external-attacher |
| `csi.storage.k8s.io/controller-expand-secret-` | `ControllerExpandVolume` | external-resizer |
| `csi.storage.k8s.io/node-stage-secret-` | `NodeStageVolume` | kubelet |
| `csi.storage.k8s.io/node-publish-secret-` | `NodePublishVolume` | kubelet |
| `csi.storage.k8s.io/node-expand-secret-` | `NodeExpandVolume` | kubelet |

Each prefix is completed with `name` and `namespace`. The sidecars' RBAC examples leave the rule for Secrets out, so add it only when you need it, and prefer named Secrets in one namespace. The calls back, `NodeUnstageVolume` and `NodeUnpublishVolume`, carry no secrets. If your storage needs a login to disconnect, you must keep what you need on the node.

**Do not log requests.** Secrets are marked in the interface definition, and the library `protosanitizer` removes them. That is not enough. Mount flags "MAY contain sensitive information" and have no such mark, and in `volume_context` the kubelet may send tokens. This driver logs a few chosen fields and never a whole message:

```go
		attrs := []any{"method", method, "code", status.Code(err).String(), "took", took.Round(time.Microsecond)}
		if r, ok := req.(interface{ GetVolumeId() string }); ok {
			attrs = append(attrs, "volume", r.GetVolumeId())
		}
```

(The next two fields, `name` and `target`, follow the same pattern.) A test sends a password as a secret, as a token in `volume_context` and as a mount flag, and searches the log and the error message for it.

## Sidecars: who calls what

You write no code for the Kubernetes API. The CSI project maintains programs that watch the API and call your socket. You run them next to your driver. These are the newest releases on 2026-12-31. None of them is built against the v1.38 libraries yet, but all of them worked with a v1.38.0 API server in the test here.

| Sidecar | Version | Watches | Calls |
|---|---|---|---|
| external-provisioner | v6.4.1 | Claims, volumes | `CreateVolume`, `DeleteVolume`, `GetCapacity` |
| external-attacher | v4.13.1 | VolumeAttachments | `ControllerPublishVolume`, `ControllerUnpublishVolume`, `ListVolumes` |
| external-resizer | v2.3.1 | Claims that grow | `ControllerExpandVolume`, `ControllerModifyVolume` |
| external-snapshotter | v8.7.1 | VolumeSnapshotContents | `CreateSnapshot`, `DeleteSnapshot`, `ListSnapshots` |
| node-driver-registrar | v2.18.1 | Nothing. It serves the kubelet | `GetPluginInfo` |
| livenessprobe | v2.20.1 | Nothing. It answers HTTP | `Probe` |

The stage, publish, expand, statistics and health calls on the node come from the kubelet itself, over the same socket. The snapshot controller, with the snapshot CRDs, is **not** yours. It belongs to the cluster and must exist only once.

### Flags that matter

- **`--timeout`** is the time for one CSI call. The provisioner's default is 10 seconds in the code. If creating takes longer, a timeout is not an error, but the log looks like one. Set it above the usual duration.
- **`--leader-election`** is needed as soon as two copies can exist, and during an update of a Deployment they can.
- **`--enable-capacity`** with `--capacity-ownerref-level=2` makes the Deployment the owner of the CSIStorageCapacity objects: pod, ReplicaSet, Deployment. If you delete the driver, they go too.
- **`--http-endpoint`** gives metrics and a health check for the leader election.

### RBAC

RBAC (role-based access control) must cover all sidecars that share the service account. The rules here are the union of the examples in the sidecars' repositories, without Secrets:

| Resource | Verbs beyond reading | Who needs it |
|---|---|---|
| `persistentvolumes` | `create`, `patch`, `delete` | provisioner; `patch` also attacher and resizer |
| `persistentvolumeclaims` | `update` | provisioner |
| `persistentvolumeclaims/status` | `patch` | resizer |
| `volumeattachments`, `volumeattachments/status` | `patch` | attacher |
| `volumesnapshotcontents` and its `status` | `update`, `patch` | snapshotter |
| `volumesnapshots` | `update` | provisioner, for a finalizer |
| `events` | `create`, `update`, `patch` | all |
| `leases`, `csistoragecapacities` in the own namespace | all | leader election, provisioner |
| `pods`, `replicasets` in the own namespace | `get` | provisioner, to find the owner |

The integrated test ran all controller sidecars with a token of exactly this service account. A missing rule would have stopped them. **The node pod gets no rights at all**, not even a token. A stolen token from one node would otherwise reach the volumes of the whole cluster. Some drivers read Node objects for the topology. Take that from the environment or from a local file if you can.

## Deployment

### The controller

```yaml
kind: Deployment
metadata:
  name: shelf-controller
  namespace: shelf-system
spec:
  replicas: 2
  selector:
    matchLabels: {app: shelf-controller}
  template:
    metadata:
      labels: {app: shelf-controller}
    spec:
      serviceAccountName: shelf-controller
      priorityClassName: system-cluster-critical
      containers:
      - name: driver
        image: registry.example.com/shelfd:1.0.0
        args:
        - -mode=controller
        - -data-dir=/srv/shelf
        - -metrics-address=:9090
        env:
        - {name: CSI_ENDPOINT, value: "unix:///csi/csi.sock"}
        ports:
        - {name: metrics, containerPort: 9090}
        - {name: healthz, containerPort: 9808}
        livenessProbe:
          httpGet: {path: /healthz, port: healthz}
          initialDelaySeconds: 10
          periodSeconds: 10
          timeoutSeconds: 5
          failureThreshold: 6
        volumeMounts:
        - {name: socket, mountPath: /csi}
        - {name: data, mountPath: /srv/shelf, mountPropagation: HostToContainer}
      - name: provisioner
        image: registry.k8s.io/sig-storage/csi-provisioner:v6.4.1
        args:
        - --csi-address=/csi/csi.sock
        - --leader-election
        - --timeout=60s
        - --enable-capacity
        - --capacity-ownerref-level=2
        - --http-endpoint=:8081
```

(The other sidecars look like the provisioner.) All containers share an `emptyDir` for the socket. The controller needs no privileges, no host network and no fixed node. It needs only its storage. In this example that is a folder of the host, so every node that may run the controller must have it.

The **liveness probe** is written on the driver's container although another container answers it. This way the driver is restarted, and not the messenger. Be generous with the threshold: a restart in the middle of slow work helps nobody.

### The node

```yaml
      - name: driver
        image: registry.example.com/shelfd:1.0.0
        args:
        - -mode=node
        - -data-dir=/srv/shelf
        - -kubelet-dir=/var/lib/kubelet
        - -ephemeral-dir=/ephemeral
        - -node-id=$(NODE_NAME)
        - -pool=pool-a
        - -max-volumes=50
        env:
        - {name: CSI_ENDPOINT, value: "unix:///csi/csi.sock"}
        - name: NODE_NAME
          valueFrom: {fieldRef: {fieldPath: spec.nodeName}}
        ports:
        - {name: healthz, containerPort: 9808}
        livenessProbe:
          httpGet: {path: /healthz, port: healthz}
          initialDelaySeconds: 10
          periodSeconds: 10
          timeoutSeconds: 5
          failureThreshold: 6
        securityContext:
          privileged: true
        volumeMounts:
        - {name: socket, mountPath: /csi}
        - {name: kubelet, mountPath: /var/lib/kubelet, mountPropagation: Bidirectional}
        - {name: data, mountPath: /srv/shelf, mountPropagation: HostToContainer}
        - {name: ephemeral, mountPath: /ephemeral}
      - name: registrar
        image: registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.18.1
        args:
        - --csi-address=/csi/csi.sock
        - --kubelet-registration-path=/var/lib/kubelet/plugins/shelf.csi.example.com/csi.sock
        volumeMounts:
        - {name: socket, mountPath: /csi}
        - {name: registration, mountPath: /registration}
```

(The liveness probe container is cut.) Every mount has one job:

| Mount | On the host | Why |
|---|---|---|
| `/csi` | `/var/lib/kubelet/plugins/<driver name>` | The socket. The kubelet opens it from the host, so it cannot be an `emptyDir` |
| `/registration` | `/var/lib/kubelet/plugins_registry` | Here the **registrar** makes its own socket. The kubelet watches this folder, connects and learns the name and the path of the driver's socket |
| `/var/lib/kubelet` | the same path | Here you mount. The path must be equal inside and outside, because the kubelet sends absolute paths |
| `/srv/shelf` | the storage | `HostToContainer`, so that a file system that is mounted on the host later becomes visible inside. This driver opens `/srv/shelf` once, at its start. It sees a later mount on a pool's folder, but one on `/srv/shelf` itself only after a restart |
| `/ephemeral` | a folder of the driver | Data of inline volumes. It is not next to the socket, because the specification forbids that |

**`--kubelet-registration-path`** is the path of the driver's socket *on the host*. `--csi-address` is the same socket *in the container*. Mixing them up is the most common reason for a driver that runs and is not registered.

**`Bidirectional`** makes your mounts leave the container. Each container has its own mount namespace, and by default a mount made there stays there. The driver would report success, and the pod would see an empty folder. The test shows it with two mount namespaces: with a shared mount the host sees the volume, with a private one it does not, and the driver cannot tell the difference. Kubernetes allows this only for privileged containers.

**Privileged** also means that the driver's container can do everything on the node. Keep its image small, and keep everything that needs no privileges out of it.

**The toleration for everything** is deliberate. A node with a taint can still have pods with volumes, and they need the driver to unmount. `system-node-critical` keeps the driver from being evicted before them.

This simple driver has the pool as a fixed argument. With several pools you need one DaemonSet with a node selector per pool, or a lookup on the node.

## Testing

### csi-sanity

`csi-sanity` is a program of the CSI project. It connects to a socket, reads the capabilities, and tests what was announced: missing fields, repeated calls, incompatible repetitions, unknown IDs, limits, and the order of a volume's life. It needs no Kubernetes.

```go
func TestSanity(t *testing.T) {
	m := newMachine(t)
	m.startShelfd(t, "-max-volumes=3")
	summary, failed, ok := m.sanity(t, "-csi.testnodevolumeattachlimit")
	t.Log(summary)
	if !ok {
		t.Errorf("%q\n%s", failed, m.log.String())
	}
	if left := lab.Mounts(t, m.kubelet); len(left) > 0 {
		t.Errorf("still mounted: %q", left)
	}
}
```

```text
stage1    Ran 101 of 108 Specs    3 Passed | 98 Failed | 1 Pending |  6 Skipped
stage2    Ran  57 of 108 Specs    8 Passed | 49 Failed | 1 Pending | 50 Skipped
shelfd    Ran  80 of 108 Specs   80 Passed |  0 Failed | 1 Pending | 27 Skipped
```

(Shortened. The line of `stage2` changes from run to run, because its leftovers break whatever comes next. The other two did not change when I repeated them.) The 27 skipped ones belong to capabilities that this driver does not announce, such as group snapshots and `ControllerModifyVolume`. The pending one is switched off by the suite itself.

Run it early and in every build. It takes less than a second here, and it knows the details of the specification better than you do. Three settings to know: `-csi.mountdir` and `-csi.stagingdir` must lie in the folder that your guard allows, `-csi.testvolumesize` is 10 GiB by default, and the limit per node is tested only with `-csi.testnodevolumeattachlimit`.

### What it does not test

The program `paper` in this chapter's code is the same driver with one part replaced: instead of mounting, it writes into a map what it should have mounted.

```go
func (p *paper) Bind(src *os.File, path string, flags mount.Flags) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	id, err := mount.Identify(src)
	p.book[path] = mount.Point{Exists: true, Mounted: true, Flags: flags, Dir: id}
	return err
}
```

```text
paper     Ran  79 of 108 Specs   79 Passed |  0 Failed | 1 Pending | 28 Skipped
```

**A driver that mounts nothing passes.** (It ran without the limit test, hence 79 and not 80.) The suite checks answers, not effects. In the same way it does not notice that:

- the size of a volume is not enforced,
- data is missing in a restored snapshot,
- a read-only volume can be written,
- something is left behind after a crash,
- two calls at the same moment make two volumes,
- the mount is not visible outside the container,
- a password is in the log.

You need tests of your own for each of these. In this chapter's code they are: writing through every mount, killing at every step, 20 to 30 parallel calls, two mount namespaces, and a search in the log.

### Mounting in tests without root

Linux lets an ordinary user create a user namespace, and mount inside it. The test program starts itself again with `CLONE_NEWUSER`, `CLONE_NEWNS` and `CLONE_NEWPID`, makes all mounts private, and moves into a new, nearly empty root file system with `pivot_root`. The folders of the machine then do not exist for the test. Before that, it checks that it is not in the machine's own mount namespace, and stops if it is. A mount test that runs by mistake as root on a real node can unmount the volumes of running pods.

The limits: only one user ID exists in such a namespace, so changes of owners cannot be tested, and block devices cannot be mounted.

### With the real parts of Kubernetes

The last test joins the driver with the real parts of v1.38.0 that touch storage. The test reads the manifests of this chapter and starts their containers as plain processes with the same arguments, except for paths and ports. It then creates a claim and a pod, writes, kills both copies of the driver, writes while they are dead, starts them again, grows the claim, deletes the pod, takes a snapshot, deletes the claim, restores the snapshot, and reads the data back. These are the calls that the two copies of the driver logged for the first half:

```text
20:04:36.114 node-1     NodeGetInfo
20:04:36.422 controller CreateVolume
20:04:37.516 controller ControllerPublishVolume
20:04:37.519 controller ControllerPublishVolume
20:04:37.727 node-1     NodePublishVolume            the inline volume
20:04:38.242 node-1     NodeStageVolume
20:04:38.244 node-1     NodePublishVolume
                                                     both drivers killed and started again
20:04:38.711 controller ControllerExpandVolume
20:04:38.847 node-1     NodeExpandVolume
20:04:38.943 node-1     NodeUnpublishVolume
20:04:38.943 node-1     NodeUnpublishVolume
20:04:39.044 node-1     NodeUnstageVolume
20:04:39.599 controller ControllerUnpublishVolume
20:04:39.992 controller CreateSnapshot
20:04:40.708 controller DeleteVolume
20:04:40.713 controller DeleteVolume
```

(Calls for capabilities, names, lists and capacity are cut, and the remarks on the right are added.) `ControllerPublishVolume` and `DeleteVolume` came twice within milliseconds, with nothing broken. Repetition is not a rare accident. It is ordinary traffic.

**What this proves:** the sidecars accept the driver's answers, the RBAC rules are sufficient, the scheduler uses the topology and the capacity, the kubelet's code can register the driver, mount, apply `fsGroup`, grow and unmount, and a killed driver is no problem for it.

**What it does not prove:** that a container sees the volume, that mount propagation works in your runtime, that the images start with these security settings, that a node reboot is survived, and anything about a second node. For that you need a cluster, and there the storage end-to-end tests of Kubernetes. They can be run against any driver with a description file (`test/e2e/storage/external`).

## When things break

| Event | What happens | What the driver must do |
|---|---|---|
| Controller killed | The sidecars lose the connection. They end or reconnect, and repeat | Continue from the record on disk |
| Node driver killed | Pods keep running. Their mounts belong to the kernel, not to the driver. New mounts and unmounts wait | Look at the kernel first |
| Node restarts | All mounts are gone, folders may remain. The kubelet stages and publishes again | Treat an empty target folder as normal |
| Call times out | The caller repeats, maybe while the first one runs | `ABORTED`, or join the running work |
| Storage away | Calls fail with `UNAVAILABLE` | Never answer "not found". Let unmounts work |
| Node dead, forced detach | `ControllerUnpublishVolume` without any node call before | Obey. Cut the node off in the storage if you can |
| The same call for a deleted volume | `DeleteVolume` again, days later | `OK` |

The exception to the second row is a driver that serves its file system itself, for example with FUSE (file systems in user space) as a child process. If such a driver's pod stops, all its volumes on the node break. These drivers put the serving process into another pod or a service of the host.

**Forced detach is where data is lost.** Kubernetes detaches from a node that does not answer, after a waiting time or when an administrator says so. If the node is only cut off from the control plane, its pod may still write, while a new pod starts elsewhere with the same volume. Only the storage can prevent that, by refusing the old node. This is called **fencing**. This driver has half of it: the token stops the old node from mounting again, but nothing stops an existing mount. A disk that is detached by the storage, or a reservation on a shared disk, does it completely.

## Upgrading a driver while volumes are in use

An update replaces the pods of the driver, not the volumes. For a driver with kernel mounts, running pods do not notice it.

**On a node**, the old pod stops first. When the registrar gets `SIGTERM`, it removes its socket. The kubelet notices, forgets the driver, and removes it from the CSINode object. Until the new pod has registered:

- new pods with your volumes wait on this node. The kubelet repeats, because a missing driver is a transient error for it;
- pods that are deleted cannot finish, because their volumes cannot be unmounted;
- the scheduler sees no volume limit for your driver, and the provisioner finds no topology for the node and retries.

So keep the gap short: small images, a quick start, `maxUnavailable` for only a part of the nodes. **Do not unmount when you stop.** The documentation for `Bidirectional` says that containers must destroy their mounts on termination. For a CSI driver the opposite is right, since pods still use the mounts.

**What must stay compatible**, because it is stored outside of your program:

| Stored where | Content |
|---|---|
| PersistentVolume | Driver name, `volumeHandle`, `volumeAttributes`, topology keys. Immutable |
| VolumeAttachment | `publish_context` |
| VolumeSnapshotContent | Snapshot IDs |
| Storage system | Your records |
| Kernel of each node | Mounts that the old version made |

The new version must unstage what the old one staged. Test exactly that: stage with the old binary, stop it, unpublish and unstage with the new one. If you move a volume's data into a new form, do it in `NodeStageVolume` or in the controller, and remember that a rollback brings the old version back.

**Order:** first CSIDriver and RBAC, then the nodes, then the controller, if the new controller hands out something that old nodes do not understand. Between the two, versions are mixed. During the update of a Deployment, two versions of the controller can run at once. Leader election protects the sidecars' work, but your own background work, such as a sweep, needs its own locks.

**Removing a driver** has one rule: first the volumes, then the driver. Without it nothing can be unmounted, detached or deleted, and the objects hang on their finalizers.

## Metrics

You get much for free. The kubelet has `csi_operations_seconds` for the calls on the node, and each sidecar has `csi_sidecar_operations_seconds`, both with the method, the driver name and the gRPC code. They measure what the caller sees. What only you know has to come from you:

```go
// Collect reads the pools at scrape time. A pool that is away has no value, so an alert can use absent().
func (m *Metrics) Collect(ch chan<- prometheus.Metric) {
	m.calls.Collect(ch)
	pools, _ := m.store.Pools()
	for _, p := range pools {
		if free, err := m.store.Free(p); err == nil {
			ch <- prometheus.MustNewConstMetric(m.free, prometheus.GaugeValue, float64(free), p)
		}
	}
}
```

The histogram `m.calls` counts from the inside. If the caller counts more calls than you, some never reached you. The free space is what an alert needs, days before the first claim fails.

Do not use volume IDs or claim names as labels. Each new claim would make a new time series for ever.

## Worked examples

> [!info] These examples use real output
> The commands' output comes from the tests of this chapter. Paths are shortened to `/k` for the kubelet's folder, and IDs are cut.

### Example 1: read three mounts

A pod has a claim and an inline volume. On the node, the kernel lists three mounts:

```text
/k/pods/4f959eb5-.../volumes/kubernetes.io~csi/scratch/mount
/k/plugins/kubernetes.io/csi/shelf.csi.example.com/0ce6e254.../globalmount
/k/pods/4f959eb5-.../volumes/kubernetes.io~csi/pvc-cb94cb50-.../mount
```

The first is the inline volume: published and never staged. The second is the staging mount. Its folder name is the SHA-256 hash of the volume handle, so it does not contain the pod. Here the handle is `pool-a.0db62a3c81d592085913c34e701da835`, and `printf '%s' <handle> | sha256sum` gives the folder's name. The third is the same folder again, for this pod. A second pod on this node would add a line like the third, and none like the second. If you find a `globalmount` and no line in `pods/`, the volume was not unstaged. Look for errors of `NodeUnstageVolume` in the kubelet's log.

### Example 2: one missing answer

The first versions of the integrated test did not give the kubelet code the labels of the node. The scheduler had placed the pod, the attachment was done, and then:

```text
MountVolume.NodeAffinity check failed for volume "pvc-12c36a11-..." : no matching NodeSelectorTerms
```

The kubelet checks the volume's node affinity itself before it mounts. The label `shelf.example.com/pool` comes from `NodeGetInfo`. If you see this message in a cluster, the node has lost the label, or the driver now reports another topology than when the volume was created. Topology is part of your stored format.

### Example 3: the limit that nobody told the scheduler

A driver has a limit of 25 disks per machine and returns `max_volumes_per_node: 0`, because the author did not know the number. The scheduler places pod number 26. `ControllerPublishVolume` answers `RESOURCE_EXHAUSTED`. The pod hangs in `ContainerCreating`, because the scheduler's decision is final. With the right number in `NodeGetInfo`, the pod would have gone to another node. (If the CSIDriver sets `nodeAllocatableUpdatePeriodSeconds`, the kubelet asks for the limit again and marks the pod as `Failed`, see [[03 - CSI and How Storage Drivers Work]].) This example is derived from the code and was not run. The driver's own check is tested: with eight parallel attachments and two slots, exactly two succeed.

### Example 4: how large may the claim be?

A pool has 5 MiB. One volume has 4 MiB.

| Call | Answer |
|---|---|
| `GetCapacity` for the pool | 1 MiB |
| `CreateVolume` with 4 MiB, this pool preferred, another allowed | A volume in the other pool |
| `CreateVolume` with 4 MiB, only this pool allowed | `RESOURCE_EXHAUSTED` |

The last answer makes the provisioner return the pod to the scheduler. All three are in the test `TestTopologyAndCapacity`.

## Good practice

- **Documented: make every call idempotent.** The specification demands it for each. Test it by calling everything twice, then in parallel, then with a kill in between.
- **Documented: treat secrets as sensitive, and mount flags too.** Test it by sending a known word and searching for it in logs, errors and events.
- **Documented: use leader election when several copies of the controller run** (CSI developer documentation, "Deploying"). Test it by killing the leader during a slow creation.
- **Documented: do not offer inline volumes for persistent storage** without a policy that restricts their use (same documentation, "Pod Inline Volume Support").
- **Rule of thumb: return a final code only from one place**, a function like `toStatus` that knows all errors of the lower layers. Scattered codes are never consistent. Test it with a table of errors and codes.
- **Rule of thumb: prefer a kernel or storage primitive that is atomic over a repair step.** Test it with the kill at every step.
- **Rule of thumb: ask the kernel what is mounted at every call.** A cache is wrong after the first crash. Test it with a restart between any two calls.
- **Rule of thumb: refuse unknown parameters, options and modes.** A clear error on the first day is cheaper than a wrong volume after a year. Test it with a typing error in a StorageClass.
- **Rule of thumb: give the driver two folders as flags and nothing else**, and refuse every path outside. Test it with `..`, links, an empty string and `/`.
- **Rule of thumb: keep the storage out of `Probe`.** Test it by taking the storage away and counting restarts.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Two volumes in the storage for one claim | IDs are not derived from the name, and a call was repeated | Derive or look up the ID by the name |
| Volumes without an owner after failed claims | A final code although something was created | Clean up first, or return `ABORTED` |
| Deleted claims, but the space stays used | `DeleteVolume` answered `OK` while the storage was not reachable | Prove that the storage is there before "not found" |
| Pod sees an empty folder, driver logs success | No `Bidirectional`, or another path inside than outside | Correct the mount in the DaemonSet |
| Driver runs, but the CSINode object does not list it | Wrong `--kubelet-registration-path`, or `NodeGetInfo` fails | Compare the path with the host. Read the registrar's log |
| `driver name ... not found in the list of registered CSI drivers` | The driver's pod is not on this node, or is being updated | Start it. The kubelet repeats by itself |
| Pod without root cannot write | `fsGroupPolicy` is the default and there is no `fsType`, or the pod has no `fsGroup` | Set the policy to `File` |
| Pod stays in `Terminating`, unmount reports "busy" | A process still has a file open on the volume | Find the process. Do not unmount lazily |
| Driver restarts every minute while the storage is away | `Probe` asks the storage | Answer from memory |
| Slow creation never ends | The work stops with the call's timeout | Let the work outlive the call, and raise `--timeout` |
| A claim cannot be reduced after a growth that is too large | The driver returns `RESOURCE_EXHAUSTED` from `ControllerExpandVolume` | Return `OUT_OF_RANGE` |
| Pods wait with "did not have enough free storage" on a new driver | `storageCapacity: true` before any CSIStorageCapacity object exists | Wait for the first poll, or check the provisioner's flags |

## Debugging

Go along the chain and find the first link that is missing:

1. **Is the driver registered on the node?** `kubectl get csinode <node> -o yaml` must list it with `nodeID`, topology keys and limit.
2. **Is there a volume?** `kubectl describe pvc <name>` shows the provisioner's events with your error message.
3. **Is it attached?** `kubectl get volumeattachment`, and `status.attachError` in it.
4. **Is it mounted?** `kubectl describe pod <name>` shows `FailedMount` with the text of your error. In the driver's log, look for the volume's ID.
5. **What does the kernel say?** On the node, `findmnt` with the paths of example 1. Then the same inside the driver's container. If the two differ, it is propagation.

Raise the verbosity of a sidecar to `--v=5` to see each call and answer with secrets removed. To call the driver by hand, use a gRPC client on the socket on a test node. Do not call `NodeUnpublishVolume` or `DeleteVolume` by hand in production: Kubernetes does not learn of it.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Folders to share with the host | CSI developer documentation, "Deploying": the example mounts only `/var/lib/kubelet/pods` as `Bidirectional` | The staging path lies in `/var/lib/kubelet/plugins/kubernetes.io/csi/` (`makeDeviceMountPath` in `pkg/volume/csi/csi_attacher.go`) | With staging, share `plugins` as well, or the whole folder |
| Mounts at the end of a container | "Volumes", mount propagation: mounts "must be destroyed (unmounted) by the containers on termination" | The kubelet expects a CSI driver's mounts to stay, and continues with them after a driver restart | Do not unmount when you stop |
| `RESOURCE_EXHAUSTED` | The specification gives it one meaning per call | Final in the external-provisioner, uncertain in the kubelet, attacher, resizer and snapshotter | Return it only when nothing is left |
| Default of the provisioner's `--timeout` | README v6.4.1: 15 seconds | 10 seconds (`cmd/csi-provisioner/csi-provisioner.go`) | Always set it |
| Pod information | The comment on `podInfoOnMount` in the API lists four keys | The kubelet also sends `csi.storage.k8s.io/serviceAccount.name` (`getPodInfoAttrs` in `pkg/volume/csi/csi_util.go`). The CSI developer documentation lists it | A driver that refuses unknown attributes must know the fifth key |

## Checklist

- [ ] The driver's name, topology keys and ID format are final.
- [ ] Every announced capability has tests, and nothing else is announced.
- [ ] IDs come from the name, or the name is stored in the same step.
- [ ] A kill before any change, followed by the same call, gives the same result as no kill.
- [ ] An earlier attempt is found even if its source is gone.
- [ ] Work that is longer than a timeout goes on, and is found again.
- [ ] No final code leaves anything behind.
- [ ] A missing storage gives `UNAVAILABLE`, never `NOT_FOUND` or `OK`.
- [ ] Paths outside the configured folders are refused, also through links.
- [ ] No recursive delete touches a target or staging path.
- [ ] Unpublish and unstage work without the storage.
- [ ] No secret, mount flag or context is in the log.
- [ ] `csi-sanity` passes, and own tests check what it does not.
- [ ] The new version can unstage what the old version staged.
- [ ] The node pod has no API rights that it does not need.

## Try it yourself

Use a throwaway cluster on virtual machines that you can delete, or private namespaces as in the section on testing.

1. Replace `makeID` with a random ID. Which tests fail? Does `csi-sanity`?
2. Give each volume its own size limit with project quotas of XFS or ext4. Where do you set the quota, and what must `ControllerExpandVolume` do now?
3. Make the pool a loop-mounted file system on a virtual machine and unmount it while a pod uses a volume. Which calls still work?
4. Write an update test: stage with one build of the driver, change the format of `object.json`, and unstage with the next build.

## Sources

Read on 2026-12-31.

**CSI project**

- Container Storage Interface Specification, version 1.14.0: the GitHub repository `container-storage-interface/spec` at tag v1.14.0, `spec.md`, `csi.proto`. All quotations about CSI are from this file unless marked
- Kubernetes CSI Developer Documentation: the GitHub repository `kubernetes-csi/docs`, state of 2026-12-16, `book/src/`: `developing.md`, `deploying.md`, `ephemeral-local-volumes.md`, `support-fsgroup.md`, `secrets-and-credentials.md`, `pod-info.md`, `functional-testing.md`
- `csi-sanity`: the GitHub repository `kubernetes-csi/csi-test` at tag v5.7.0, `pkg/sanity/`, `cmd/csi-sanity/`
- Sidecars: the GitHub repositories `kubernetes-csi/external-provisioner` at tag v6.4.1 (`pkg/controller/controller.go`, `pkg/controller/topology.go`, `README.md`), `kubernetes-csi/external-attacher` at tag v4.13.1 (`pkg/attacher/attacher.go`), `kubernetes-csi/external-resizer` at tag v2.3.1 (`pkg/util/util.go`, `pkg/controller/expand_and_recover.go`), `kubernetes-csi/external-snapshotter` at tag v8.7.1 (`pkg/sidecar-controller/snapshot_controller.go`), `kubernetes-csi/node-driver-registrar` at tag v2.18.1, `kubernetes-csi/livenessprobe` at tag v2.20.1, and their `deploy/kubernetes/` folders for the RBAC rules
- `kubernetes-csi/csi-lib-utils` at tag v0.25.0: `rpc/common.go`, `metrics/metrics.go`
- `kubernetes-csi/csi-driver-host-path` at tag v1.19.0: `deploy/`

**Kubernetes documentation (v1.38)**

- Volumes, section on mount propagation, `/docs/concepts/storage/volumes/`
- Ephemeral Volumes, `/docs/concepts/storage/ephemeral-volumes/`
- Configure a Security Context for a Pod or Container, `/docs/tasks/configure-pod-container/security-context/`
- Kubernetes Metrics Reference, `/docs/reference/instrumentation/metrics/`

**Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0**

- `pkg/volume/csi/`: `csi_client.go`, `csi_attacher.go`, `csi_mounter.go`, `csi_plugin.go`, `csi_util.go`, `expander.go`, `nodeinfomanager/nodeinfomanager.go`
- `pkg/kubelet/volumemanager/`, `pkg/kubelet/pluginmanager/`, `pkg/controller/volume/`, `pkg/scheduler/framework/plugins/nodevolumelimits/csi.go`
- `staging/src/k8s.io/api/storage/v1/types.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

## Self-check questions

1. A driver creates a disk, fails to store its record, and returns `INTERNAL`. The user then deletes the claim. What is left, and which code would have been right?
2. Why does `CreateVolume` compare the existing volume with the request after the work, although it has just been made?
3. `DeleteVolume` must return `OK` for an unknown volume. What must a driver know before it may say so?
4. Your driver passes `csi-sanity`, but pods see empty folders. Name two places to look.
5. Why does the node service look at the kernel's mounts instead of keeping a list?
6. Why is `RESOURCE_EXHAUSTED` right for a full pool in `CreateVolume`, and wrong in `ControllerExpandVolume`?
7. The storage is away for an hour. What should `Probe`, `NodeUnpublishVolume` and `DeleteVolume` answer?
8. During an update of the DaemonSet, a pod on the node is deleted. What happens to it, and to the pods that keep running?

> [!success]- Answers
> 1. The disk is left. `INTERNAL` is final, so the provisioner believes that nothing exists and forgets the claim. Either the driver deletes the disk before it returns, or it returns `ABORTED`, and the provisioner keeps calling until the state is clear.
> 2. The work may have been started by an earlier call with other arguments. The repeated call joins it, and must find out if the result fits its own request.
> 3. That it can really see the storage. An empty folder, a wrong region or a missing permission looks like "not found".
> 4. Mount propagation in the DaemonSet, and the kubelet's folder, which must have the same path inside and outside. The suite checks only the driver's answers, inside the driver's own view.
> 5. The kernel's view is right after a crash, a restart and a reboot. A list has to be repaired after each of them.
> 6. For the provisioner the code is final, and it sends the pod to another node. For the resizer it is uncertain, so it repeats the same size, and the user cannot ask for less.
> 7. `Probe`: ready, because a restart does not help. `NodeUnpublishVolume`: `OK`, because it needs only the kernel. `DeleteVolume`: `UNAVAILABLE`.
> 8. It stays in `Terminating`, because its volume cannot be unmounted, until the new driver has registered. The others do not notice anything, because their mounts are in the kernel.

**Next:** [[03 - Writing a Cloud Controller Manager]]
