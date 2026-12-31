#kubernetes #extending

# Scheduler and Nodes

> [!abstract] What you will learn
> - How to add a placement rule of your own to the scheduler, and how to wake pods that wait for it.
> - How to offer hardware to pods, with a device plugin or with a driver for Dynamic Resource Allocation (DRA).
> - How to change what happens on a node without a fork of the kubelet or the container runtime.
> - What each of these does to pods when it is slow, wrong or gone.

This sub-part follows a pod from the decision where it runs to the moment its processes start. At each stage there is a place for your own code: in the scheduler, between the kubelet and a device, and between the runtime and the container. Such code runs with high rights and stands in the way of every pod that needs it, so every chapter spends much of its space on restarts and failures.

The code was compiled and tested with real parts of Kubernetes v1.38.0, such as the scheduler and the kubelet's device managers, but without a complete kubelet or a container runtime. Each chapter says what its tests cannot prove, and what you should check on a real node.

## Reading order

1. [[01 - Writing a Scheduler Plugin]]: which rule can the built-in controls not express? Why does a pod keep waiting for a place that is free?
2. [[02 - Writing Device Plugins and DRA Drivers]]: which of the two interfaces should you choose? What happens to a running pod when a call is repeated?
3. [[03 - Node and Runtime Hooks - NRI, OCI Hooks and Credential Providers]]: who calls which hook, and when? What survives when the node image is replaced?

The three chapters are independent. Each one has a user's side in an earlier part, and you should know that first: [[01 - The Scheduler - Queue, Cycle and Framework]] for the first, [[08 - Devices, GPUs and Dynamic Resource Allocation]] for the second, and [[04 - Container Runtimes - CRI, containerd and runc]] for the third.

On a first pass, read only the opening sections, which help you to choose. In many cases the answer is that you need no code. If you do, [[01 - Writing a Scheduler Plugin]] is the best start, because everything in it can be tried without a node.

## You are ready to move on when…

- You can name three things to try before you write a scheduler plugin.
- You can explain what a queueing hint does, and what a pod experiences without it.
- You can say what an error does to the pod in a device plugin and in a DRA driver.
- You can explain why you drain a node before you replace a device plugin with a DRA driver.
- You can say what happens to a container when a plugin of the Node Resource Interface is too slow.
- You can explain what the kubelet caches from an image credential provider, and what it does not.

## Where this sub-part connects

- [[Kubernetes/05 Scheduling and Capacity/_landing]] explains the scheduler, its built-in plugins, and devices from the user's side.
- [[Kubernetes/07 Internals/04 Nodes/_landing]] explains the kubelet and the container runtimes that call your code.
- [[Kubernetes/06 Security/_landing]] explains why access to a node is so powerful.
- [[Kubernetes/12 Platforms/_landing]] says what you may change on the nodes of a managed platform.

**Next:** [[01 - Writing a Scheduler Plugin]]
