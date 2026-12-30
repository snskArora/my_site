#kubernetes #operations

# Observability and Troubleshooting

> [!abstract] What you will learn
> - Where a log line goes between your program and `kubectl logs`, and where it can be lost.
> - Which metric pipeline answers which question, what `kubectl top` really shows, and which metrics are worth an alert.
> - What events, audit logs and traces each record, and how to combine them to find out who changed what and why a pod died.
> - A fixed method for a broken workload: which object to read first, and what its status, conditions and events say.
> - How to find the one hop where a packet stops, on each of the six paths through a cluster.
> - How to find the lowest broken layer of a cluster, also when the API does not answer.
> - Which tools let you look inside a pod or a node, what they cannot do, and which popular repairs make things worse.

This part is about seeing what a cluster does, and about finding the fault when it does the wrong thing. The first half covers the records: logs, metrics, events, audit logs and traces. Kubernetes produces them, but it stores little of them for long, so most of the collecting is your job. The second half is three procedures: one for workloads, one for the network, and one for nodes and the control plane. They say where to look and what the words mean, and they link the file that explains why. This part assumes the component map in [[03 - Cluster Architecture]] and the pod behaviour in [[Kubernetes/02 Workloads/_landing]]. The network procedure also relies on [[Kubernetes/03 Networking/_landing]].

## Reading order

1. [[01 - Logging]]: which file does `kubectl logs` read, and what can it never show? Where can a line be lost, or block the program that wrote it?
2. [[02 - Metrics and Monitoring]]: which source answers which question? Why can an alert stay silent during a failure?
3. [[03 - Events, Audit Logs and Tracing]]: who deleted this Deployment? Why has the event that explains it disappeared?
4. [[04 - Troubleshooting Workloads]]: which object carries the evidence for this symptom? What is the last step that succeeded?
5. [[05 - Troubleshooting Cluster Networking]]: what does a refusal or a timeout already prove? Which hop saw the packet last?
6. [[06 - Troubleshooting Clusters and Nodes]]: which layer is really broken? What can you still inspect when the API is down?

The first three files describe the records and can be read in any order. [[03 - Events, Audit Logs and Tracing]] shows how the three kinds of record complete each other, so it works best after [[01 - Logging]]. The last three files are procedures that share one habit: locate the fault before you change anything, and save the evidence first. They hand over to each other. Start with [[04 - Troubleshooting Workloads]] when a pod is missing, not running or not ready. Go to [[05 - Troubleshooting Cluster Networking]] when the pods are healthy but cannot be reached. Go to [[06 - Troubleshooting Clusters and Nodes]] when nodes or the control plane are the problem.

On a first pass, read [[04 - Troubleshooting Workloads]] first, because you will need it soonest. Then read the summary and the path of a line in [[01 - Logging]], and the parts of [[02 - Metrics and Monitoring]] on the resource pipeline and on `kubectl top`. Read only the method in the other two procedures, and return to the matching section when you have the symptom in front of you. Leave tracing, and the tuning of the audit backends, until you need them. Two things cannot wait for the incident: audit logging is off until you configure it, and events are gone after one hour by default.

## You are ready to move on when…

- You can follow a log line from standard output to `kubectl logs`, and say what happens to it when the pod is deleted.
- You can explain why metrics-server is not a monitoring system, and what the memory figure in `kubectl top` means.
- You can explain why a missing metric is not a zero, and what an important alert needs beside it.
- You can say which record tells you who asked for a change, and which one tells you why a container died.
- You can take a pod that does not run and name the component that has to act next.
- You can choose the form of `kubectl debug` that fits a crash-looping container whose image has no shell, and say what the debug profiles grant.
- You can use the form of a network failure to exclude causes before you open a tool.
- You can remove one layer at a time (name, Service address, pod address, same node) and say what each result means.
- You can inspect etcd and the API server on their machine when `kubectl` gets no answer.
- You can explain why the loudest symptom often comes from a healthy part.

## Where this part connects

- [[Kubernetes/02 Workloads/_landing]] explains the pod states, probes and rollouts that the workload procedure reads.
- [[Kubernetes/03 Networking/_landing]] explains each hop that the network procedure tests.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] explains the filters behind a pending pod, and the autoscalers that read the metrics.
- [[Kubernetes/06 Security/_landing]] covers the permissions behind log access, scraping, auditing and debugging containers.
- [[Kubernetes/07 Internals/_landing]] explains the mechanisms behind the symptoms of a broken control plane or node.
- [[Kubernetes/08 Running Clusters/_landing]] covers certificates, upgrades and restores, which are both causes and cures of the failures here.
- [[Kubernetes/10 Extending Kubernetes/_landing]] covers the webhooks, custom resources and aggregated APIs that can block a whole cluster when they fail.

**Next:** [[01 - Logging]]
