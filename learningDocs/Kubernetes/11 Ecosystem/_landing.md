#kubernetes #ecosystem

# Ecosystem

> [!abstract] What you will learn
> - How to describe one application for several environments, with overlays in Kustomize or with templates in Helm.
> - What a Helm release is, what an upgrade does step by step, and what Helm does not manage.
> - How a GitOps controller keeps a cluster equal to Git, and why two controllers can undo each other's work.
> - How canary and blue-green releases are built from objects you already know.
> - What common add-ons do, what stops when they are down, and how to run them as a set.
> - When a second cluster is worth its price, and what never replicates between clusters.
> - How virtual machines, scale-to-zero services and WebAssembly modules run as pods.
> - What changes when some nodes run Windows.

This part covers tools and projects around Kubernetes that you will meet in most real clusters or have to choose between. It begins with packaging and delivery, continues with add-ons and with more than one cluster, and ends with workloads that are not ordinary Linux containers. It assumes [[Kubernetes/02 Workloads/_landing]] and [[Kubernetes/03 Networking/_landing]], and it helps to know field ownership from server-side apply, because delivery tools depend on it. Each file names the versions that it describes. These versions are dated and age quickly, so check the current release and its supported Kubernetes versions before you rely on a detail.

## Reading order

1. [[01 - Kustomize]]: in which order does a build change your manifests? Why does a changed ConfigMap start a rollout?
2. [[02 - Helm]]: what does an upgrade really do, and what is left behind when it fails? Which value wins when several files set it?
3. [[03 - GitOps and Progressive Delivery]]: what does GitOps add to `kubectl apply` in a pipeline? How does a canary get its share of the traffic?
4. [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]]: what does each add-on write into your cluster? What stops when it is down?
5. [[05 - Multi-Cluster Kubernetes]]: do you need a second cluster? How does a pod in one cluster call a Service in another?
6. [[06 - Virtual Machines, Serverless and WebAssembly on Kubernetes]]: what runs inside the pod in each of these models? Which Kubernetes features stop working?
7. [[07 - Windows Nodes and Mixed-OS Clusters]]: which pod fields are refused or ignored on Windows? How do you keep each pod on the right operating system?

[[01 - Kustomize]] and [[02 - Helm]] solve related problems in different ways and can be read in either order. The Helm file compares the two. [[03 - GitOps and Progressive Delivery]] builds on them, because a GitOps controller applies what they render. It is short on purpose: the separate series that starts at [[00 - How to Read This Book]] covers Argo CD in depth. [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]] can be read on its own. [[05 - Multi-Cluster Kubernetes]] uses ideas from the delivery file. The last two files are independent of all the others.

On a first pass, read the file for the packaging tool that you use, then [[03 - GitOps and Progressive Delivery]], then the sections of [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]] on the add-ons that you run and on operating them as a set. In [[05 - Multi-Cluster Kubernetes]], read the reasons, the price and the section on when one cluster is enough before you plan a second one. Skip [[06 - Virtual Machines, Serverless and WebAssembly on Kubernetes]] and [[07 - Windows Nodes and Mixed-OS Clusters]] until you have such a workload.

## You are ready to move on when…

- You can predict which change wins when a base and an overlay both set the same field.
- You can explain what a chart, a release and a revision are, and which of them is stored in the cluster.
- You can say why Helm does not notice a manual change until the next upgrade, and what a GitOps controller does differently.
- You can name the fields in your manifests that belong to an autoscaler or a delivery tool, and keep them out of a fight.
- You can describe the objects that take part in a canary release.
- You can say for each add-on in your cluster who owns it, and what it blocks when it is down.
- You can explain why a dead cluster and an unreachable cluster look the same from outside.
- You can give a reason for each cluster that you run, together with the failure that it protects against.
- You can explain why a virtual machine, a request-driven service and a WebAssembly module all end in a pod.

## Where this part connects

- [[Kubernetes/01 Foundations/_landing]] explains `kubectl apply` and field ownership, on which every delivery tool here depends.
- [[Kubernetes/02 Workloads/_landing]] describes the Deployments and rollouts that the delivery tools build on.
- [[Kubernetes/03 Networking/_landing]] covers the Gateway API, cluster DNS and meshes that canaries, external-dns and multi-cluster Services use.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] covers autoscaling, which interacts with canaries and with scale to zero.
- [[Kubernetes/06 Security/_landing]] covers secrets, policy engines and sandboxed runtimes.
- [[Kubernetes/08 Running Clusters/_landing]] covers the tools that create clusters, and the upgrades that every add-on has to follow.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] covers metrics-server and monitoring, which are add-ons too.
- [[Kubernetes/10 Extending Kubernetes/_landing]] explains the custom resources, controllers and webhooks that these projects are made of.
- [[Kubernetes/12 Platforms/_landing]] shows what managed platforms bring along or replace.

**Next:** [[01 - Kustomize]]
