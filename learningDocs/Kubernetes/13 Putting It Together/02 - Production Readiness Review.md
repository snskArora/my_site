#kubernetes #operations

# Production Readiness Review

> [!abstract] What you will learn
> - How to run a readiness review: who takes part, when, and what counts as evidence.
> - How to record a finding, and how to accept a risk with an owner and an expiry date.
> - Track 1: the questions to ask about a cluster, on availability, security, capacity, operability, recovery, change and cost.
> - Track 2: the questions to ask about a workload, from resources and probes to dependencies and autoscaling.
> - For each question: why it matters, how to check it, and which file of this series explains the mechanism.
> - The surprising defaults that a review most often catches.
> - How reviews themselves fail, and how to keep one alive as versions change.

## Summary

A production readiness review is a structured conversation before something goes live. A small group asks a fixed set of questions about a cluster or a workload. Each question must have an answer that somebody can verify. The result is not a score. It is a list of findings, each one fixed, planned or accepted by a named person until a named date.

This file has two tracks, because two different teams usually answer:

| Track | Asked about | Answered by | Asked when |
|---|---|---|---|
| 1. The cluster | The platform that many workloads share | The team that operates it | Before the first production workload, then regularly |
| 2. The workload | One application and its dependencies | The team that owns it | Before its first production traffic, and after a large change |

Four ideas carry the rest:

1. **An object is not a behaviour.** A NetworkPolicy that exists may filter nothing. A component that is `Running` may do nothing. Ask for proof of the behaviour.
2. **The dangerous gaps are silent.** Most defaults in this series that hurt people produce no error. A review exists to find what no alert will tell you.
3. **A risk without an owner and an end date is not accepted. It is forgotten.**
4. **A checklist finds omissions. It does not create understanding.** The last column of every table names the file to read when an answer is not obvious.

This file introduces no new mechanism. It is built from the checklists of the other files in this series and mainly from four pages of the official documentation: the Security Checklist, the Application Security Checklist, "Production environment" and "Considerations for large clusters". It describes Kubernetes v1.38.0. How to *choose* a design is in [[01 - Reference Architectures]], while this file checks what was built. The Kubernetes project uses the same name for a step in its own feature process, which is a different thing ([[01 - The Kubernetes Project - SIGs, KEPs and Releases]]).

> [!info] Which parts are facts and which are my judgement
> The statements about how Kubernetes behaves come from the linked file or from the documentation. The conclusions that I draw from them, for example about people and planning, are mine. The choice of questions and the mark **blocking** or **advisory** are my judgement, so treat them as a **rule of thumb**. To test the marks for your situation, ask of each question: "if the answer is no, and we find out on the worst day, can we still recover?" If not, it is blocking for you.

## How to run a review

### Who takes part

| Role | Task |
|---|---|
| **Owner** | Runs the cluster or the workload. Answers the questions and brings the evidence |
| **Reviewer** | Operates something similar and did not build this. Asks for the evidence, and decides whether it answers the question |
| **Risk owner** | May accept a risk for the business. Signs exceptions. Is never the same person as the owner |
| **Scribe** | Writes findings while people talk. Can be the reviewer in a small group |

The reviewer should be an outsider on purpose. The person who built a system answers from intention: "we have backups". An outsider asks when the last one was restored. In a very small team, exchange the roles between two systems.

### When

| Moment | Track | Scope |
|---|---|---|
| **At design time**, before anything is built | Both | Only what cannot be changed later: address ranges, number of zones, the name of the control plane endpoint, storage class of a StatefulSet |
| **Two to four weeks before going live** | Both | Everything. Early enough to fix findings |
| **On the day before** | Both | Only the open blocking findings |
| **After an incident** | The affected one | The questions that would have caught it. Add one if none would have |
| **At each minor upgrade, and at least twice a year** | Cluster | Everything that depends on a version, and all exceptions |

The first row saves the most. "Which Pod range do we have?" costs one minute at design time. Afterwards it can cost a new cluster.

### What counts as evidence

I use four levels. The names are mine.

| Level | Evidence | Example | Enough for |
|---|---|---|---|
| 0 | Somebody says so | "Audit logging is on" | Nothing |
| 1 | Written configuration | The flag is in Git | Questions about intention |
| 2 | Running configuration | The flag is in the output of `/flagz`, or in the live object | Questions about settings |
| 3 | Observed behaviour, with a date | Yesterday's `kubectl delete` was found in the log system | Everything that must *work*: backups, policies, failover, alerts |

The step from 1 to 2 matters because a file, a flag and a default can disagree. The step from 2 to 3 matters because correct settings can still have no effect. An audit policy without a backend is perfect configuration and records nothing.

> [!warning] A review looks. It does not change
> The commands in this file are examples of **read-only** checks. Nothing here was run. Evidence of level 3 comes from tests that the owner did *before* the review, in a place where a failure is harmless: a failover, a restore, a drain, a blocked connection. Do not start such a test in the review meeting on the system that is about to go live.
>
> Read-only is not the same as harmless. Reading Secrets, etcd keys and node configuration needs strong permissions. Let the owner run these commands and show the result.

### If you have only one hour

This order is mine. Each question covers a loss that is hard to undo:

1. When was the last restore, and what was missing? (RE-2, WS-3)
2. What happens if any one zone disappears? (AV-1, WR-2)
3. Who can become administrator, and how would you know? (SE-3, SE-4, SE-13)
4. Which patch version runs, and what does it lack? (SE-15)
5. Which failure would nobody notice today? (OP-1 to OP-5)
6. Which date in the next year stops something: certificate, support end, exception? (RE-6, CH-1)
7. What happens to users during a rollout and a node drain? (WD-1 to WD-3)

### How to record a finding

A finding needs enough detail for somebody who was not in the room. Keep the records in Git beside the configuration, where changes are reviewed and dated.

```yaml
# not-validated: a record format for this review, not a Kubernetes object
id: 2026-12-cluster-prod-a-08
question: RE-1
level: blocking
observed: Snapshots run every 6 hours. The copy to the other site takes 20 minutes.
expected: The agreed recovery point is 1 hour.
evidence: Schedule in Git, commit 4f2c1e9. Copy times from the log of 2026-12-28.
consequence: Up to 6 hours 20 minutes of API changes can be lost.
decision: fix
owner: platform-team
due: 2027-01-11
closed_by_evidence: null
```

Two fields are often missing in practice. `consequence` says what happens to users or data, so that a person outside the team can judge it. `closed_by_evidence` says that a finding is closed by a new observation, and not by a merged change.

### How to accept an exception

Sometimes the right answer is "not now". An exception is a decision to live with a finding for a limited time. It is valid only with all of these:

| Field | Question it answers |
|---|---|
| Risk, in one sentence | What can happen, to whom, and how badly? |
| Reason | Why not fix it now? |
| Compensation | What makes the risk smaller or easier to notice in the meantime? |
| Owner | Which *person* answers for it? |
| Approver | Who had the right to accept this risk? |
| Expiry date | On which day does it stop being valid? |
| Early end | Which event ends it before that day? |

**On the expiry date the exception ends, not the discussion.** The finding is open again with its original level. If it was blocking, the system is out of its agreed state, and somebody has to decide again with current facts. Extending is allowed, but it is a new decision with a new signature.

**Rule of thumb:** no exception lasts longer than six months, and nothing that ends the ability to recover (RE-1 to RE-3) gets one. To test your process, look for the oldest exception. If nobody can say why it still exists, the dates are not working.

### The flow

```mermaid
flowchart TD
  Q["Question from track 1 or 2"] --> E{"Evidence at the level<br/>that the question needs?"}
  E -- "Yes, and the answer is good" --> P["Passed, with date and version"]
  E -- "No evidence" --> F["Finding"]
  E -- "Yes, and the answer is bad" --> F
  F --> L{"Blocking?"}
  L -- "No" --> PL["Plan with owner and date. Go live is possible"]
  L -- "Yes" --> D{"Fix before the date?"}
  D -- "Yes" --> FX["Fix, then new evidence"]
  FX --> E
  D -- "No" --> R{"Does the risk owner accept,<br/>with expiry and compensation?"}
  R -- "Yes" --> X["Exception"]
  R -- "No" --> N["Not ready"]
  X -- "Expiry date or early end" --> F
```

"I do not know" is a finding. It is not a pause in the review.

### Why a checklist is not understanding

The Security Checklist in the documentation says it about itself: checklists are not sufficient on their own, and some recommendations may be too restrictive or too lax for your needs. Three limits follow for this file:

- **A question can be answered correctly and still miss the point.** "Do you have a PodDisruptionBudget?" "Yes." It allows 0 disruptions and blocks every node drain.
- **The list knows only what somebody has already met.** Your system has its own weak point. Ask one open question at the end: "what are you afraid of?"
- **Passing makes people stop looking.** The review describes one day.

So use the list to find where to look, and the linked file to understand what you see. If the owner cannot explain *why* an answer is good, note that as an advisory finding too.

## Track 1: the cluster

How to read the tables. **B** is blocking, **A** is advisory (rule of thumb, see the Summary). "How to check" gives an example. Paths and labels are those of a cluster built with kubeadm, the project's own installer. If a provider runs your control plane, see the section after the tables.

