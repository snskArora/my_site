#kubernetes #internals

# Controllers

> [!abstract] What you will learn
> - How a controller is built: reflector, cache, event handlers, work queue and workers.
> - Why controllers act on the current state and not on events, and how they cope with a cache that is behind.
> - How leader election works with Lease objects, how long a failover takes, and what it does not guarantee.
> - What a delete request really does, how finalizers and owner references work, and why namespaces hang.
> - Which controllers ship with Kubernetes, what each one watches and writes, and what the cloud controller manager adds.
> - How to read the source of a real controller, and how to find the code behind any behaviour.

Most of the behaviour that people call Kubernetes comes from control loops. This sub-part explains how such a loop is built, how several copies of it take turns, how objects are deleted and cleaned up, and which loops a cluster contains. It ends with one complete controller, read function by function. It assumes the idea of the control loop from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]], and `resourceVersion`, `generation` and watches from [[04 - The Kubernetes API - Objects, Groups and Versions]].

## Reading order

1. [[01 - Controllers, Informers and the Reconciliation Loop]]: how does a change in the API become a call to a controller? What happens to a key that keeps failing?
2. [[02 - Leader Election and Leases]]: how does a standby take over, and after how long? Why can two leaders be active for a moment?
3. [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]: what is a stuck object waiting for? What do you skip when you remove a finalizer by hand?
4. [[04 - The Built-in Controllers and the Cloud Controller Manager]]: which controllers run in your cluster, and with which identity? What stops while no controller manager leads?
5. [[05 - Reading the Source - The Deployment Controller Line by Line]]: what does each function of the Deployment controller do in a rollout? How do you find the code behind an event or a field?

[[01 - Controllers, Informers and the Reconciliation Loop]] is the base for the whole sub-part. [[02 - Leader Election and Leases]] and [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]] are independent of each other. [[04 - The Built-in Controllers and the Cloud Controller Manager]] is a map: it links the mechanisms of the first three files to each concrete controller. [[05 - Reading the Source - The Deployment Controller Line by Line]] assumes the first file, and also [[04 - ReplicaSets and Deployments]] for the user's view of a rollout.

On a first pass, read the first file and the one on the object lifecycle, because stuck deletions are something every operator meets. Use the file on the built-in controllers as a reference. Leave leader election until you run several copies of your own controller, or need failover times. Skip the source walk unless you want to read or change Kubernetes code. If you do, read it with the source open.

## You are ready to move on when…

- You can draw the path from a watch event to a worker, and say what is in the queue.
- You can explain what level-triggered means, and why it forces a controller to be idempotent (safe to run twice).
- You can explain why one key is never processed by two workers at the same time.
- You can explain how long a standby waits before it takes over, and why the gap between two leaders is a margin and not a proof.
- You can describe background, foreground and orphan deletion, and the part the garbage collector plays in each.
- You can find out why a namespace stays in `Terminating`, starting from its conditions.
- You can explain why a controller can be registered and still not run.
- You can say what continues and what stops in a cluster that has no active controller manager.

## Where this part connects

- [[Kubernetes/07 Internals/01 API Server/_landing]] explains the server side of list, watch and conflicts.
- [[Kubernetes/07 Internals/04 Nodes/_landing]] covers the kubelet, which is a controller for one node, and the controllers that react to a failed node.
- [[Kubernetes/02 Workloads/_landing]] describes the Deployments, StatefulSets, DaemonSets and Jobs that these controllers manage.
- [[Kubernetes/04 Storage/_landing]] covers the volume controllers and volume protection.
- [[Kubernetes/08 Running Clusters/_landing]] covers how the elected components behave in a highly available control plane.
- [[Kubernetes/10 Extending Kubernetes/_landing]] shows how to write your own controllers and operators.

**Next:** [[01 - Controllers, Informers and the Reconciliation Loop]]
