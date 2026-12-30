#kubernetes #internals

# Nodes

> [!abstract] What you will learn
> - How the kubelet is organised: one sync loop, one worker for each pod, and separate loops for observing and reporting.
> - Every step from a pod spec to running processes, and every step back when the pod is deleted.
> - How limits are written into kernel control groups, and how the kubelet frees memory, disk space and process IDs under pressure.
> - What containerd, its shims and runc each do, and what survives when one of them restarts.
> - How the control plane decides that a node is gone, and when its pods are deleted and replaced.
> - Which steps after a node failure need a person or a cloud API that knows the machine is off.

This sub-part covers what happens on a node, and what happens to a node. The first four files stay on the machine: the kubelet, the start and stop of a pod, the protection of the node's resources, and the container runtime. The last file looks from the control plane at a node that has stopped reporting. It assumes [[02 - Containers from First Principles]], [[02 - Pod Lifecycle, Probes and Termination]] and [[08 - Resource Requests, Limits and Quality of Service]], because it explains the machinery behind them. The files describe Kubernetes v1.38.0 on Linux.

## Reading order

1. [[01 - The Kubelet - Architecture and the Sync Loop]]: what does the kubelet listen to, and what does each event make it do? What does it forget when it restarts?
2. [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]]: at which stage is a slow or failing start? In which order does a pod end?
3. [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]]: which number goes into which kernel file? Who killed or evicted this pod, and why this one?
4. [[04 - Container Runtimes - CRI, containerd and runc]]: which programs stand between the kubelet and your process? Why can containerd restart while containers keep running?
5. [[05 - Node Lifecycle, Heartbeats and Failure Handling]]: how long until the pods of a dead node are replaced? What never happens without help?

[[01 - The Kubelet - Architecture and the Sync Loop]] comes first, because the next two files begin where it stops. [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] opens the function that a pod worker calls. [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] opens the loops that protect the node. [[04 - Container Runtimes - CRI, containerd and runc]] continues below the calls that the startup file makes. [[05 - Node Lifecycle, Heartbeats and Failure Handling]] needs only the kubelet's heartbeats from the first file, and can be read early.

On a first pass, read the kubelet file and the node lifecycle file. Together they explain most of what an operator sees when a node has trouble. Read the resource file when pods are evicted or killed, the startup file when pods start slowly, and the runtime file when the problem is below the kubelet, or before you upgrade containerd.

## You are ready to move on when…

- You can explain why a stuck pod does not block the other pods on its node.
- You can explain how the kubelet notices that a container has died.
- You can describe the calls the kubelet makes to start a pod, and say which one reports a missing program.
- You can say what the kernel enforces at once and what the kubelet repairs in a loop, and why the difference matters for memory.
- You can say in which order the kubelet frees disk space, and how it ranks pods for eviction.
- You can explain what the shim is for, and why no `runc` process remains after a container has started.
- You can give the timeline of a node that loses power, up to the replacement of its pods.
- You can explain why a StatefulSet pod and its volume are not freed automatically, and what you must know before you free them.

## Where this part connects

- [[Kubernetes/02 Workloads/_landing]] has the user's view of probes, termination, resources and eviction.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] covers the scheduler's side of capacity, and the kubelet's managers for CPUs, memory and devices.
- [[Kubernetes/04 Storage/_landing]] covers mounting on the node, and volumes that stay attached to a dead node.
- [[Kubernetes/06 Security/_landing]] covers sandboxed runtimes, and access to the kubelet's own API.
- [[Kubernetes/08 Running Clusters/_landing]] covers the operating system below the kubelet, reservations, and node upgrades.

**Next:** [[01 - The Kubelet - Architecture and the Sync Loop]]
