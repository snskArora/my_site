#kubernetes #workloads

# Workloads

> [!abstract] What you will learn
> - What a pod is, what its containers share, and why controllers replace pods instead of changing them.
> - How a pod lives and ends: restarts, probes, hooks, and the race between shutdown and traffic.
> - Which workload kind fits which job: Deployment, StatefulSet, DaemonSet, Job or CronJob, and what each one promises.
> - How init containers, sidecars and ephemeral containers differ, and what a multi-container pod reserves.
> - What CPU and memory requests and limits do, which component acts on each, and how the quality of service class follows from them.
> - How configuration and secrets reach a container, and why changing them does not start a rollout.
> - How pods are lost, what a PodDisruptionBudget protects, and how to roll out and drain without failed requests.
> - What an application must do so that being replaced is an ordinary event for it.

This part is about what you run on a cluster and how it behaves over time. It begins with the pod, the smallest thing Kubernetes runs. It then covers the controllers that create and replace pods, the settings that shape a pod (resources and configuration), the ways a pod can be taken away, and the design rules that follow for your application. It assumes the vocabulary of [[Kubernetes/01 Foundations/_landing]]: desired and observed state, control loops, labels and selectors, and how a manifest is applied. It does not assume that you have run a workload before.

## Reading order

1. [[01 - Pods]]: what do the containers of a pod share? What can still change on a running pod?
2. [[02 - Pod Lifecycle, Probes and Termination]]: when is a container restarted, and after how long a wait? What happens, second by second, when a pod is deleted?
3. [[03 - Init Containers, Sidecars and Multi-Container Patterns]]: which kind of container fits a preparation step, a helper or a debugging session? How much does such a pod reserve?
4. [[04 - ReplicaSets and Deployments]]: how do `maxSurge` and `maxUnavailable` control a rolling update? What does Kubernetes do, and not do, when a rollout fails?
5. [[05 - StatefulSets]]: what does a stable identity consist of? Why does a pod stay `Terminating` when its node dies?
6. [[06 - DaemonSets]]: how does one pod get onto each eligible node? How can one dead node stop a rollout?
7. [[07 - Jobs and CronJobs]]: how is work with an end counted and retried? Why must every Job be safe to run twice?
8. [[08 - Resource Requests, Limits and Quality of Service]]: what do a request and a limit each promise? Why can a container be slow at low average CPU, or be killed on a node with free memory?
9. [[09 - ConfigMaps, Secrets and the Downward API]]: how does configuration get into a container? When does a running pod see a change?
10. [[10 - Disruptions, Eviction and Graceful Shutdown]]: which ways of losing a pod does a disruption budget cover? Why does a drain not finish?
11. [[11 - Designing Applications for Kubernetes]]: where may state live? What does leader election really guarantee?

[[01 - Pods]] and [[02 - Pod Lifecycle, Probes and Termination]] are the base for everything else, so read them first and in order. [[03 - Init Containers, Sidecars and Multi-Container Patterns]] extends both. The four files on workload kinds each stand on the pod files. Read [[04 - ReplicaSets and Deployments]] before [[05 - StatefulSets]] and [[06 - DaemonSets]], because both compare themselves with it. [[08 - Resource Requests, Limits and Quality of Service]] and [[09 - ConfigMaps, Secrets and the Downward API]] apply to every kind and can be read in either order. [[10 - Disruptions, Eviction and Graceful Shutdown]] builds on the termination sequence of the lifecycle file. [[11 - Designing Applications for Kubernetes]] draws on all the others, so it works best at the end.

On a first pass, read these in order: [[01 - Pods]], [[02 - Pod Lifecycle, Probes and Termination]], [[04 - ReplicaSets and Deployments]], [[08 - Resource Requests, Limits and Quality of Service]] and [[09 - ConfigMaps, Secrets and the Downward API]]. Leave [[05 - StatefulSets]], [[06 - DaemonSets]] and [[07 - Jobs and CronJobs]] until you need that kind, and [[03 - Init Containers, Sidecars and Multi-Container Patterns]] until you need a second container. Before you run something that people depend on, read [[10 - Disruptions, Eviction and Graceful Shutdown]] and [[11 - Designing Applications for Kubernetes]].

## You are ready to move on when…

- You can explain why a pod is never moved, and what happens instead when it has to run on another node.
- You can say what a startup, a liveness and a readiness probe each do when they fail, and why confusing the last two is expensive.
- You can describe the race between stopping a container and removing its pod from traffic, and how a short pause makes the order safe.
- You can calculate how many pods a rolling update may add and remove for a given replica count.
- You can choose between a Deployment, a StatefulSet, a DaemonSet and a Job, and give the reason.
- You can explain what happens to a container that wants more CPU than its limit, and to one that wants more memory.
- You can roll out a configuration change so that it can be watched, stopped and undone.
- You can name three ways of losing a pod that a PodDisruptionBudget does not prevent.
- You can explain why one replica does not mean that only one copy ever runs.

## Where this part connects

- [[Kubernetes/01 Foundations/_landing]] comes before this part and defines its terms.
- [[Kubernetes/03 Networking/_landing]] explains how traffic finds the pods that become ready here.
- [[Kubernetes/04 Storage/_landing]] covers the volumes that StatefulSets and other stateful pods depend on.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] shows how requests, priorities and placement rules choose a node, and how pods and nodes are scaled automatically.
- [[Kubernetes/06 Security/_landing]] covers security contexts, service accounts and the protection of Secrets.
- [[Kubernetes/07 Internals/03 Controllers/_landing]] and [[Kubernetes/07 Internals/04 Nodes/_landing]] show the code that carries out what this part describes.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] has the procedure for a pod or a rollout that does not work.

**Next:** [[01 - Pods]]
