#kubernetes #extending

# Network, Storage, Cloud and CLI

> [!abstract] What you will learn
> - How to connect pods to a network with a plugin of your own, and how to leave nothing behind when it fails.
> - How to write a storage driver that survives being killed at any step.
> - How to connect Kubernetes to your own infrastructure: its machines, zones and load balancers.
> - How to extend `kubectl`, and how to write the program that logs people in.

Kubernetes leaves four jobs to programs from outside: the pod network, storage, the infrastructure below the cluster, and part of the command line. The first three have a written contract, and this sub-part implements each of them completely: the Container Network Interface (CNI), the Container Storage Interface (CSI) and the cloud provider interface. The fourth is about the client side.

The first three chapters teach the same lesson in three forms. The caller repeats its calls, your program can be killed at any moment, and nobody else cleans up after it. Every operation must therefore be safe to run twice, and must find out by itself how far the last attempt got.

The code was compiled and tested: the network plugin with real packets in private network namespaces, the storage driver with the released sidecars and the volume controllers, the cloud controller manager and the kubectl plugins against a real API server v1.38.0. No complete cluster was used, and each chapter says what that leaves open.

## Reading order

1. [[01 - Writing a CNI Plugin]]: what must a plugin do, and what does the runtime do for it? How do you delete something when all your notes are gone?
2. [[02 - Writing a CSI Driver]]: which error makes the caller repeat, and which makes it forget? What does the standard test suite not see?
3. [[03 - Writing a Cloud Controller Manager]]: what does a wrong "not found" cost? How do you protect the API of the cloud from your own cluster?
4. [[04 - Writing kubectl Plugins and Login Plugins]]: how does kubectl find a plugin? What happens when ten processes need a new token at once?

The chapters are independent. Read the matching explanation first: [[01 - The Network Model and CNI]], [[03 - CSI and How Storage Drivers Work]], [[04 - The Built-in Controllers and the Cloud Controller Manager]], and [[05 - kubectl and kubeconfig]] together with [[02 - Authentication]].

Most readers start with [[04 - Writing kubectl Plugins and Login Plugins]]. A small plugin is useful in any team, and as long as it only reads, it can do little harm. You will probably never publish a network plugin or a storage driver. Reading how one is built is still the fastest way to understand why a pod hangs in `ContainerCreating`, or why a volume does not detach.

## You are ready to move on when…

- You can explain why `DEL` must succeed for a pod that was never added.
- You can say what the kubelet and the provisioner believe after an error that counts as final.
- You can explain why a passed `csi-sanity` run does not prove that a driver mounts anything.
- You can explain how a healthy node gets deleted by a cloud controller manager.
- You can describe how to create a load balancer so that a crash leaves no second one.
- You can explain why a kubectl plugin has to pass the context and the namespace on.
- You can say when client-go runs a login plugin again.

## Where this sub-part connects

- [[Kubernetes/03 Networking/_landing]] explains the pod network and Services that these programs create.
- [[Kubernetes/04 Storage/_landing]] explains how Kubernetes drives a storage driver.
- [[Kubernetes/08 Running Clusters/_landing]] covers what a cluster without a cloud provider needs.
- [[Kubernetes/06 Security/_landing]] covers identities and login.
- [[Networking/_landing]] has the packet-level background.

**Next:** [[01 - Writing a CNI Plugin]]
