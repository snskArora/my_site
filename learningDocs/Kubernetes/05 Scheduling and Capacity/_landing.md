#kubernetes #scheduling

# Scheduling and Capacity

> [!abstract] What you will learn
> - How the scheduler takes a pod from its queue, filters and scores nodes, and writes the binding.
> - What each default scheduler plugin checks or scores, and which text it leaves in a `FailedScheduling` event.
> - How affinity, taints, tolerations and topology spread steer pods, and how these controls combine.
> - What priority and preemption do, and what a PodDisruptionBudget can and cannot do against them.
> - How the number and the size of pods are scaled automatically, with the arithmetic to predict the result.
> - How nodes are added and removed automatically, and why requests count and usage does not.
> - How a node gives a container its own CPUs, nearby memory and devices such as GPUs.
> - How batch and AI jobs get queues, shared quota and an all-or-nothing start.

This part answers two questions: where does a pod run, and is there enough room for it? It covers the scheduler from the inside, the fields you use to influence it, the autoscalers that change the number of pods and nodes, and the special cases of hardware layout, devices and batch work. It assumes requests, limits and quality of service classes from [[08 - Resource Requests, Limits and Quality of Service]], and the workload kinds from [[Kubernetes/02 Workloads/_landing]].

## Reading order

1. [[01 - The Scheduler - Queue, Cycle and Framework]]: what happens in one attempt to place a pod? What wakes a rejected pod again?
2. [[02 - Scheduler Plugins One by One]]: which plugin rejected this node, or preferred that one? How do the scores add up?
3. [[03 - Placement - Affinity, Taints and Topology Spread]]: how do you say where a pod may run and where it should run? Why does no node satisfy all the rules?
4. [[04 - Priority and Preemption]]: which pods are removed to make room, and on which node? How do you keep priorities useful?
5. [[05 - Autoscaling Pods - HPA, VPA and KEDA]]: how many replicas will the autoscaler ask for? When do two autoscalers work against each other?
6. [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]: why did a pod get no new node? Why does an empty-looking node stay?
7. [[07 - Node Resource Managers - CPU, Memory and Topology]]: how does a container get CPUs of its own? Why does a node reject a pod that the scheduler sent there?
8. [[08 - Devices, GPUs and Dynamic Resource Allocation]]: how does Kubernetes know about a GPU, and who chooses the concrete device? What does sharing a GPU not isolate?
9. [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]: what can a plain Job not do? Which of the group scheduling features really exist, and which are switched on?

[[01 - The Scheduler - Queue, Cycle and Framework]] gives the frame, and [[02 - Scheduler Plugins One by One]] fills it with rules. [[03 - Placement - Affinity, Taints and Topology Spread]] is the user's view of some of those plugins and can be read without them. [[04 - Priority and Preemption]] is one stage of the scheduling cycle in detail. The two autoscaling files belong together: the first creates pods that may not fit, and the second creates nodes for them. [[07 - Node Resource Managers - CPU, Memory and Topology]] and [[08 - Devices, GPUs and Dynamic Resource Allocation]] deal with hardware below the level of "so many CPUs". [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]] builds on the scheduler and preemption files, and on [[07 - Jobs and CronJobs]].

On a first pass, read [[03 - Placement - Affinity, Taints and Topology Spread]] and [[05 - Autoscaling Pods - HPA, VPA and KEDA]], plus [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]] if your cluster adds nodes by itself. Use [[02 - Scheduler Plugins One by One]] as a reference and look up one plugin at a time. The files on resource managers, devices and batch work are for clusters that have such hardware or such jobs, so most readers can skip them at first.

## You are ready to move on when…

- You can explain why a node with little real load can still be full for the scheduler.
- You can read a `FailedScheduling` event and name the control that rejected each group of nodes.
- You can explain why a toleration does not send a pod to a tainted node.
- You can calculate the skew of a spread constraint, and say why a good spread can be lost after a rollout.
- You can explain why preemption makes room but does not place the pod, and why a disruption budget is only a preference there.
- You can calculate the replica count that the Horizontal Pod Autoscaler proposes from a metric and a target.
- You can say what makes a node autoscaler add a node, and why it is not CPU usage.
- You can list what a pod needs to get exclusive CPUs, and say what happens if one condition is missing.
- You can explain the difference between Kueue, which decides when a job starts, and the scheduler, which decides where its pods run.

## Where this part connects

- [[Kubernetes/02 Workloads/_landing]] explains requests, quality of service, disruption budgets and Jobs.
- [[Kubernetes/04 Storage/_landing]] explains why a volume can tie a pod to a zone or a node.
- [[Kubernetes/06 Security/_landing]] covers quotas, dedicated nodes and other limits between tenants.
- [[Kubernetes/07 Internals/03 Controllers/_landing]] covers the caches, queues and leader election that the control plane components are built from.
- [[Kubernetes/07 Internals/04 Nodes/_landing]] explains how a node enforces the numbers that the scheduler only counts.
- [[Kubernetes/08 Running Clusters/_landing]] covers scale limits, and how idle and oversized requests turn into cost.

**Next:** [[01 - The Scheduler - Queue, Cycle and Framework]]