### Availability

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| AV-1 | Does the control plane, etcd included, keep working if any one machine or any one zone is lost? | B | etcd needs more than half of its members. If one zone holds the majority, losing it stops every write | `kubectl get nodes -l node-role.kubernetes.io/control-plane -L topology.kubernetes.io/zone`. Count the machines per zone | [[05 - High Availability Control Planes]] |
| AV-2 | Does etcd have an odd number of voting members, at least 3, with no learner left over? | B | Two members tolerate no failure, like one. A forgotten learner does not vote and gives false comfort | `etcdctl member list -w table`, column `IS LEARNER` | [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| AV-3 | Does the load balancer in front of the API servers check `/readyz`, and not only the port? | B | An API server that has lost etcd still accepts connections. With three servers, about a third of the new ones go to it | The health check in the load balancer's own configuration | [[05 - High Availability Control Planes]] |
| AV-4 | Is that load balancer redundant itself, and is the control plane endpoint a DNS name that the certificates contain? | B | Otherwise one device is the single point of failure. kubeadm offers no supported way to add the endpoint later | `controlPlaneEndpoint` in the ConfigMap `kubeadm-config` in `kube-system` | [[02 - Building a Cluster with kubeadm]] |
| AV-5 | Do at least two replicas of cluster DNS (CoreDNS, which resolves Service names) run on different nodes, with a PodDisruptionBudget? | B | kubeadm creates no budget and only prefers different nodes. One drain can stop name resolution everywhere | `kubectl -n kube-system get pods -l k8s-app=kube-dns -o wide`, `kubectl -n kube-system get pdb` | [[07 - Cluster DNS and Service Discovery]] |
| AV-6 | Do ingress or gateway proxies, admission webhooks and storage controllers survive the loss of one node and one zone? | B | A healthy control plane helps nobody if traffic cannot enter, or if Pods cannot be created | `kubectl get deploy -A -o wide`, then the nodes of their Pods | [[05 - High Availability Control Planes]] |
| AV-7 | Can no webhook block its own recovery? | B | With `failurePolicy: Fail`, a webhook whose Pods are gone can refuse the Pods that would replace them | `kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations -o yaml`: read `failurePolicy`, `rules`, `namespaceSelector` | [[05 - Admission Control, Webhooks and CEL Policies]] |
| AV-8 | Does every node carry a correct zone label? | A | Spreading and the reaction to a zone failure are calculated from it. A missing label is not an error | `kubectl get nodes -L topology.kubernetes.io/zone` | [[03 - Placement - Affinity, Taints and Topology Spread]] |
| AV-9 | Has a power cut of one control plane node and of one worker been rehearsed, with measured times? | A | A machine that vanishes is noticed much later than a process that crashes. Only a test shows your real numbers | The test report, with date and version | [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |

The documentation goes further in one place: "Operating etcd clusters for Kubernetes" recommends five members in production. Three survive one failure, five survive two. The trade-off is in [[05 - High Availability Control Planes]].

The marks assume a cluster that must survive the loss of a zone. A small cluster on one machine or in one place can be a sensible design too ([[01 - Reference Architectures]]). Then write that down as the accepted scope, and AV-1 to AV-6 turn into one question: how long does the rebuild take, and who has agreed to that?

### Security

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| SE-1 | Does *every* API server authorize with `Node` and `RBAC` (role-based access control), with `NodeRestriction` on and `AlwaysAllow` nowhere? | B | The upstream default is `AlwaysAllow`. `NodeRestriction` limits what a stolen node credential can change | `kubectl get --raw /flagz`, or the flags in each `kube-apiserver` manifest. Check every server | [[12 - Cluster Hardening and Benchmarks]] |
| SE-2 | Are the API server, the kubelets and etcd unreachable from the internet, and etcd also from Pods and ordinary nodes? | B | Access to etcd equals root in the cluster. No API server rule applies there | Firewall rules, plus a dated connection test from outside and from a Pod | [[12 - Cluster Hardening and Benchmarks]] |
| SE-3 | Do people log in through an identity provider, and is every `system:masters` credential locked away? | B | This group bypasses all authorization checks and cannot be limited by changing bindings | Ask how three named people log in. Confirm that `super-admin.conf` is not on any machine | [[02 - Authentication]] |
| SE-4 | Can you name every subject of `cluster-admin`, and does no application or team role contain `*`, `escalate`, or an open `bind` or `impersonate`? | B | Each one is a way to become administrator | `kubectl get clusterrolebindings -o wide`, then read the unusual ones | [[03 - Authorization and RBAC]] |
| SE-5 | Do anonymous callers reach only health paths, the version and, if needed, `cluster-info`? | B | A binding for `system:unauthenticated` gives rights to everybody who reaches the port | Search the bindings for `system:unauthenticated` and `system:anonymous` | [[02 - Authentication]] |
| SE-6 | Does every kubelet refuse anonymous requests, use mode `Webhook`, and have the read-only port off? | B | A kubelet started with flags only allows everybody everything, including commands in containers | The kubelet configuration on one node of each type. From outside the node, port 10250 must answer 401 without a credential | [[12 - Cluster Hardening and Benchmarks]] |
| SE-7 | Does every namespace enforce a Pod Security level, with a reason for each `privileged` one? | B | The admission plugin is on by default, but without labels or configured defaults it restricts nothing | `kubectl get ns -L pod-security.kubernetes.io/enforce` | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| SE-8 | Has a test shown that a forbidden connection between two Pods fails, and does each namespace start from default-deny, at least for incoming traffic, with a plan for outgoing? | B | The API stores a NetworkPolicy even if no network plugin enforces it | The dated test result. `kubectl get networkpolicies -A` shows only that objects exist | [[10 - Network Policies]] |
| SE-9 | In a cloud, is the metadata address blocked for Pods that do not need it? | B | It can hand out the node's cloud credentials | A dated connection test from an ordinary Pod | [[01 - The Kubernetes Threat Model and Attack Paths]] |
| SE-10 | Are Secrets encrypted at rest, *all* of them, on all API servers? | B | By default they are stored unencrypted. Turning encryption on changes only what is written afterwards | Read one **test** Secret from etcd with `etcdctl get`. The value must begin with `k8s:enc:`. Ask for the record of the migration | [[08 - Secrets Management and Encryption at Rest]] |
| SE-11 | Is it a decision, with an owner, what each admission webhook does when it fails? | A | `Fail` stops writes. `Ignore` lets everything pass, and nobody sees it | List `failurePolicy` and `timeoutSeconds` of all webhooks. Compare them with a written list of owners | [[05 - Admission Control, Webhooks and CEL Policies]] |
| SE-12 | Do production images come only from known registries, by digest or with a verified signature? | A | A tag can point to other content tomorrow | The admission policy, and a dated test with an image that must be refused | [[09 - Image and Supply Chain Security]] |
| SE-13 | Does every API server have an audit policy **and** a backend, and has a known request been found outside the machine? | B | With only one of the two, nothing is recorded. kubeadm sets neither | Both flags on every server. Then search the log system for one request by its time and user | [[03 - Events, Audit Logs and Tracing]] |
| SE-14 | Do nodes run a maintained kernel and runtime, with `seccompDefault: true` and a limit on process IDs per Pod? | A | Without a profile, containers run with no system call filter. Without a limit, one Pod can use up all process IDs of the node | The kubelet configuration, and `kubectl get nodes -o wide` for kernel and runtime | [[04 - Node Operating System, Kernel and Runtime Setup]] |
| SE-15 | Is the cluster on a supported minor version, at a patch level that contains the published fixes? | B | See below | `kubectl version`, `kubectl get nodes`. Compare with the official CVE feed | [[01 - The Kubernetes Project - SIGs, KEPs and Releases]] |
| SE-16 | May only administrators change Namespaces, webhook configurations, admission policies and CustomResourceDefinitions? | B | Whoever may relabel a namespace can lift its Pod Security level | `kubectl auth can-i patch namespaces --as=<user> --as-group=<group>` for a typical member of each team | [[05 - Admission Control, Webhooks and CEL Policies]] |

**The patch level in SE-15, as an example of how to judge it.** A CVE is a public identifier for a vulnerability. On 2026-12-08 the project published two rated High: CVE-2026-126533 (in the garbage collector of `kube-controller-manager`) and CVE-2026-124275 (in `kube-apiserver`). Both are fixed in v1.35.12, v1.36.8 and v1.37.4. The code of v1.38.0 contains both fixes too (derived from `metadata/metadata.go` and `util/jsonpath/jsonpath.go` in `staging/src/k8s.io/client-go`, because the announcements do not name v1.38.0). A cluster at v1.37.3 or v1.36.7 therefore fails this question, although its minor version is supported. The changelog of v1.37.4 listed the fixes without the CVE numbers, so decide by the announcements and not by the changelog. Check also what runs beside Kubernetes. For example, ingress-nginx has been retired since March 2026, and the project will not fix CVE-2026-116472, which was published in November ([[08 - Ingress]]).

This table is a selection. The Security Checklist has more items, for example the placement of sensitive Pods, encryption between Pods, and AppArmor or SELinux profiles. Add those that your threats call for ([[01 - The Kubernetes Threat Model and Attack Paths]]).

### Capacity and scale

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| SC-1 | Is the expected maximum of nodes, Pods, Services and stored objects written down and compared with the limits? | A | The documented envelope is 5,000 nodes, 150,000 Pods, 300,000 containers and 110 Pods per node, all together. Your own limits usually come earlier | The document. `apiserver_resource_objects` for the present state | [[08 - Scale Limits and Performance]] |
| SC-2 | Does the Pod range have a block for every node you will ever have, plus replacements? | B | This limit is hard. A `/16` with `/24` blocks ends at 256 nodes, and the next one gets no Pod network | Range and mask of the controller manager, or the plugin's own address management. 2^(node mask - range mask) | [[01 - The Network Model and CNI]] |
| SC-3 | Do the Pod, Service and node ranges not overlap with each other or with any network that Pods must reach? | B | Traffic to the overlapping network goes to the wrong place, and the ranges are hard to change later | The address plan. `kubectl get servicecidrs` | [[01 - The Network Model and CNI]] |
| SC-4 | Does every node reserve CPU and memory for the system? | B | By default Pods may request the whole node except 100 MiB of memory. The kubelet then competes with the Pods | Compare `status.capacity` and `status.allocatable` of a node | [[08 - Resource Requests, Limits and Quality of Service]] |
| SC-5 | Does the *effective* `evictionHard` contain memory, node disk and image disk? | B | Setting one value in the main configuration file switches the other thresholds off. The node then fills its disk without defence. A drop-in file on top of a main file is the exception: there the others stay | The kubelet's `/configz` for one node of each type | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] |
| SC-6 | Was etcd's space quota chosen on purpose, and was the disk measured under load? | B | At the quota (2 GiB by default) the whole cluster refuses writes. A slow disk makes every write slow | Flag `--quota-backend-bytes` on each member. The 99th percentile of `etcd_disk_wal_fsync_duration_seconds` stays below 10 ms | [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| SC-7 | Does every shared namespace have a ResourceQuota and a LimitRange, with room for a rollout? | A | Without a quota one team can use up the cluster. Without room for the surge, a rollout stops | `kubectl get resourcequota,limitrange -A` | [[08 - Resource Requests, Limits and Quality of Service]] |
| SC-8 | Do heavy API clients have their own ServiceAccount, and are rejections by priority level on a dashboard? | A | API Priority and Fairness separates clients by identity. Clients that share one also share its limit | `apiserver_flowcontrol_rejected_requests_total` by `priority_level`. `kubectl get flowschemas` | [[04 - API Priority and Fairness]] |
| SC-9 | Can the node autoscaler add the nodes you count on: its own limit, the cloud quota, the free addresses? | A | It stops at the smallest of the three. Pods then stay `Pending` | The limits in its configuration, the quota page of the cloud account, the subnet's free addresses | [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]] |
| SC-10 | Do the requests of all important Pods still fit after the loss of one zone? | B | New machines may be hard to get at the moment when everybody else needs them too | Sum of requests against allocatable without the largest zone | [[09 - Cost and Efficiency]] |
| SC-11 | Are there few priority classes, with a quota on the high ones, and do cluster-essential add-ons have a system class? | A | If everybody is important, nobody is. Preemption does not guarantee that a PodDisruptionBudget holds | `kubectl get priorityclasses`. `spec.priorityClassName` of the add-ons | [[04 - Priority and Preemption]] |
| SC-12 | Were the memory limits of CoreDNS, metrics-server and the network plugin's controllers adapted to the size of the cluster? | A | Add-on defaults come from small and medium clusters. In a large one they are killed again and again | Limits against usage, and `kubectl get pods -n kube-system` for restarts | [[08 - Scale Limits and Performance]] |

For SC-10, "important" is a decision too. If batch work may wait, leave it out of the sum and give it a lower priority.

### Operability

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| OP-1 | Are all API servers, etcd members, schedulers, controller managers, kubelets and kube-proxies monitored, and does an alert fire when one of them is missing? | B | A missing metric looks like good news. On kubeadm clusters several of these answer only on their own node | The list of targets, counted against the list of machines. A rule on absent data | [[02 - Metrics and Monitoring]] |
| OP-2 | Is there an alert on etcd's file size against its quota, and one on the `NOSPACE` alarm? | B | A full etcd refuses writes and its Pod stays Ready. `/readyz` and `/livez` do not look at this alarm | The rule. `etcdctl endpoint status --cluster -w table` and `etcdctl alarm list` | [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| OP-3 | Is there an alert on the age of the leader Leases of the scheduler and the controller manager? | B | With an expired credential, the controller manager is `Running` and `1/1` but does nothing | `kubectl -n kube-system get lease kube-scheduler kube-controller-manager -o yaml`, field `renewTime` | [[06 - Troubleshooting Clusters and Nodes]] |
| OP-4 | Are certificates watched from outside the cluster, with weeks of warning, and failed kubelet renewals too? | B | When a kubelet certificate has expired, the metric for the time left reports `+Inf`. A rule of the form "less than 7 days" goes silent | The external check. The rule on kubelet renewal errors | [[03 - Cluster PKI and Certificates]] |
| OP-5 | Do failing webhooks, webhooks that failed open and unavailable APIServices (registrations of extension APIs) raise alerts? | B | The first stops writes. The second skips your policy without a trace for the user. The third blocks every namespace deletion | Rules on `apiserver_admission_webhook_rejection_total`, `..._fail_open_total` and `aggregator_unavailable_apiservice`. `kubectl get apiservices` | [[02 - Metrics and Monitoring]] |
| OP-6 | Do alerts cover nodes that are not Ready, `SystemOOM` events (the whole node ran out of memory) and a slow PLEG (Pod Lifecycle Event Generator, the kubelet's loop that lists containers)? | A | A node-wide memory kill does not appear under the container that died | The rules, and one alert that has really fired | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] |
| OP-7 | Is the API probed from outside, and does a permanent test alert reach a person if it stops? | B | A monitoring system inside a dead cluster reports nothing | Ask what you would receive if the whole cluster lost power | [[02 - Metrics and Monitoring]] |
| OP-8 | Do container logs, kubelet and control plane logs and `Warning` events leave the machines? | B | Pod logs go with the Pod. Events live for about an hour. The machine you need is the one that died | Find yesterday's log line of a deleted Pod, and yesterday's `FailedScheduling` | [[01 - Logging]] |
| OP-9 | Is there a tested runbook for: full etcd, webhook deadlock, dead node with a volume, API down, expired certificate? | B | Each of these has a wrong first step that makes it worse, such as a forced deletion while the old node may still run | The runbook, with the date of its last rehearsal | [[06 - Troubleshooting Clusters and Nodes]] |
| OP-10 | Can the people on call reach the control plane machines and the runbooks without the cluster? | B | If login, documentation or name resolution depend on the cluster, they fail together with it | One person on call shows it, on their own laptop | [[06 - Troubleshooting Clusters and Nodes]] |

### Recovery

RPO, the recovery point objective, is how much recent change you accept to lose. RTO, the recovery time objective, is how long the recovery may take.

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| RE-1 | Do etcd snapshots run on a schedule that meets the RPO, leave the site, and raise an alert if the newest *verified* one is too old? | B | The worst loss is the interval plus the time of the copy. Counting successful jobs does not show that a file is usable | Timestamps in the remote location. The rule | [[07 - Backup, Restore and Disaster Recovery]] |
| RE-2 | Was a whole cluster rebuilt from backups in the last year, by somebody who did not write the procedure? | B | A backup that was never restored is an assumption. The measured duration is your RTO | The report: date, duration, what was missing | [[07 - Backup, Restore and Disaster Recovery]] |
| RE-3 | Are the CA keys, the service account key and the encryption keys stored encrypted, *apart* from the snapshots, and reachable without the cluster? | B | A CA is a certificate authority, the signer of certificates. Without the keys a snapshot can be worthless. With them in the same place, it is the whole cluster for a thief | Location and access list of both. Never open the keys in the review | [[07 - Backup, Restore and Disaster Recovery]] |
| RE-4 | Does the restore procedure use `--bump-revision` with `--mark-compacted`, a new cluster token, and only `etcdutl`? | B | Without the bump, clients can watch from a version that does not exist yet. They get no error and no events | Read the commands. `etcdctl` of version 3.7 can no longer restore | [[07 - Backup, Restore and Disaster Recovery]] |
| RE-5 | Does it list what stays stopped after a restore: node autoscalers, operators, CronJobs, and the pruning of GitOps tools (deployment from Git)? | B | The restored API is older than the world. Automation then removes machines and disks that it does not know | The list, with the commands to stop each one | [[07 - Backup, Restore and Disaster Recovery]] |
| RE-6 | Are the end dates of all CAs and certificates known, and does something renew the control plane certificates at least once a year? | B | kubeadm's defaults are 10 years for CAs and 1 year for the rest. By default, only the kubelet renews its client certificate by itself | `kubeadm certs check-expiration` on each control plane node | [[03 - Cluster PKI and Certificates]] |
| RE-7 | Is every old encryption key kept as long as a snapshot needs it? | B | One object that cannot be decrypted makes the whole list fail | The key history against the age of the oldest snapshot | [[08 - Secrets Management and Encryption at Rest]] |
| RE-8 | For every volume with important data: is there a backup outside the storage system, and was its *content* checked after a restore? | B | etcd snapshots hold no volume data. A backup made with Velero, a common backup tool, can be `Completed` without the data of a volume | Backup details per volume. The query that was run on the restored data | [[06 - Running Stateful Workloads]] |
| RE-9 | Does the emergency credential work today, and does its use raise an alert? | A | You need it on the day when the identity provider is down too | Date of the last test, and the alert that it caused | [[02 - Authentication]] |

### Change

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| CH-1 | Is the end of support written down, with an upgrade planned before it? | B | After it there are no fixes, not even for security. v1.35 ends on 2027-02-28, v1.36 on 2027-06-28, v1.37 on 2027-10-28, v1.38 on 2028-02-28 | The calendar entry with an owner | [[06 - Upgrades, Version Skew and API Deprecations]] |
| CH-2 | Is every kubelet at most three minor versions older than the API servers, also after the *next* control plane upgrade, and none newer? | B | The version skew policy does not allow other combinations, so they are not supported | `kubectl get nodes`, column `VERSION` | [[06 - Upgrades, Version Skew and API Deprecations]] |
| CH-3 | Is no deprecated API in use whose removal is near? | A | On the day of the upgrade the request is refused, often in a pipeline that nobody watches | `apiserver_requested_deprecated_apis` on **every** API server, collected over weeks | [[06 - Upgrades, Version Skew and API Deprecations]] |
| CH-4 | Is every feature gate that you set on a list with a reason, and are none removed or locked to another value in the next version? | A | A removed gate stops the component at start. This includes a line that only says `true`. v1.38 removed 30 | `featureGates` and `--feature-gates` in all manifests, kubelet files and node images, against the next version's list | [[06 - Upgrades, Version Skew and API Deprecations]] |
| CH-5 | Is no alpha feature in use on a cluster that you cannot delete? | A | Alpha can change or disappear without a way to migrate | The same list, with the stage of each gate | [[04 - The Kubernetes API - Objects, Groups and Versions]] |
| CH-6 | Does every add-on name the current *and* the next Kubernetes version as supported? | A | Many projects follow months later. The add-on then decides the date of your upgrade | The table of add-on, version, owner and supported range | [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]] |
| CH-7 | Has the next upgrade been done on a test cluster with the same add-ons and policies? | A | kubeadm reports success when the new Pod is `Running`. A container that crashes in a loop is `Running` too | The report, with the checks after each node | [[06 - Upgrades, Version Skew and API Deprecations]] |
| CH-8 | Can every node be drained today? | B | One budget with 0 allowed disruptions stops the upgrade, and the urgent patch too | `kubectl get pdb -A`, column `ALLOWED DISRUPTIONS` | [[10 - Disruptions, Eviction and Graceful Shutdown]] |
| CH-9 | Do all control plane nodes have the same flags, patches and extra files, and are these in Git? | A | Patches are not stored in the cluster. An upgrade without them removes your settings | Compare the static Pod manifests of all control plane nodes with each other and with `kubeadm-config` | [[02 - Building a Cluster with kubeadm]] |
| CH-10 | Is kube-proxy's mode set explicitly, and is it not `ipvs`? | A | `ipvs` is planned to be off by default in v1.40 and removed in v1.43. An empty mode is planned to change its meaning in v1.40 | `mode` in the ConfigMap `kube-proxy` in `kube-system` | [[05 - kube-proxy and the Service Data Plane]] |
| CH-11 | Can nothing change a *running* node outside your rollout, such as an automatic package update? | A | A package update can restart a host daemon on all nodes within the same hour. In one published incident this removed the network plugin's rules ([[03 - Failure Case Studies]]) | The timers and services on one node of each type that install packages, and the time at which they run | [[04 - Node Operating System, Kernel and Runtime Setup]] |

### Cost

Cost questions rarely block a start. They are here because the first bill arrives after everybody has stopped looking.

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| CO-1 | Do you know, for each node pool, how much is allocatable, requested and really used? | A | Each gap has another cause and another team that can close it | `kubectl describe node` for requests. The monitoring system for usage | [[09 - Cost and Efficiency]] |
| CO-2 | Is the reserve for a zone, a node and a rollout a written number? | A | A reserve that nobody wrote down looks like waste, and the next clean-up removes it | The number, compared with SC-10 | [[09 - Cost and Efficiency]] |
| CO-3 | Does every namespace have an owner who sees its cost? | A | Only the owner can correct requests | Owner label on each namespace, and the report they receive | [[09 - Cost and Efficiency]] |
| CO-4 | Are load balancers and expensive storage limited by quota? | A | One manifest can create a paid resource, and no CPU graph shows it | `services.loadbalancers` and the storage entries in `kubectl describe quota -A` | [[11 - Multi-Tenancy]] |
| CO-5 | Does the node autoscaler really remove nodes, and do you know what stops it? | A | One Pod with a disk-backed `emptyDir` can keep a node alive in Cluster Autoscaler's default setting | Node count at night against the day. The autoscaler's own events | [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]] |
| CO-6 | Does somebody look for `Released` volumes, `Unused` claims and leftovers of deleted clusters? | A | They cost the same as useful ones | `kubectl get pv`, and the condition `Unused` on claims | [[09 - Cost and Efficiency]] |
| CO-7 | Is no managed cluster in paid extended support without a reason? | A | On EKS, Amazon's managed Kubernetes, the hourly fee of the control plane is six times as high there (prices read 2026-12-28) | The provider's version page and the bill | [[09 - Cost and Efficiency]] |

### If somebody else runs the control plane

On a managed platform, do not skip the questions. Split them:

- **The provider answers, with a document:** AV-1 to AV-3, SC-6, OP-2, OP-3, RE-1, RE-4. The evidence is a page of their documentation with the date on which you read it. For etcd that is all you will get.
- **You still answer, because there is a switch:** SE-2 (is the endpoint public?), SE-10 (who holds the key?), SE-13 (is the audit log switched on, and for how long is it kept?), CH-1 and CO-7.
- **Nothing changes:** everything about nodes, add-ons, namespaces, permissions and volumes.

One new question appears: *what do we do if the provider loses the cluster?* The answer is a rebuild from Git and from data backups, so RE-2 and RE-8 become more important, not less. The differences per platform are in [[01 - EKS - What Differs]], [[03 - GKE and AKS - What Differs]] and, for a self-run distribution with its own datastore, [[02 - MicroK8s - What Differs]]. There, the etcd questions do not apply as written.

## Track 2: the workload

The same columns. The examples use a Deployment `web` in the namespace `shop`.

### Resources and quality of service

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WQ-1 | Does every container, sidecars included, have CPU and memory requests that come from measurements? | B | The scheduler, the autoscalers and the eviction order all calculate with requests | `kubectl -n shop get pods -l app=web -o yaml`, compared with one or two weeks of usage | [[08 - Resource Requests, Limits and Quality of Service]] |
| WQ-2 | Does every container have a memory limit that is not below its request, and does the program know it? | B | Without a limit a leak becomes the node's problem. A heap larger than the limit ends in a kill | Limits in the live Pod, against the heap or worker settings | [[08 - Resource Requests, Limits and Quality of Service]] |
| WQ-3 | Is `status.qosClass` the class that you intended, in the *running* Pod? | A | An injected proxy without limits turns a `Guaranteed` Pod into a `Burstable` one | `kubectl -n shop get pods -o custom-columns=NAME:.metadata.name,QOS:.status.qosClass` | [[03 - Init Containers, Sidecars and Multi-Container Patterns]] |
| WQ-4 | Do Pods that write to local disk have an ephemeral storage request, and every `emptyDir` a `sizeLimit`? | A | A Pod that fills the disk endangers all its neighbours | The fields in the template | [[01 - Volumes and Ephemeral Storage]] |

### Probes and startup

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WP-1 | Does every container that serves traffic have a readiness probe that fails when it cannot serve? | B | Readiness decides about traffic and about the progress of a rollout. Without it, a broken version replaces the good one | The probe, and a test in which the endpoint fails | [[02 - Pod Lifecycle, Probes and Termination]] |
| WP-2 | If there is a liveness probe, which hang does it detect, and does it check nothing outside the process? | B | A liveness probe that asks the database restarts all replicas when the database has a short outage | Read what the endpoint does. Block the dependency in a test, and count restarts | [[02 - Pod Lifecycle, Probes and Termination]] |
| WP-3 | Is the startup budget longer than the slowest measured start, with cold caches? | B | Otherwise a slow day turns into an endless restart | `failureThreshold` x `periodSeconds` of the startup probe, against the measurement | [[02 - Pod Lifecycle, Probes and Termination]] |
| WP-4 | Was `timeoutSeconds` chosen on purpose? | A | The default is 1 second. A busy but healthy process misses it | The fields, against the slowest answer under load | [[02 - Pod Lifecycle, Probes and Termination]] |

### Graceful shutdown and disruption budgets

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WD-1 | Does the program handle `SIGTERM`, and is the grace period longer than the `preStop` pause plus the longest request, plus the sidecars? | B | At the end of the grace period open requests are cut | Add up the four numbers. They usually belong to different teams | [[02 - Pod Lifecycle, Probes and Termination]] |
| WD-2 | Does a rolling restart under load, and a drain under load, cause no client errors? | B | Stopping a container and removing it from traffic happen at the same time, and neither waits for the other | The dated test, with the count of failed requests | [[10 - Disruptions, Eviction and Graceful Shutdown]] |
| WD-3 | Is there a PodDisruptionBudget that allows at least 1 disruption, also at the smallest replica count? | B | 0 blocks every drain. No budget lets a drain take all replicas | `kubectl -n shop get pdb`, with the autoscaler at its minimum | [[10 - Disruptions, Eviction and Graceful Shutdown]] |
| WD-4 | Does the team know what the budget does *not* cover? | A | Rollouts, scale-down, node failure and pressure on the node ignore it | Ask. The answer is a table in the linked file | [[10 - Disruptions, Eviction and Graceful Shutdown]] |

### Replicas and spread

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WR-1 | Are there at least two replicas, or does an owner accept an outage of minutes? | B | After a power loss, a replacement for a lost Pod is created only after about 340 to 360 seconds with default settings | `spec.replicas`, or `minReplicas` of the autoscaler | [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |
| WR-2 | Are the replicas *now* in different zones and on different nodes, by a rule and not by luck? | B | The built-in default spread is only a preference. A rollout can undo a good distribution | `kubectl -n shop get pods -o wide`, plus `topologySpreadConstraints` | [[03 - Placement - Affinity, Taints and Topology Spread]] |
| WR-3 | Can replacements start while a zone is down? | A | With the hard rule `DoNotSchedule` and the default `nodeTaintsPolicy: Ignore`, the dead zone still counts, and new Pods can stay `Pending` | `nodeTaintsPolicy` in the constraint. A test with one zone cordoned | [[03 - Placement - Affinity, Taints and Topology Spread]] |

### Rollout and rollback

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WU-1 | Can the old and the new version run side by side, database schema included? | B | Every rolling update runs both at once | Ask for the last schema change, and how it was split | [[11 - Designing Applications for Kubernetes]] |
| WU-2 | Does the pipeline wait for the rollout, and does somebody hear about a failure? | B | `kubectl apply` succeeds before anything starts. Kubernetes stops a bad rollout but does not undo it | The pipeline step `kubectl rollout status --timeout=...`, and a failed run | [[04 - ReplicaSets and Deployments]] |
| WU-3 | Does the rollback bring back the configuration too, and was it practised? | A | `kubectl rollout undo` restores only the Pod template. If Git still has the bad version, the next sync brings it back | The dated exercise | [[04 - ReplicaSets and Deployments]] |
| WU-4 | Do quota and nodes have room for the surge? | A | A rollout that cannot create the extra Pod waits | (replicas + surge) x requests, against the quota | [[04 - ReplicaSets and Deployments]] |

### Configuration and Secrets

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WC-1 | Is nothing confidential in a ConfigMap, in the image or in Git? | B | Base64 is not encryption, and Git remembers | Search repository history and rendered manifests | [[09 - ConfigMaps, Secrets and the Downward API]] |
| WC-2 | Does a changed configuration reach the Pods in a controlled way? | A | Environment variables and `subPath` files keep the old value until the container starts again. Then replicas differ, depending on when they restarted | Versioned names, or a documented reload | [[09 - ConfigMaps, Secrets and the Downward API]] |
| WC-3 | Does the program refuse to start with an invalid configuration? | A | A crash during a rollout is contained by the rollout. A silent fallback is not | A test with a broken file | [[09 - ConfigMaps, Secrets and the Downward API]] |
| WC-4 | Can each credential be replaced without an outage, and how long does that take? | A | After a leak this is your reaction time | The dated exercise | [[08 - Secrets Management and Encryption at Rest]] |

### Identity and permissions

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WI-1 | Does the workload have its own ServiceAccount, and is no token mounted if it does not call the API? | A | Every right that is given to `default` belongs to every Pod that names no account | `serviceAccountName` and `automountServiceAccountToken` in the live Pod | [[04 - Service Accounts and Workload Identity]] |
| WI-2 | Can you explain each permission of that account? | A | A stolen token can do whatever the account may do | `kubectl auth can-i --list -n shop --as=system:serviceaccount:shop:web` | [[03 - Authorization and RBAC]] |
| WI-3 | Do the Pods pass the `restricted` level, or is each deviation written down? | B | Root, added capabilities and host access turn a flaw in the program into a flaw of the node | The namespace's label. For a test, a server-side dry run of a higher level | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| WI-4 | Is the image pinned by digest, scanned, and rebuilt on a schedule? | A | An image that nobody rebuilds collects known vulnerabilities | `image` in the template, the date of the base image, the last scan | [[09 - Image and Supply Chain Security]] |

### Network exposure and policy

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WN-1 | Is every way in from outside intended, node ports included? | B | A `LoadBalancer` Service opens node ports by default, and `loadBalancerSourceRanges` does not protect them | `kubectl -n shop get svc`, columns `TYPE` and `PORT(S)` | [[05 - kube-proxy and the Service Data Plane]] |
| WN-2 | Do policies allow exactly the known clients and dependencies, DNS over UDP and TCP included, and was a forbidden connection tested? | B | Default-deny for egress blocks DNS, and then almost everything fails with name errors | The policies, beside a list of real connections. The dated test | [[10 - Network Policies]] |
| WN-3 | Does the Service select only the Pods of this workload, and does it have ready endpoints? | B | A named `targetPort` that no container has gives no error | `kubectl -n shop get endpointslices -l kubernetes.io/service-name=web -o yaml` | [[04 - Services and EndpointSlices]] |
| WN-4 | Is traffic from outside encrypted, and does somebody hear about it before the certificate ends? | B | Expiry is the one outage with a known date | The certificate at the public name, and the alert | [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]] |

### Storage and data protection

Skip this table if the workload keeps no data. First verify that: look for claims, and ask where uploads and sessions go.

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WS-1 | For each volume, is it written down what happens if it is lost? | B | Without this answer nobody can judge the other three | The list, signed by the owner of the data | [[06 - Running Stateful Workloads]] |
| WS-2 | Is the reclaim policy of each volume a decision? | B | The default for dynamically created volumes is `Delete`: deleting the claim destroys the disk | `kubectl get pv`, column `RECLAIM POLICY` | [[02 - Persistent Volumes, Claims and Storage Classes]] |
| WS-3 | Was a backup restored in the last month, and was the restored data queried? | B | Replication and snapshots in the same system are not a backup | The dated report | [[06 - Running Stateful Workloads]] |
| WS-4 | Is there a rehearsed procedure for a dead node, and does it begin with confirming that the machine is off? | B | After a power loss, a StatefulSet Pod is not replaced by itself as long as the Node object exists. Forcing it while the old one still writes can destroy data | The procedure, and the name of the person who can switch a machine off | [[05 - StatefulSets]] |

### Observability

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WO-1 | Is there an objective that a user would recognise, with an alert on it? | B | A platform sees Pods. Only you can see that orders fail | The objective, the rule, and an alert that has fired in a test | [[02 - Metrics and Monitoring]] |
| WO-2 | Do logs go to standard output, structured and without secrets, and are they found after the Pod is gone? | A | The files on the node disappear with the Pod | Search the log system for a deleted Pod | [[01 - Logging]] |
| WO-3 | Do alerts cover restarts, unavailable replicas, a stuck rollout and, for a CronJob, the age of the last success? | A | Phase `Running` includes a container that crashes in a loop. A CronJob that never starts produces no failure | The rules | [[04 - Troubleshooting Workloads]] |
| WO-4 | Does a person on call know this workload, with a runbook and access? | B | An alert without a reader is a log line | Ask who was called last, and what they did | [[04 - Troubleshooting Workloads]] |

### Dependencies

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WX-1 | For each dependency: what does the user see when it is slow, and when it is gone? | B | A slow dependency without a timeout holds threads until this service fails too | A table with one row per dependency, filled in from tests | [[11 - Designing Applications for Kubernetes]] |
| WX-2 | Does every network call have a timeout, and do retries exist in one layer only, with a limit? | B | Retries in three layers multiply. They finish off a service that is trying to recover | Configuration of client, proxy and gateway side by side | [[11 - Designing Applications for Kubernetes]] |
| WX-3 | Does the program start without its dependencies, and recover when they return? | A | After a zone outage everything starts at once, in no useful order | A test: start it first, then the dependency | [[11 - Designing Applications for Kubernetes]] |
| WX-4 | Does the number of connections fit what stands behind it, at the maximum replica count plus the surge? | B | The peak moment is a rollout under full load | (maximum + surge) x pool size, against the database's limit | [[11 - Designing Applications for Kubernetes]] |
| WX-5 | Is it safe to repeat every operation that a client, a queue or a Job may repeat? | B | A Pod killed between "write" and "reply" makes the client send the request again | Ask what happens if the same message arrives twice. The test that shows it | [[11 - Designing Applications for Kubernetes]] |

### Autoscaling

| ID | Question | Level | Why it matters | How to check (example) | Explained in |
|---|---|---|---|---|---|
| WA-1 | Is `spec.replicas` absent from the manifest if a HorizontalPodAutoscaler (HPA) manages it? | B | Each apply resets the count to the number in the file, also at the busiest moment | The rendered manifest in Git. Remove the field with the documented handover | [[06 - Declarative Management and Server-Side Apply]] |
| WA-2 | Does `minReplicas` carry the load after the loss of a zone? | B | The autoscaler reacts to load over minutes. A failure gives no such time | Load per replica at peak x replicas left | [[05 - Autoscaling Pods - HPA, VPA and KEDA]] |
| WA-3 | Is `maxReplicas` safe for the dependencies and the quota, with an alert when it is reached? | B | At the maximum the service has stopped scaling, and nothing else says so | See WX-4. The rule | [[05 - Autoscaling Pods - HPA, VPA and KEDA]] |
| WA-4 | Does the autoscaler have a working metric now, and is there an alert if it loses it? | A | If the metric is missing, it does nothing. One sidecar without a request is enough for `Utilization` | `kubectl -n shop describe hpa web`, condition `ScalingActive` | [[05 - Autoscaling Pods - HPA, VPA and KEDA]] |

## Surprising defaults a review most often catches

"Most often" is my estimate from reading the whole series, not a measurement. What the entries have in common: the configuration looks complete, no component complains, and the behaviour is not what people assume. Read a sentence from the first column aloud in a review, and ask who agrees.

**The cluster looks healthy, but it is not**

| What people assume | What happens | Explained in |
|---|---|---|
| "etcd is Ready, so etcd is fine" | At its space quota, 2 GiB by default, etcd refuses all writes and its Pod stays Ready | [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| "All control plane Pods are Running, so everything works" | A controller manager with an expired credential is `Running` and `1/1`, and nothing is reconciled | [[06 - Troubleshooting Clusters and Nodes]] |
| "Port 6443 answers, so the server is good" | A server without its etcd member still accepts TCP connections for 70 to 85 seconds | [[05 - High Availability Control Planes]] |
| "The upgrade said success" | kubeadm waits for the phase `Running`, which does not mean healthy | [[06 - Upgrades, Version Skew and API Deprecations]] |
| "No data in the alert, so no problem" | A query on a series that does not exist returns nothing, and nothing does not fire | [[02 - Metrics and Monitoring]] |
| "We will look at the events tomorrow" | Events expire after about an hour | [[03 - Events, Audit Logs and Tracing]] |

**The protection exists only on paper**

| What people assume | What happens | Explained in |
|---|---|---|
| "We have NetworkPolicies" | Without a plugin that enforces them, they are stored and filter nothing. On EKS, enforcement must be switched on | [[10 - Network Policies]], [[01 - EKS - What Differs]] |
| "Pod Security is on by default" | The plugin is on. A namespace without a label is not restricted | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| "Containers have a system call filter" | Unset seccomp means `Unconfined`, unless the kubelet has `seccompDefault: true` | [[07 - Sandboxing and Runtime Security]] |
| "Secrets are encrypted" | Upstream stores them unencrypted in etcd until you configure a provider. Existing ones stay as they are until they are rewritten | [[08 - Secrets Management and Encryption at Rest]] |
| "We wrote an audit policy" | Without a backend nothing is recorded | [[03 - Events, Audit Logs and Tracing]] |
| "Pod tokens live for an hour" | With the default flag, a mounted token can stay valid for up to a year, or until its Pod is gone | [[04 - Service Accounts and Workload Identity]] |
| "I only added one admission plugin" | In kubeadm's `extraArgs`, your entry replaces kubeadm's own. Without `NodeRestriction` in the list, it is off | [[12 - Cluster Hardening and Benchmarks]] |
| "The load balancer filters by source address" | `loadBalancerSourceRanges` does not apply to the node ports of the same Service | [[05 - kube-proxy and the Service Data Plane]] |

**The node is less protected than it seems**

| What people assume | What happens | Explained in |
|---|---|---|
| "I raised the memory threshold for eviction" | One value in the main file sets the other thresholds to 0, unless `mergeDefaultEvictionSettings` is `true` | [[10 - Disruptions, Eviction and Graceful Shutdown]] |
| "The node keeps something for itself" | Almost nothing is reserved until you configure it | [[08 - Resource Requests, Limits and Quality of Service]] |
| "A clean reboot stops Pods gracefully" | Graceful node shutdown does nothing until its two periods are set | [[10 - Disruptions, Eviction and Graceful Shutdown]] |
| "The node is drained, so I can switch it off" | It can still forward connections from external load balancers to Pods on other nodes | [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] |

**The workload is less protected than it seems**

| What people assume | What happens | Explained in |
|---|---|---|
| "The PodDisruptionBudget guarantees two Pods" | It limits evictions only. Rollouts, scale-down and node failures do not ask, and preemption only tries to respect it | [[10 - Disruptions, Eviction and Graceful Shutdown]] |
| "Kubernetes rolls back a bad release" | It stops the rollout and reports it. Going back is your job | [[04 - ReplicaSets and Deployments]] |
| "The database Pod moves to another node" | After a power loss a StatefulSet Pod stays `Terminating` until somebody confirms that the machine is off, or until the Node object is deleted | [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |
| "The disk stays when I delete the claim" | The default reclaim policy of dynamic volumes is `Delete` | [[02 - Persistent Volumes, Claims and Storage Classes]] |
| "CoreDNS is safe during a drain" | kubeadm creates two replicas, no budget, and only a preference for different nodes | [[07 - Cluster DNS and Service Discovery]] |
| "The backup is Completed" | Velero can complete without the data of a volume for which it had no method | [[07 - Backup, Restore and Disaster Recovery]] |

> [!tip] Use this section as a quiz
> Take five first-column sentences to a team meeting and ask "true or false?". Every wrong answer points to a file that is worth reading together.

## Worked examples

> [!info] Illustrative review
> The cluster, the service, the people, the dates and all numbers are invented. The arithmetic follows the rules in the linked files. Nothing was run. The version facts, the CVE numbers and the support dates are real, as of 2026-12-29.

### Example 1: the review of `prod-a` and `web`

**The cluster.** `prod-a` was built with kubeadm and runs v1.37.2. It has 3 control plane nodes, two in zone A and one in zone B, and 12 workers, four in each of the zones A, B and C. Each worker has 15 allocatable CPUs.

**The service.** `web` in `shop` is a stateless HTTP service with a database outside the cluster. An HPA scales it between 3 and 20 replicas. The planned date is 2027-01-18. The review takes place on 2026-12-29.

The scribe wrote down these findings. Questions that passed are left out.

| # | Question | Observed | Level | Decision |
|---|---|---|---|---|
| 1 | AV-1 | Zone A holds 2 of 3 etcd members | B | **Exception**, see example 3 |
| 2 | AV-3 | The load balancer checks TCP port 6443 | B | Fix: HTTPS check of `/readyz` |
| 3 | SE-13 | `--audit-policy-file` is set, but no log path and no webhook backend | B | Fix, then find a known request in the log system |
| 4 | SE-15 | v1.37.2 lacks the fixes for CVE-2026-126533 and CVE-2026-124275 | B | Fix: upgrade to v1.37.4 |
| 5 | SC-5 | The kubelet file contains `evictionHard: {memory.available: 500Mi}` and nothing else | B | Fix: `mergeDefaultEvictionSettings: true` |
| 6 | SC-10 | Requests of 118 CPUs, see below | B | Fix: one more worker per zone |
| 7 | OP-2 | etcd's file is at 1,610 MB. No alert, no quota set | B | Fix: set the quota, add the rule |
| 8 | RE-1 | Snapshots every 6 hours, agreed RPO 1 hour | B | Fix: every 30 minutes |
| 9 | WD-3 | The budget has `minAvailable: 3` | B | Fix: `maxUnavailable: 1` |
| 10 | WD-1 | Grace period 30 s, needs 35 s | B | Fix: 45 s |
| 11 | WX-4 | Up to 250 database connections, limit 200 | B | Fix: `maxReplicas: 14` |
| 12 | WA-1 | `replicas: 3` is in the manifest | B | Fix, with the documented handover |
| 13 | WI-1 | `web` uses the `default` ServiceAccount, token mounted | A | Plan: next release, owner `shop-team` |

**The arithmetic behind the rows:**

- **Row 1.** Three members need two for a quorum. Without zone A, one is left. 1 < 2, so no write succeeds. Without zone B, two are left and the cluster continues.
- **Row 6.** 12 x 15 = 180 CPUs allocatable. 118 / 180 = 66% looks relaxed. Without one zone, 8 x 15 = 120 are left, and 118 / 120 = 98%. On paper it fits. In practice free CPU is spread over 8 nodes in pieces that may be too small, and there is no room for a rollout. With 15 workers, five per zone, 10 x 15 = 150 are left, and 118 / 150 = 79%.
- **Row 7.** 2 GiB is 2,147 MB. 1,610 / 2,147 = 75%. The etcd file in this series recommends a warning at 70%.
- **Row 8.** The worst loss is interval plus copy: 6 h + 20 min = 6 h 20 min. With 30 minutes and a copy of 20 minutes it is 50 minutes, which is below one hour.
- **Row 9.** At 3 replicas, `disruptionsAllowed` is 3 healthy - 3 required = 0. No node with a `web` Pod can be drained at night, when the HPA is at its minimum. With `maxUnavailable: 1` it is 3 - (3 - 1) = 1.
- **Row 10.** `preStop` pause 10 s + longest request 25 s = 35 s. The grace period starts with the pause, so at 30 s the last requests are cut. 45 s leaves a margin of 10 s.
- **Row 11.** The surge is 25% of 20, rounded up: 5. (20 + 5) x 10 connections per Pod = 250. With a maximum of 14, the surge is 3.5, rounded up to 4, and (14 + 4) x 10 = 180. Pods that are still terminating can hold connections for a while as well, so 20 spare connections are a margin and not a luxury.

**What the numbers have in common.** Rows 6, 9, 10 and 11 are invisible in any single manifest. Each needs values from two or three places: the HPA and the budget, the hook and the slowest request, the HPA and the database. That is the main reason for a meeting instead of a linter.

The corrected budget:

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web
  namespace: shop
spec:
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app: web
```

**The result:** 13 findings, 12 of them blocking. Eleven are to be fixed before 2027-01-18, one is accepted as an exception, and one advisory finding is planned. On 2026-12-29 the answer is "not ready", which is a normal result three weeks before the date.

### Example 2: one question, from level 0 to level 3

Question OP-3 asks for an alert on the leader Leases. Follow the answers:

1. "The controller manager is monitored." Level 0. The reviewer asks how.
2. The owner shows a rule that fires if the Pod is not Ready. Level 1. The reviewer opens [[06 - Troubleshooting Clusters and Nodes]]: a copy that does not lead reports healthy. With an expired credential, all three copies stay `1/1`. The rule can never see this fault.
3. The owner shows the live Lease objects. `renewTime` is two seconds old. Level 2. This proves that a leader exists *today*. It does not prove that somebody will hear about it when that changes.
4. The team adds a rule on the age of `renewTime`. In a test cluster they stop all copies of the controller manager. The alert arrives after two minutes. Level 3, with a date. The question is closed.

Between steps 1 and 4 the configuration of the controller manager has not changed at all. What changed is what the team knows.

### Example 3: one accepted exception

Row 1 cannot be fixed in three weeks: the machines for a control plane node in zone C arrive in March. The risk owner accepts it:

```yaml
# not-validated: a record format for this review, not a Kubernetes object
id: 2026-12-cluster-prod-a-01
question: AV-1
level: blocking
risk: If zone A fails, etcd loses its quorum. Running Pods continue, but nothing can be changed, scaled or replaced until zone A returns or etcd is restored.
reason: Machines for zone C are delivered in March 2027.
compensation:
  - Snapshots every 30 minutes, stored outside zone A.
  - Recovery from a lost quorum rehearsed on a test cluster before go-live.
  - minReplicas of web raised, so that zones B and C carry the peak without new Pods.
owner: head of platform operations (a named person)
approver: director responsible for the shop (a named person)
accepted_on: 2026-12-30
expires_on: 2027-03-31
early_end:
  - A control plane node in zone C is available.
  - Zone A has any outage that affects the cluster.
closed_by_evidence: null
```

Read the compensations again. None of them makes the failure less likely. They make it shorter, rehearsed and less harmful, and that is honest. "We will be careful" is not a compensation.

**What happens on 2027-04-01?** If the node is in place, somebody shows the output for AV-1, and a repeated failover test, and the finding is closed. If it is not, the exception is no longer valid, and the blocking finding is open in a system that is live. The approver decides again: a new date with new facts, or moving `web` elsewhere. The one result that must not happen is that nobody notices the date. So put it into the same calendar as the certificates.

## Good practice

- **Send the questions two weeks ahead.** Rule of thumb. The purpose is to have gaps fixed, and not to surprise anybody. To test it, count how many findings are fixed before the meeting starts.
- **Ask "show me", not "do you have".** Rule of thumb. Write the level of evidence beside each passed answer. If most say 1, you reviewed the repository and not the system.
- **Review the platform once, not in every workload review.** Rule of thumb. A workload team should be able to link the cluster's last result. If they answer platform questions again, the platform has not published them.
- **Protect the meaning of "blocking".** Rule of thumb. In this file the mark is for gaps that can lose data, control of the cluster or the whole service, or that cannot be repaired later. That is still a majority of the questions, because the rest was left out. To test your marks, count exceptions: if every second go-live needs one for the same question, the mark is wrong, or the platform must solve it for everybody.
- **Turn repeated findings into defaults.** Rule of thumb. A question that fails three times should become an admission policy, a template or an alert. See the next section.
- **Restrict who can read the findings.** Rule of thumb. The list of open security gaps is useful to an attacker too.
- **Evaluate each item on its merits.** Documented, in the caution of the Security Checklist: Kubernetes security is not one size fits all.
- **Treat a finding as a success of the review.** Rule of thumb. A team that is punished for a finding brings fewer of them next time. The gaps stay.

### Keeping the review alive

A review result ages in three ways: the system changes, Kubernetes changes, and the knowledge behind the questions changes. Tie the repetition to events, not only to the calendar:

| Event | Ask again |
|---|---|
| New minor version of Kubernetes | CH-1 to CH-7, CH-10, and every question whose answer rests on a default. Read the version's urgent notes for new questions |
| Announcement of a vulnerability | SE-15 on the same day |
| New add-on, webhook or operator | AV-6, AV-7, SE-4, SE-11, SC-12, CH-6 |
| The cluster has doubled in nodes or Pods | All of SC, plus SE-8 with real traffic |
| Change of the load balancer, network plugin or storage | AV-3, SE-8, SC-2, WD-2, RE-8 |
| New node image or node pool | SC-4, SC-5, SE-14, CH-11 |
| New dependency or schema change in a workload | WU-1, WX-1 to WX-5, WN-2 |
| Incident | The question that should have caught it |
| Expiry date of an exception | That question |
| Every quarter | RE-1, RE-2 (is it still planned?), the list of exceptions, CO-1 to CO-7 |

**Write the version beside each answer.** "Passed on v1.37.4 on 2027-01-12" tells the next reviewer what to repeat. Defaults do change. These changes are already announced, and each one affects a row above:

| Announced change | Planned for | Rows |
|---|---|---|
| `ipvs` mode of kube-proxy is off by default, then removed | v1.40, v1.43 | CH-10 |
| An empty kube-proxy mode means `nftables` | v1.40 | CH-10 |
| The kubelet's fallback for containerd 1.x goes away | v1.39, according to the kubelet's metric | SE-14, CH-6 |
| Support for `Service.spec.externalIPs` in kube-proxy is off by default | v1.40 at the earliest | WN-1 |

Plans can change. [[06 - Upgrades, Version Skew and API Deprecations]] tells the story of an announced change that did not happen, so check the release notes of the version that you install.

**Move questions out of the review when a machine can ask them:**

| Kind of question | Better place | Example |
|---|---|---|
| A field must have a value | Admission policy, first in audit mode | WQ-2, WI-3, SE-7 |
| A setting of a component | Benchmark tool on a schedule | SE-1, SE-6 |
| A value must stay below a limit | Alert | OP-2, CH-3, SC-6 |
| A date must not pass | Alert from outside the cluster | OP-4, RE-6, CH-1 |
| Something must work | Scheduled test | SE-8, RE-1, RE-2 |
| Two teams must agree on a number | **Stays in the review** | WD-1, WX-4, SC-10 |
| Somebody must accept a risk | **Stays in the review** | Every exception |

The last two rows are what the meeting is for. A good review becomes shorter each year, because more of it runs by itself. The policy mechanisms are in [[05 - Admission Control, Webhooks and CEL Policies]] and [[10 - Policy Engines - Kyverno and Gatekeeper]].

**Remove questions too.** A question that has passed everywhere for two years, and that an automatic check now covers, costs attention. Attention is the scarce resource of a review.

## Failure modes

How reviews themselves fail:

| Symptom | Cause | Fix |
|---|---|---|
| Everything passed, and the outage came three weeks later | Answers were accepted without evidence | Write the level of evidence beside each answer. Require level 3 for everything that must *work* |
| The review is one day before the launch, and all findings become exceptions | It is a gate and not a tool | Ask the design questions before building, and the rest two to four weeks ahead |
| The same finding returns at every review | It is a gap of the platform, and each team works around it | Fix it once, in the platform or as a default |
| Exceptions from last year are still "temporary" | No expiry date, or a date that nobody watches | An alert on the date. After it, the finding is blocking again |
| "The platform team accepted the risk" | A team was named as owner, and not a person | One name per exception, and a new decision when this person leaves |
| Teams answer "yes" to everything | Findings are treated as failure | Measure findings that were fixed, not questions that were passed |
| The list has 300 questions, and people read none of them | Each incident added one, nothing was ever removed | Remove, merge, automate. Keep what a person must judge |
| The backup question passed, and the restore failed | The question asked for a backup, and backups existed | Ask for the restore. Phrase each question by the *result* that you need |
| Correct answers for the wrong cluster | The commands ran against staging | Name context and version in every piece of evidence ([[05 - kubectl and kubeconfig]]) |
| One of three API servers has old flags, and nobody saw it | The check went through the load balancer to one server | Check each server by its own address |
| The review passed on v1.36. On v1.38 a component does not start | The result was reused after an upgrade | Bind each answer to a version, and repeat the CH questions |
| The benchmark is green, and a team has `*` rights | A tool compares settings and cannot judge permissions | Use tools for settings, people for meaning ([[12 - Cluster Hardening and Benchmarks]]) |
| The workload passed, its database was never asked about | The scope stopped at the namespace | WX-1 lists every dependency, also those outside the cluster |

## Debugging

### When a check gives no clear answer

| Situation | What it means | What to do |
|---|---|---|
| `Forbidden` | You may not see it. This says nothing about the answer | Let the owner run it. Do not widen your own rights for a review |
| An empty list | Nothing exists, *or* the wrong namespace, context or label | Repeat with `-A`, and check a neighbour that must exist |
| Git and the live object differ | Somebody or something else writes the field | `kubectl get <object> -o yaml --show-managed-fields` names the writer ([[06 - Declarative Management and Server-Side Apply]]). The difference is a finding of its own |
| `kubeadm-config` and the running flags differ | A manual change on one node, which the next upgrade will undo | Compare all control plane nodes. Finding for CH-9 |
| A metric does not exist | The event never happened, the metric was renamed, or nobody collects it | Decide which one, with the table in [[02 - Metrics and Monitoring]]. Do not write "0" |
| Two people give different answers | The question is unclear, or the system is not what one of them believes | Look at the running system together. Then rewrite the question |
| Nobody knows | A real finding | Record it with an owner. Finding out is the fix |

### Follow one doubt to the mechanism

If an answer sounds right but feels wrong, use this order:

1. **Which component would do this?** For "the policy blocks it": the network plugin, not the API server.
2. **What does it read?** The object, a flag, a file on the node?
3. **Where would its failure be visible?** An event, a condition, a metric, or nowhere? "Nowhere" means that you need a test.
4. **What is the default if the setting is missing?** Look it up in the linked file. Do not answer from memory, because defaults change.

This is the same method as walking the chain in [[01 - How Kubernetes Works - From kubectl apply to a Running Container]], used before the failure and not after it.

### Where the docs and the code differ

These rows concern the documentation pages from which this review was built.

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Memory limit and request | Security Checklist: a limit "equal or inferior to the request". Application Security Checklist: "equal to or greater than the request" | A request above the limit is refused with `must be less than or equal to memory limit of ...` (`pkg/apis/core/validation/validation.go`, `validateResourceRequirements`) | The two pages contradict each other. The second one is possible. Read the first as "do not set the limit above the request". WQ-2 follows the second |
| AppArmor profile | Security Checklist: enforced per container "with an annotation". The AppArmor tutorial: annotations were used before v1.30, now the field `appArmorProfile` | The field exists in the security context. The annotation constants are named `Deprecated...` (`staging/src/k8s.io/api/core/v1/annotation_key_constants.go`) | Use the field |
| Reserved node prefix | Security Checklist: `NodeRestriction` stops a kubelet from using the `node-restriction.kubernetes.io/` *annotation* | The plugin checks *labels* with this prefix (`plugin/pkg/admission/noderestriction/admission.go`) | For isolation, use a node label with this prefix |
| Login methods | "Production environment" lists HTTP basic authentication | No such authenticator is built (derived from `pkg/kubeapiserver/authenticator/config.go`) | Not an option. See SE-3 |

A related contradiction exists between two documentation pages about AV-3. The kubeadm page on high availability describes a TCP check of the API server's port. The page "Kubernetes API health endpoints" says that traffic should be routed away when `/readyz` fails. This file follows the second. The details are in [[05 - High Availability Control Planes]].

## Checklist

The one-page version. Each box stands for a group of questions above.

**The review itself**

- [ ] The reviewer did not build the system, and a person with the right to accept risks is named.
- [ ] Every passed answer has evidence, a date and a version.
- [ ] Every exception has a person, a compensation and an expiry date in a calendar.

**The cluster**

- [ ] Any one machine and any one zone can fail, and somebody has tried it. (AV-1, AV-2, AV-9)
- [ ] The API load balancer checks `/readyz`. DNS, ingress and webhooks are redundant. (AV-3 to AV-7)
- [ ] We know every administrator. The emergency credential is locked away and tested. (SE-3, SE-4, RE-9)
- [ ] API server, kubelets and etcd refuse strangers, and we have tested it. (SE-1, SE-2, SE-5, SE-6)
- [ ] Every namespace enforces a Pod Security level. A forbidden connection fails. (SE-7, SE-8)
- [ ] Secrets are encrypted at rest. The audit log arrives somewhere else. (SE-10, SE-13)
- [ ] The patch level contains all published fixes. (SE-15)
- [ ] Address ranges, etcd quota, node reservations and eviction thresholds were chosen, not inherited. (SC-2 to SC-6)
- [ ] The important Pods fit without one zone. (SC-10)
- [ ] The silent failures have alerts: full etcd, nobody leads, certificates, webhooks, missing data. (OP-1 to OP-5)
- [ ] Monitoring and logs survive the cluster. The people on call can work without it. (OP-7, OP-8, OP-10)
- [ ] A whole cluster was rebuilt from backups this year, with keys that are stored apart. (RE-1 to RE-5)
- [ ] The next upgrade has a date, all add-ons support it, and every node can be drained. (CH-1 to CH-8)
- [ ] Nothing changes a running node outside our rollout. (CH-11)
- [ ] Somebody sees the cost of each namespace. (CO-1, CO-3)

**The workload**

- [ ] Requests come from measurements, and every container has a memory limit. (WQ-1, WQ-2)
- [ ] Readiness is honest, liveness is local, the startup budget is generous. (WP-1 to WP-3)
- [ ] A rolling restart and a drain under load cause no errors. (WD-1 to WD-3)
- [ ] Two or more replicas in different zones, and replacements can start when one is down. (WR-1 to WR-3)
- [ ] The pipeline notices a failed rollout. A rollback was practised, configuration included. (WU-1 to WU-3)
- [ ] No secret in Git. Every credential can be replaced without an outage. (WC-1, WC-4)
- [ ] Own ServiceAccount, few permissions, `restricted` or a written reason. (WI-1 to WI-3)
- [ ] Every way in is intended, and policies were tested with real traffic. (WN-1, WN-2)
- [ ] Every volume has a restored backup, and there is a procedure for a dead node. (WS-1 to WS-4)
- [ ] An alert on what users feel reaches a person who can act. (WO-1, WO-4)
- [ ] We have seen what happens when each dependency is slow or gone. (WX-1 to WX-3, WX-5)
- [ ] Maximum replicas plus surge fit the database, the quota and the nodes. (WX-4, WU-4, WA-3)

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **Find the paper protection.** Goal: feel the difference between levels 2 and 3. Create a default-deny NetworkPolicy, then test a connection that it should block. Observe whether your cluster's network plugin enforces it, and what the API shows in both cases.
2. **Review a stranger.** Goal: practise asking for evidence. Take an open source application's manifests that you did not write, and answer track 2 from the manifests alone. Observe how many questions the files cannot answer, and whom you would have to ask.
3. **Find the numbers that belong together.** Goal: repeat rows 9 to 11 of the example for a Deployment with an autoscaler and a budget. Predict `disruptionsAllowed` at the minimum, then compare it with the live object.
4. **Let an exception expire.** Goal: test your process, not your cluster. Create an exception that ends tomorrow. Observe who notices, and how.

## Sources

**Kubernetes documentation** (kubernetes.io, source of 2026-12-27):

- Security Checklist: `/docs/concepts/security/security-checklist/`
- Application Security Checklist: `/docs/concepts/security/application-security-checklist/`
- Production environment: `/docs/setup/production-environment/`
- Considerations for large clusters: `/docs/setup/best-practices/cluster-large/`
- Running in multiple zones: `/docs/setup/best-practices/multiple-zones/`
- Operating etcd clusters for Kubernetes: `/docs/tasks/administer-cluster/configure-upgrade-etcd/`
- Kubernetes API health endpoints: `/docs/reference/using-api/health-checks/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Restrict a Container's Access to Resources with AppArmor: `/docs/tutorials/security/apparmor/`
- Patch Releases: `/releases/patch-releases/`, from `data/releases/schedule.yaml` (support dates in CH-1)
- Official CVE Feed: `/docs/reference/issues-security/official-cve-feed/`, JSON read 2026-12-28 (CVE-2026-126533, CVE-2026-124275, CVE-2026-116472)

**Source code**, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0 (for the differences table):

- `pkg/apis/core/validation/validation.go`
- `staging/src/k8s.io/api/core/v1/annotation_key_constants.go`
- `plugin/pkg/admission/noderestriction/admission.go`
- `pkg/kubeapiserver/authenticator/config.go`
- `staging/src/k8s.io/client-go/metadata/metadata.go` and `staging/src/k8s.io/client-go/util/jsonpath/jsonpath.go` (the two fixes in SE-15)

**This series.** Every other fact comes from the file linked in the same row, where its own sources are listed. The questions were chosen from the checklists of the published files. Prices and platform facts have the reading dates of [[09 - Cost and Efficiency]] and [[01 - EKS - What Differs]].

## Self-check questions

1. The owner of a cluster says: "all namespaces have a default-deny NetworkPolicy, here is the list." Which level of evidence is this, and what is missing?
2. Why does the review ask for the age of a Lease, although the controller manager's Pod is `Running` and `1/1`?
3. An HPA has `minReplicas: 4` and the PodDisruptionBudget has `minAvailable: 75%`. What is `disruptionsAllowed` at the minimum? What if the minimum is 3?
4. A cluster runs v1.36.7. Its minor version is supported until 2027-06-28. Does it pass SE-15?
5. `maxReplicas` is 30, `maxSurge` is 25%, each Pod opens 8 connections. How many connections must the database accept, before you count terminating Pods?
6. An exception for a blocking finding expired yesterday. The team says that nothing has changed and wants to continue. What happens now?
7. Three workload teams have the same finding: no PodDisruptionBudget. What should the platform team do?
8. Your control plane is managed by a cloud provider. Which recovery question becomes more important, and why?

> [!success]- Answers
> 1. Level 2: the live objects exist. Missing is level 3, a dated test in which a forbidden connection fails, because the API stores policies even if no plugin enforces them. (SE-8)
> 2. A copy that does not lead reports healthy. With an expired credential no copy can lead, and all of them stay `1/1`. Only the Lease shows that nobody works. (OP-3)
> 3. 75% of 4 is 3, so 4 - 3 = 1. With 3 replicas, 75% is 2.25, rounded up to 3, so 3 - 3 = 0, and every drain is blocked. (WD-3)
> 4. No. CVE-2026-126533 and CVE-2026-124275 are fixed in v1.36.8. A supported minor version is not enough. The patch level counts.
> 5. The surge is 7.5, rounded up to 8. (30 + 8) x 8 = 304 connections. (WX-4)
> 6. The exception is no longer valid. The finding is open again and blocking. The approver decides again with current facts, and signs a new exception with a new date or demands the fix. Silence is not an extension.
> 7. Solve it once: a budget in the shared template or chart, and an admission policy or a report that finds workloads without one. A finding that repeats is a gap of the platform.
> 8. RE-2 and RE-8: rebuilding from Git and from data backups. You have no access to etcd, so you cannot restore a snapshot yourself. The rebuild is your only own way back.

**Next:** [[03 - Failure Case Studies]]
