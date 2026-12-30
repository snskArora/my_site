#kubernetes #platforms

# Platforms

> [!abstract] What you will learn
> - Which parts of this book change on a managed or packaged Kubernetes, and which stay the same.
> - What the provider runs on EKS, GKE and AKS, what it hides, and what remains your work.
> - Which Kubernetes versions each platform offers, how long they are supported, and who decides when you upgrade.
> - How people and pods get an identity on each cloud, and why two authorization systems can answer one request.
> - Where pod addresses come from on each platform, and how that limits the number of pods and nodes.
> - How MicroK8s runs a whole cluster from one package, with another datastore and other defaults.
> - Which upstream assumptions fail on each platform.

All platforms in this part run Kubernetes code from upstream, so objects, controllers and `kubectl` behave as described in the rest of the book. The files here cover only the differences: who runs the parts, how you log in, what the parts are plugged into, and which defaults are different. They are not complete guides to any platform. They assume the earlier parts, above all [[Kubernetes/03 Networking/_landing]], [[Kubernetes/06 Security/_landing]] and [[Kubernetes/08 Running Clusters/_landing]]. The versions, limits and dates in these files were read at the end of December 2026 and age quickly, so check the vendor's current pages before you decide anything on them.

## Reading order

1. [[01 - EKS - What Differs]]: what does AWS run, and what is still yours? How does an AWS identity become a Kubernetes user, and how many pods fit on a node?
2. [[02 - MicroK8s - What Differs]]: what does it mean that all components run in one process? Which defaults must you change before you trust the cluster?
3. [[03 - GKE and AKS - What Differs]]: what do the two modes of each platform take over, and what do they change in your manifests? How do the three clouds compare?

The files do not depend on each other, with one exception: the table that compares three clouds in [[03 - GKE and AKS - What Differs]] takes its EKS column from [[01 - EKS - What Differs]]. The EKS file is the most detailed. The file on GKE and AKS is a set of shorter comparison notes. [[02 - MicroK8s - What Differs]] is about a cluster that you run yourself, so more of it concerns the control plane, the datastore and backups.

On a first pass, read only the file for the platform that you use. Start with its summary table, and then with the section on upstream assumptions that do not hold, because surprises come from there. If you are still choosing a cloud, read the side-by-side table and the rule of thumb in [[03 - GKE and AKS - What Differs]] first. If you run your own clusters with kubeadm or another distribution, you can skip this part.

## You are ready to move on when…

- You can list what your platform runs for you, and what you still have to upgrade, secure and back up.
- You can say which Kubernetes version your cluster runs, when its support ends, and what happens on that day.
- You can trace how your own login becomes a Kubernetes username and groups.
- You can explain how a pod gets cloud permissions on your platform without a stored key.
- You can explain why `kubectl auth can-i --list` does not always show everything that a user may do.
- You can calculate how many pods fit on a node, and how many addresses your largest cluster needs.
- You can name the choices that cannot be changed after the cluster has been created.
- You can say whether network policies are enforced in your cluster, and how you tested it.
- You can name three assumptions from the rest of this book that do not hold on your platform.

## Where this part connects

- [[Kubernetes/03 Networking/_landing]] explains the network plugins, load balancers and Gateway API that each platform replaces or presets.
- [[Kubernetes/04 Storage/_landing]] covers the storage drivers and classes behind the platform defaults.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] covers node autoscaling, including Karpenter, which some of the managed node options use.
- [[Kubernetes/06 Security/_landing]] covers authentication, RBAC and workload identity in general.
- [[Kubernetes/07 Internals/02 etcd/_landing]] explains etcd, which the clouds hide and MicroK8s replaces.
- [[Kubernetes/08 Running Clusters/_landing]] describes the work that a managed control plane takes away, and the other distributions.
- [[Kubernetes/11 Ecosystem/_landing]] covers the add-ons and delivery tools that you still choose yourself.

**Next:** [[01 - EKS - What Differs]]
