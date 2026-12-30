#kubernetes #internals

# Internals

> [!abstract] What you will learn
> - What happens inside the API server between an incoming request and a stored object, function by function.
> - How etcd agrees on one order of writes, keeps old versions, and survives a crash or a lost member.
> - How controllers are built from informers, caches and work queues, and why they tolerate stale data.
> - How deletion, ownership and leader election really work.
> - What the kubelet and the container runtime do on a node, from a pod spec to running processes and back.
> - How the control plane notices a failed node, and what it does and does not do by itself.
> - How to go from a symptom, an event or a field to the source code that explains it.

This part opens the components that the earlier parts describe from the outside. It has four sub-parts, one for each area: the API server, the database behind it, the controllers, and the node. Most of it was read from the Kubernetes v1.38.0 source, and the files name the paths, so you can keep the code open while you read. It assumes [[Kubernetes/01 Foundations/_landing]] and [[Kubernetes/02 Workloads/_landing]]. You do not have to be a Go programmer to follow the explanations, but being able to read code helps.

## Reading order

1. [[Kubernetes/07 Internals/01 API Server/_landing]]: which steps does a request pass, and in which order? How are reads, watches and overload handled?
2. [[Kubernetes/07 Internals/02 etcd/_landing]]: when is a write safe? Why does the database grow, and how do you operate it for Kubernetes?
3. [[Kubernetes/07 Internals/03 Controllers/_landing]]: how does a controller learn about a change and act on it? What is an object that does not go away waiting for?
4. [[Kubernetes/07 Internals/04 Nodes/_landing]]: how does the kubelet turn a pod spec into processes? What happens when the node runs out of memory, or disappears?

The order follows the path of a write. The API server receives it, etcd stores it, controllers react to it, and a node carries it out. The strongest dependency is on the API server's watch: controllers and the kubelet both learn about changes through it. [[03 - Storage, Resource Versions and the Watch Cache]] explains the server side of a watch, and [[01 - Controllers, Informers and the Reconciliation Loop]] the client side. The etcd files and the storage file of the API server also explain each other, because a `resourceVersion` is an etcd revision.

You can skip this whole part on a first pass through the book and come back with a question. If you want only the core, read [[01 - The API Server Request Path]], [[01 - Controllers, Informers and the Reconciliation Loop]] and [[01 - The Kubelet - Architecture and the Sync Loop]]. If you operate clusters, add [[02 - etcd for Kubernetes - Data, Sizing and Operations]] and [[05 - Node Lifecycle, Heartbeats and Failure Handling]]. If you plan to write controllers, read the whole controllers sub-part.

## You are ready to move on when…

- You can trace one write from the HTTP request to etcd, and name the stages in order.
- You can explain when a client sees a conflict, and when the API server retries by itself.
- You can explain what a quorum is, and why a write waits for a disk on a majority of members.
- You can explain why an event is only a hint to a controller, and what the controller reads instead.
- You can say who must act before an object with a `deletionTimestamp` can disappear.
- You can explain why leader election does not guarantee a single active leader.
- You can describe the way from the kubelet's sync loop to a running process, and name the programs in between.
- You can explain why the control plane cannot tell a dead machine from a broken cable, and what follows for pods and volumes.
- You can find the code behind an event message or a feature gate.

## Where this part connects

- [[Kubernetes/01 Foundations/_landing]] gives the outside view of the same components.
- [[Kubernetes/02 Workloads/_landing]] describes the behaviour that the controllers and the kubelet produce.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] covers the scheduler, which is not repeated here.
- [[Kubernetes/06 Security/_landing]] covers the authentication, authorization and admission steps in depth.
- [[Kubernetes/08 Running Clusters/_landing]] uses this knowledge for high availability, upgrades, recovery and scale.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] uses these mechanisms to find the broken layer of a cluster or node.
- [[Kubernetes/10 Extending Kubernetes/_landing]] shows how to add your own API types and controllers to these mechanisms.

**Next:** [[Kubernetes/07 Internals/01 API Server/_landing]]
