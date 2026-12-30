#kubernetes #operations

# Failure Case Studies

> [!abstract] What you will learn
> - Twelve real incidents that involved Kubernetes, each told only from what the affected people published themselves.
> - For each one: what happened, the timeline in outline, the cause as the authors give it, how it was noticed, and what they changed.
> - How each story maps onto the mechanisms, the troubleshooting symptoms and the review questions of this book.
> - Why DNS turns a control plane problem into an outage for users, and why a restart can make things worse.
> - Which patterns repeat across the incidents, and which incidents show each pattern.
> - What postmortems tend to leave out, and how to read them with that in mind.

## Summary

The rest of this book explains how the parts work. This file shows how they failed for other people. A **postmortem** is a report written after an incident to explain it and to prevent the next one.

The most useful result comes from reading the twelve side by side (the patterns are my own reading):

1. **Most began with ordinary work**: an upgrade, a new monitoring agent, a new cluster, an automatic security patch.
2. **The dangerous condition was often older than the trigger.** It had been waiting for days, months or years.
3. **DNS was the amplifier.** In three incidents running services failed because names no longer resolved, and in two more DNS failed during the repair.
4. **The first repair often made it worse**, usually because it was a restart that needed the broken part.
5. **The tools for noticing and repairing were inside the broken area.**

> [!info] The rule for this file
> Every incident comes from a first-party page that I fetched and read as raw text on 2026-12-29. First-party means: written by the affected organisation, by the Kubernetes project, or in one case by the person who owned the cluster. If a detail is not in the source, it is not here. Text in quotation marks is copied from the source. Everything under a heading "In this book's terms" is **my analysis**, not a statement of the authors.

Two gaps follow from that rule. No incident here has the connection tracking table as its main cause, and none was caused by a removed API version. Reports on both subjects exist, but I could not read a first-party version of a suitable one. For the mechanisms see [[05 - Troubleshooting Cluster Networking]] and [[06 - Upgrades, Version Skew and API Deprecations]].

## How to read these stories

Terms have the meaning from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]. The sources use older words such as "master". I write "control plane node", except in quotations.

| Term | One plain sentence |
|---|---|
| Trigger | The event that started the failure on that day. |
| Latent condition | A weakness that was already there and did no harm until the trigger came. |
| Blast radius | Everything that a failure can reach. |
| OOM | Out of memory: the Linux kernel kills a process because a limit or the machine's memory is used up. |
| CNI plugin | The network plugin that connects pods (Container Network Interface). |
| OPA | Open Policy Agent, a policy engine that can decide on API requests through an admission webhook. |
| QPS | Queries per second. |

References such as AV-7 or OP-4 are the question numbers in [[02 - Production Readiness Review]].

**A warning about old versions.** The oldest of these incidents is nine years old, and several reports name no Kubernetes version at all. I say that v1.38 behaves in a certain way only where another file of this book establishes it, and I link that file. Otherwise I say that I did not check.

## The incidents at a glance

| Incident | Date | Theme | Trigger, as the authors describe it |
|---|---|---|---|
| Zalando | 2019-01-07 | DNS | A slow downstream service, retries, and a spike of DNS queries |
| OpenAI | 2024-12-11 | Control plane overload | A new telemetry service on every node |
| Render | January 2022 | etcd and DNS | A memory spike in etcd |
| Monzo | 2017-10-27 | etcd client, service discovery | A normal deployment, two weeks after an etcd change |
| Kubernetes project, Boskos | 2019-03-26 | Upgrade | A node was drained during a cluster upgrade |
| CircleCI | 2023-03-14 | Upgrade | A Kubernetes upgrade in progress |
| UK Ministry of Justice, OPA | 2020-02-25 | Admission webhook | Replacing control plane nodes in an upgrade |
| vadosware | 2019-12 | Certificates | Expiry, then a reboot |
| Grafana Labs | 2019-07-19 | Scheduling | A new workload on a full cluster |
| Blue Matador | 2019-06-15 and 16 | Node memory | A log agent that used more and more memory |
| UK Ministry of Justice, disks | 2023-09-18 | Node disk | New nodes with smaller disks |
| Datadog | 2023-03-08 | Network, many clusters | An automatic security update on the nodes |

## Worked examples

> [!info] These examples are real, not illustrative
> Unlike the worked examples in the other files, nothing here was invented or calculated by me, except where a sentence says so. Times are given as in each source, in the source's time zone.

### DNS

#### Zalando: a total DNS outage (2019-01-07)

**Source.** "Total DNS outage in Kubernetes cluster", in Zalando's public repository. The file was added on 2019-02-04.

**What happened.** Product and outfit pages of the Zalando Fashion Store returned many errors for over 1 hour. The errors came from an aggregation service in one Kubernetes cluster. The authors say the outage "was ultimately caused by an outage of the Kubernetes cluster DNS infrastructure".

**Timeline in outline.** The report gives an order of events without clock times.

1. Calls to one downstream service began to time out. The aggregation service answered with 404, and clients retried.
2. More requests meant more DNS queries to CoreDNS, the cluster's DNS server.
3. The memory use of the CoreDNS pods rose, and they were OOM-killed at the same time.
4. They did not recover. They kept running out of memory and being killed, so there was no DNS in the whole cluster.
5. An engineer changed the memory requests and limits from `100Mi` to `2000Mi`. CoreDNS recovered, and then the shop did.

**Cause, as the authors give it.** They call DNS the biggest factor, and list others: the retries, a Node.js application that did not cache lookups, the "ndots 5 problem" with 10 queries for each lookup of an external name, short-lived connections, and a memory limit based on historical usage.

**How it was detected.** Slowly. The monitoring in the cluster was "completely down", because it needed to reach external services to send alerts. The on-call engineer of the aggregation service had to call the Kubernetes on-call engineer.

**What they changed.** The action items were: a DNS setup on every node (CoreDNS behind dnsmasq), better alerts from outside the clusters, and an easier way to escalate to other teams.

#### In this book's terms: Zalando

*My analysis.*

- **Mechanism.** [[07 - Cluster DNS and Service Discovery]] counts the same 10 queries for an external name with `ndots:5`, and it describes the node-local DNS cache. That file also shows that kubeadm's CoreDNS still has a fixed memory limit, 170Mi, so the failure is still possible in v1.38 if the load grows.
- **Why it could not recover.** A restarted pod met the same load with the same limit. A limit protects the node, but for a shared service it also decides how it fails: all copies at once.
- **Symptom.** Path 6 in [[05 - Troubleshooting Cluster Networking]], and "OOMKilled" in [[04 - Troubleshooting Workloads]].
- **What would have caught it.** SC-12 asks whether the memory limit of CoreDNS was adapted to the cluster. OP-7 asks for a probe from outside. WX-2 asks for retries in one layer only, with a limit.

### Control plane overload

#### OpenAI: a telemetry agent and the API servers (2024-12-11)

**Source.** The write-up on OpenAI's status page for the incident "API, ChatGPT & Sora Facing Issues". It was published on 2024-12-12 in Pacific time (2024-12-13 01:17 UTC).

**What happened.** All OpenAI services had significant degradation or were completely unavailable between 3:16 PM and 7:38 PM PST. A new telemetry service was meant to collect metrics of the Kubernetes control plane. Its configuration "unintentionally caused every node in each cluster to execute resource-intensive Kubernetes API operations whose cost scaled with the size of the cluster". The API servers were overwhelmed, and the control plane went down in most of the large clusters.

**Timeline in outline (PST).**

| Time | Event |
|---|---|
| December 10 | Deployed to a staging cluster, works as expected |
| 2:23 PM | Change merged |
| 2:51 to 3:20 PM | Applied to all clusters |
| 3:13 PM | Alerts fired |
| 3:16 PM | Minor customer impact began, and the root cause was identified |
| 3:40 PM | Maximum customer impact |
| 4:36 PM | First cluster recovered |
| 7:38 PM | All clusters recovered |

**Cause, as the authors give it.** The API load of the new service, which broke service discovery through DNS. DNS caches hid the problem at first. As records expired over the following 20 minutes, services began to fail, and by then the rollout had continued. Before the rollout they had checked CPU and memory, but not the load on the API servers.

**How it was detected.** By their own tools, a few minutes before customers saw an effect. Detection was not the problem, access was: to remove the service they needed the control plane, which was overloaded.

**How they recovered.** Three efforts in parallel: make clusters smaller, block network access to the admin APIs, and scale up the API servers.

**What they changed.** The write-up announces phased rollouts that also watch the health of the control plane, fault injection tests, emergency access to the API servers, less dependence of the workloads on the control plane, and better caching and rate limits for a faster recovery.

#### In this book's terms: OpenAI

*My analysis.*

- **Mechanism.** Cost per node times number of nodes: if each of *N* agents reads data that grows with *N*, the work grows with *N* squared. [[03 - Storage, Resource Versions and the Watch Cache]] explains what a list costs, and how an index by node lets an agent read only its own pods. [[04 - API Priority and Fairness]] explains the protection that the API server has today. The write-up does not say which operations were called, or whether that protection was configured.
- **DNS and the API server.** The write-up says that the API server is required for DNS resolution. [[07 - Cluster DNS and Service Discovery]] is more precise: a running CoreDNS keeps answering from its last known state, while a CoreDNS that *starts* without the API server cannot answer for cluster names. The next incident is about this difference. The write-up does not say why DNS failed here.
- **Locked out.** By default a kubeadm administrator is *not* exempt from priority and fairness, only `system:masters` is ([[04 - API Priority and Fairness]]). An emergency credential is therefore also a way through a full queue. It does not help if the server itself has no memory left.
- **Symptom.** "API overload" in [[06 - Troubleshooting Clusters and Nodes]].
- **What would have caught it.** SC-8: heavy API clients have their own ServiceAccount, and rejections are on a dashboard. RE-9: the emergency credential works. CH-7 would *not* have been enough, because a test cluster of ordinary size passed.

### etcd

#### Render: etcd memory, and DNS servers that could not start (January 2022)

**Source.** "Breaking down OpenAI's outage: How to avoid a hidden DNS dependency in Kubernetes", Render's blog, 2024-12-17. It is mostly a comment on OpenAI's incident and describes Render's own from almost three years earlier. It gives no exact day, no times and no duration.

**What happened.** "In January 2022, an etcd memory spike overloaded the Kubernetes control plane in one of Render's Frankfurt clusters." At first only operations such as new deploys and cron job runs failed. Then DNS failed, and requests to services that were already running failed too.

**Cause, as the author gives it.** The DNS servers ran on control plane nodes, and the team rebooted those nodes during the incident. The API server "is not required to resolve DNS, but it is required during DNS initialization". With the control plane down, the DNS servers could not restart. The author calls the core issue a data plane that "wasn't sufficiently isolated" from the control plane. The post does not say what caused the memory spike.

**How it was detected.** Not in the source.

**What they changed.** They moved CoreDNS to worker nodes, and etcd to dedicated nodes. The author reports a later test by reality: in May 2024 a telemetry service overwhelmed several of their control planes at the same time, and the impact was contained because CoreDNS was separate. After that they also began to monitor for expensive list requests from unexpected sources.

```mermaid
flowchart TD
  E["etcd memory spike"] --> A["Control plane overloaded"]
  A --> D["New deploys and cron jobs fail"]
  A --> R["Team reboots control plane nodes"]
  R --> C["CoreDNS on these nodes stops"]
  C --> S["CoreDNS cannot start without the API server"]
  S --> U["Running services cannot resolve names"]
```

The diagram is my drawing of the story in the source.

#### In this book's terms: Render

*My analysis.*

- **Mechanism.** [[07 - Cluster DNS and Service Discovery]] confirms both halves for CoreDNS v1.15.0. Without the API server a running copy continues. A new copy waits 5 seconds, then answers `SERVFAIL` for cluster names it does not know, and is not ready.
- **Placement.** [[05 - High Availability Control Planes]] notes that with kubeadm both CoreDNS replicas often sit on the first node, and that the documentation tells you to restart the Deployment after the next node has joined. A cluster can keep the starting position for years.
- **etcd's neighbours.** [[02 - etcd for Kubernetes - Data, Sizing and Operations]] covers memory, a disk of its own, and why each API server fails with its local member in the stacked layout.
- **Symptom.** "etcd unhealthy" in [[06 - Troubleshooting Clusters and Nodes]], followed by a DNS failure that looks like a separate problem.
- **What would have caught it.** AV-5 asks for DNS on different nodes. Add a question of your own: *on which kind of node* does it run? AV-9, the rehearsed loss of a control plane node, would show it only if the API is down at the same time.

#### Monzo: two bugs and an empty Service (2017-10-27)

**Source.** A post by Monzo's Head of Engineering in the Monzo community forum, 2017-10-30, in the thread "RESOLVED: Current account payments may fail - Major Outage (27/10/2017)".

**What happened.** The bank's prepaid product and its new current account were affected for around 1½ hours on a Friday afternoon. Monzo used linkerd, a proxy between services, which learned from Kubernetes where each service runs.

**Timeline in outline.**

| Time | Event |
|---|---|
| Two weeks before | etcd upgraded, and enlarged from three to nine members, three in each zone |
| One day before | A new service has problems and is scaled to no replicas. Its Kubernetes Service stays |
| 14:10 | A service needed for payments is deployed. All requests to it fail |
| 14:12 | Rolled back. The errors continue |
| 14:26 | Decision to restart all linkerd instances, several hundred |
| 14:37 | New linkerd instances cannot start, because kubelets fail to get configuration from the API servers. The three API server processes are restarted |
| 15:13 | All linkerd pods are restarted, and no service receives traffic. The incident is now a full platform outage |
| 15:27 | linkerd logs a `NullPointerException` while parsing the answer of the API server |
| 15:31 | The Service without endpoints is deleted. The platform recovers |

**Cause, as the authors give it.** Two independent faults. First, a bug in Kubernetes and the etcd client could make requests time out after a change of the etcd cluster, so linkerd did not receive updates. Second, linkerd and Kubernetes were incompatible: linkerd could not parse empty services. Restarting all instances exposed the second fault, and the author calls it "an unfortunate and poor decision".

**How it was detected.** The report says that an outage was declared internally at 14:16, after the rollback did not help. By 15:13 almost all automated alerts had been triggered.

**What they changed.** Planned steps: fix the bug in Kubernetes, roll out the corrected linkerd, build better health checks, dashboards and alerts, and improve communication.

#### In this book's terms: Monzo

*My analysis.*

- **Mechanism.** Service discovery depends on watches, and a client that receives nothing cannot tell "no change" from "broken". See [[03 - Storage, Resource Versions and the Watch Cache]] and [[01 - Controllers, Informers and the Reconciliation Loop]]. The bug is from 2017, and I did not check when it was fixed.
- **Empty is a legal state.** In v1.38 a Service that matches no pod still has an EndpointSlice, a placeholder without endpoints and ports ([[04 - Services and EndpointSlices]]). Every client of the API must accept it.
- **Nine members.** The arithmetic in the post is right: nine members need five, so four can be lost. etcd's own advice is probably no more than seven ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]). The post does not say that the number caused the bug, only that the reconfiguration triggered it.
- **Symptom.** Similar to "kube-proxy that does not sync" in [[05 - Troubleshooting Cluster Networking]]: traffic goes to addresses that no longer exist after a rollout.
- **What would have caught it.** CH-7, an upgrade tested with the same add-ons, if the test includes a *deployment afterwards* and a Service without endpoints. CH-6 covers the versions of add-ons.

### Upgrades

#### Kubernetes project: Boskos and the upgrade that found an old bug (2019-03-26)

**Source.** "March 26th, 2019 Boskos Outage", in the repository `kubernetes/test-infra`. The project's own test system runs on Kubernetes. Boskos is the service that lends cloud projects to test jobs. The file was added on 2019-03-26.

**What happened.** Boskos was stuck in a crash loop for just over nine hours. A required test of every pull request in `kubernetes/kubernetes` failed, so nothing could be merged there.

**Timeline in outline (PDT).**

| Time | Event |
|---|---|
| December 5 | A commit introduces a bug that prevents Boskos from starting |
| March 20 | The StatefulSet of Boskos is updated to the new image. The pod is not replaced, and nobody notices |
| About 17:20 to 17:40 | The upgrade of the cluster's nodes from 1.11 to 1.13 begins. It needs about ten hours for 150 nodes |
| 23:04 | The node with the only Boskos pod is drained. The new pod uses the new image and crashes |
| 02:50 | First report by a user |
| 07:16 | An engineer wakes up and sees the messages |
| 07:37 | The cause is found |
| 08:10 | A fixed version is deployed |

The source is not consistent about dates. Its impact section says February, while title and timeline say March, and its resolution section gives 10:04 for the fix. I follow the timeline.

**Cause, as the authors give it.** The bug, and a StatefulSet whose pod "was not replaced due to lack of any configuration to do so". The drain then used the newer specification for the first time.

**How it was detected.** By users. The monitoring showed the failure clearly, but "no alerting caught it".

**What they changed.** Action items: make deployments of Boskos really happen, automate them, and improve alerts. The lessons add that a ten-hour process should not begin shortly after 5 pm when somebody is watching only until 6 pm.

#### In this book's terms: Boskos

*My analysis.*

- **Mechanism.** The template in a StatefulSet is desired state for the *next* pod. A running pod keeps its old template until something replaces it. With the strategy `OnDelete` that is the rule. The default in v1.38 is `RollingUpdate`, which replaces pods by itself ([[05 - StatefulSets]]). The report says only that the StatefulSet was "not configured to perform updates", and does not name the strategy that was set.
- **Every drain is a deployment.** If objects and running pods differ, a drain rolls out the difference at a time that nobody chose.
- **Not an API problem.** The upgrade was the messenger. Rolling back Kubernetes would not have repaired Boskos.
- **Symptom.** "CrashLoopBackOff" and "A StatefulSet is stuck" in [[04 - Troubleshooting Workloads]].
- **What would have caught it.** WU-2: does the pipeline wait for the rollout? WO-3: an alert on unavailable replicas. WR-1: one replica is an accepted risk or a mistake. Before an upgrade, compare `currentRevision` with `updateRevision` of each StatefulSet.

#### CircleCI: kube-proxy and corrupted rules (2023-03-14)

**Source.** "Incident Report: 2023-03-14 - Delays Starting Jobs", CircleCI's discussion forum, 2023-03-24.

**What happened.** Pipelines of all customers were delayed from about 18:00 UTC, and in the end jobs did not run, until about 01:27 UTC. "In short, an ongoing Kubernetes upgrade created a version mismatch between kubelet and kubeproxy, leading to widespread networking failures in our main production cluster." The repair led to two further incidents with RabbitMQ, a message queue.

**Timeline in outline (UTC).**

| Time | Event |
|---|---|
| March 13 | Some components are updated. Metrics go missing. The change is reverted, and the metrics return |
| March 14, about 17:40 | A second attempt with a different approach |
| 18:00 | Communication errors begin |
| 20:00 to 21:00 | The DNS components are restarted. DNS resolution now fails completely |
| After that | One node is restarted, and requests related to it work again. All nodes are restarted |
| 23:00 | All nodes are done, and most jobs recover |
| 01:15, March 15 | All jobs run correctly |
| 02:50 and 09:50 | The two RabbitMQ incidents begin. The last one is resolved at 13:15 |

**Cause, as the authors give it.** The format of kube-proxy's rules changed between the two versions. After the rollback on March 13, a very small number of sync errors appeared in the logs and was not noticed. As pods and endpoints changed, errors increased, and on March 14 a spike "left the iptables on multiple nodes in a very corrupted state". The log said `Sync failed` and `Failed to execute iptables-restore`. The authors stress that there was not one single trigger.

**How it was detected.** Through errors in a service. Finding the place was hard, because kube-proxy and the DNS components "appeared to be healthy".

**What they changed.** A better upgrade process, and metrics and alerts for kube-proxy's sync errors. They were also evaluating a more resilient RabbitMQ.

#### In this book's terms: CircleCI

*My analysis.*

- **Mechanism.** [[05 - kube-proxy and the Service Data Plane]] explains how kube-proxy writes rules, retries after 30 seconds, and what remains in the kernel when it fails. The rules live in the *node*, not in the pod of kube-proxy. That is why going back to the old version did not go back to the old state, and why a reboot helped.
- **Versions.** The report names neither version, so I cannot say whether the pair was inside the supported skew. [[06 - Upgrades, Version Skew and API Deprecations]] has the rule for v1.38. I did not check whether this fault can happen between current versions.
- **Restarting DNS.** The report does not explain why resolution then failed completely. The behaviour fits what the Render incident shows: a DNS server that starts needs a working path to the API server, and here the Service network was damaged.
- **Symptom.** "kube-proxy that does not sync" in [[05 - Troubleshooting Cluster Networking]], which lists the same two log messages.
- **What would have caught it.** OP-1, if it includes `kubeproxy_sync_proxy_rules_iptables_restore_failures_total`. After a *rollback*, run the same checks as after an upgrade.

### Admission webhooks

#### UK Ministry of Justice: a lost label during an upgrade (2020-02-25)

**Source.** "Incident on 2020-02-25", in the incident log of the Cloud Platform team of the UK Ministry of Justice. The page has no publication date. It is short, and written as key facts.

**What happened.** During an upgrade from Kubernetes 1.13.12 to 1.14.10 with kOps, the first control plane node was replaced without a problem. The second came up without the network plugin Calico and other essential pods, and did not work. When the team tried to roll back, every new control plane node had the same problem.

**Timeline.** Fault at 07:32, team aware at 07:36, incident declared at 10:58, resolved at 17:07. The page gives 7 hours as the time to resolve, counted in support hours.

**Impact, as stated.** Slower API responses, because some calls went to control plane nodes that did not work, and a higher risk of losing the cluster, because it ran on a single one.

**Cause, as the authors give it.** The namespace `kube-system` had the label `openpolicyagent.org/webhook: ignore`, which told OPA to allow pods there. "Somehow, this label got removed, so the OPA was preventing pods from running on the new master nodes". The page does not say who or what removed it.

**How it was detected.** The team saw that the new nodes did not come up correctly.

**What they changed.** The page lists no follow-up actions. It does not even state the repair as a step, only the finding about the label.

#### In this book's terms: Ministry of Justice, OPA

*My analysis.*

- **Mechanism.** An exemption of a webhook is a label selector, and a label is ordinary data that can be deleted. [[05 - Admission Control, Webhooks and CEL Policies]] recommends to select by the immutable label `kubernetes.io/metadata.name`, and describes the bootstrap deadlock. The page does not say whether OPA refused the pods or could not be reached. For the new nodes the result is the same.
- **Why it waited for the upgrade.** Admission looks at a pod when it is created. Pods that were already running did not notice the missing label. New nodes needed new pods.
- **Why the rollback failed.** The fault was in the cluster's data, not in the version. A rollback of nodes does not touch it.
- **Symptom.** "The pod was never created" in [[04 - Troubleshooting Workloads]], and "A node is NotReady" with a missing network plugin in [[06 - Troubleshooting Clusters and Nodes]].
- **What would have caught it.** AV-7: can no webhook block its own recovery? SE-16: who may change Namespaces? And a test that costs a minute: before an upgrade, delete one pod of a DaemonSet in `kube-system` and see whether it returns.

### Certificates

#### vadosware: every certificate at once (December 2019)

**Source.** "2019-12 K8s certificate expiration outage", 2020-01-03, on the blog of the person who owned and ran this small cluster. It is the only incident here that is not from an organisation. I include it because I found no readable first-party report of a company about this theme.

**What happened.** The applications ran, but `kubectl` was refused with a certificate error, also on the server itself. The author rebooted the server. "Well that was a huge mistake": the kubelet did not start again. The API server's certificates had expired.

**Timeline in outline.** The logs in the post are from 2019-12-21. The first kubelet failures are from 04:04. New certificates let the kubelet start, but it was `Unauthorized`. At 07:48, after the file `kubelet-client-current.pem` was deleted, the errors stopped. Then the network component kube-router, CoreDNS, the ingress controller and cert-manager failed one after the other, because they held old credentials. The author gives roughly 8 to 12 hours of downtime.

**Cause, as the author gives it.** Expired TLS certificates. The tools of kubeadm, the installer, reported that they were good until 2020, "which was very confusing". Two other log messages had led the search in a wrong direction.

**How it was detected.** By chance, when a deployment did not work.

**What the author changed.** A calendar reminder, and a check that automatic renewal will happen. The author assumed that newer versions no longer have the problem.

#### In this book's terms: vadosware

*My analysis.*

- **Mechanism.** [[03 - Cluster PKI and Certificates]] lists every certificate of a kubeadm cluster, with its life and the way its expiry shows. In v1.38 the kubelet rotates its own client certificate. kubeadm renews the control plane certificates only when you upgrade or ask for it. So the assumption that it cannot happen again holds only for a cluster that is upgraded at least once a year.
- **The misleading message.** One of the author's false trails was `unable to load bootstrap kubeconfig`. That file explains that this message names a missing file while the cause is an expired kubelet certificate. The author quotes the line from a similar issue, not from the own log.
- **Why so many parts failed afterwards.** The post says that service account credentials no longer worked. In a kubeadm cluster this happens if the key pair `sa.key` is created again. The post does not list the replaced files, so this is my guess.
- **Symptom.** "Certificates expired" in [[06 - Troubleshooting Clusters and Nodes]], with the order in which the failures appear.
- **What would have caught it.** OP-4: certificates are watched from *outside*, with weeks of warning. RE-6: all end dates are known. RE-3: keys are backed up, so that you renew certificates and do not replace everything.

### Scheduling

#### Grafana Labs: preempted by its own replacement (2019-07-19)

**Source.** "How a Production Outage Was Caused Using Kubernetes Pod Priorities", Grafana Labs' blog, 2019-07-25.

**What happened.** The Hosted Prometheus service of Grafana Cloud had an outage of 26 minutes. No data was lost.

**Timeline in outline.**

1. On July 18, four priority classes were added to the clusters. `medium` was made the default for pods that name no class. They had been in use on an internal cluster for about 1 week.
2. On July 19, an engineer started a new dedicated Cortex cluster, the software behind the service, for a customer. Its configuration did not contain the new priorities, so its pods received the default, `medium`.
3. There was not enough room. The running production pods had not been updated and had no priority. A new Ingester pod, the component that holds recent data, preempted one of them.
4. The ReplicaSet created a replacement. It also received `medium`, and preempted another production Ingester.
5. This continued until all production Ingesters had been preempted.

**Cause, as the author gives it.** The order of the rollout: `medium` should not have become the default before the production Ingesters had their high priority.

**How it was detected.** Alerts based on the error budget paged the on-call engineer within 4 minutes. After about 5 more minutes the cause was known and the cluster was enlarged. About 5 minutes later the service was available again. Then it took about 10 minutes to repair authentication proxies that ran out of memory, because of more than ten times the usual requests, probably from retries.

**What they changed.** The priorities were corrected. Changes to cluster-wide objects now need a design document and more reviewers. The size of the proxies would be automated, and the retry behaviour of Prometheus investigated.

#### In this book's terms: Grafana Labs

*My analysis.*

- **Mechanism.** The admission plugin writes the priority into a pod when it is *created*. A later default does not reach pods that already exist. [[04 - Priority and Preemption]] establishes that this is still so in v1.38, has this exact case in its table of failure modes, and shows a preemption cascade step by step.
- **Why the ReplicaSet made it worse.** It did its job. The replacement was not the same pod: same template, higher priority.
- **Budgets.** The post mentions no PodDisruptionBudget. The scheduler tries to respect budgets when it chooses victims, but does not promise it ([[04 - Priority and Preemption]]).
- **Symptom.** "Evicted, preempted or shut down" in [[04 - Troubleshooting Workloads]]. Look for the event `Preempted`.
- **What would have caught it.** SC-11: few classes, with a quota on the high ones. The safe order is my conclusion: create the classes without a default, give important workloads their class and let them roll, check `spec.priority` in the *running* pods, and only then set a default.

### Node pressure

#### Blue Matador: a log agent without limits (2019-06-15 and 16)

**Source.** "Post Mortem: Kubernetes Node OOM", Blue Matador's blog, 2019-07-09.

**What happened.** On two evenings, two different nodes of the production cluster ran out of memory. The effect was small: the nodes recovered, and no application pod died. The author deduced that the pods of the log agent `fluentd-sumologic` had been killed.

**Timeline in outline.** Saturday 5:12 pm: an alert for a `SystemOOM` event. The author looked at the pods, saw no restart, and judged it a fluke. Sunday 6:02 pm: the same on another node. This time the memory graphs pointed to the log agent. The author had not seen its restarts on Saturday, because it runs in another namespace.

**Cause, as the author gives it.** The log agent used a lot of memory, and had no resource requests or limits. The author did not find out why disk activity rose before each event, and says so.

**How it was detected.** By an alert of the company's own product on the event `SystemOOM`.

**What they changed.** A setting of the Ruby garbage collector, a memory request of 128Mi and a limit of 1024Mi for the agent. Default limits and quotas were put on the list of future work.

#### In this book's terms: Blue Matador

*My analysis.*

- **Mechanism.** Without a limit, the growth of one container is stopped only by the node. [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] explains why the kernel can be faster than the kubelet's eviction, and [[08 - Resource Requests, Limits and Quality of Service]] how the kernel is told whom to kill first. A pod without requests and limits is the preferred victim. That fits the result here, but the post does not state the class of the pod.
- **It was not luck alone.** With other values the kernel could have chosen an application.
- **Symptom.** "OOMKilled" in [[04 - Troubleshooting Workloads]]. In v1.38 a node-wide OOM is not counted for the container in the usual metric, so the event `SystemOOM` deserves its own alert (same kubelet file).
- **What would have caught it.** WQ-1 and WQ-2, asked for *agents* as well as applications. SC-7: a LimitRange gives defaults to pods whose authors forgot. OP-6 is the alert that worked here.

#### UK Ministry of Justice: 20 GB instead of 100 GB (2023-09-18)

**Source.** "Incident on 2023-09-18 - Lack of Disk space on nodes", in the same incident log. The page has no publication date.

**What happened.** During an upgrade of the Terraform module that manages the EKS cluster (Terraform creates infrastructure from code), workloads moved to new nodes. These ran out of disk space. Users saw image pull errors with "no space left on device", and the team saw many pods in the states `Evicted` and, as the page writes it, `ContainerStateUnKnown`.

**Timeline in outline.**

| Time | Event |
|---|---|
| 09-18 13:42 | An alert for the root volume's usage |
| 14:03 | A user reports image pull errors |
| 15:12 | Incident declared |
| 15:26 | Old and new nodes are compared: the new ones have only 20Gb of disk |
| 15:34 | The old node group is made schedulable again, and the new nodes are drained |
| 17:54 | Repaired |
| 09-20 | The corrected nodes are rolled out. During the drain, some pods get no IP address, which the team attributes to a lack of free address prefixes |
| 09-20 19:18 | Resolved |

**Cause, as the authors give it.** "the disk space was reduced from 100Gb to 20Gb as part of EKS Module version 18 change".

**How it was detected.** By an alert, 21 minutes before the first report of a user.

**What they changed.** The review actions include: compare the changes of the launch template in module upgrades, detect drift, test with images of realistic size, scale CoreDNS with the number of nodes, and collect the logs of the network plugin with alerts on a shortage of addresses.

#### In this book's terms: Ministry of Justice, disks

*My analysis.*

- **Mechanism.** The disk thresholds are percentages. With the default of 15% free space for images, a disk of 100 GB leaves 85 GB for use, and one of 20 GB leaves 17 GB (my arithmetic). Images, writable layers and logs do not shrink with the disk. See [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]]. The page does not give the thresholds of these nodes.
- **An upgrade of a tool is an upgrade of its defaults.** Kubernetes itself did not change here.
- **The second problem** is a feature of prefix delegation: it needs *contiguous* free blocks. [[01 - EKS - What Differs]] explains it. Old and new nodes together need more addresses than either alone.
- **Symptom.** "Evicted, preempted or shut down" and "The image cannot be pulled" in [[04 - Troubleshooting Workloads]].
- **What would have caught it.** SC-5 and SC-9, asked for the *new* node group. In practice: start one new node, compare `status.allocatable.ephemeral-storage` with an old one, and only then drain.

### Network and many clusters

#### Datadog: one package update, five regions, three clouds (2023-03-08)

**Source.** Two posts on Datadog's blog: "2023-03-08 Incident: Infrastructure connectivity issue affecting multiple regions" (2023-05-16) and "2023-03-08 incident: A deep dive into the platform-level impact" (2023-05-24).

**What happened.** From 06:03 UTC, all services in the regions US1, EU1, US3, US4 and US5 were affected. Web access returned at 09:13. All services were declared operational on March 9 at 08:58, and the incident was resolved on March 10 at 06:25, after old data had been processed. More than 60 percent of the instances lost their network, tens of thousands of nodes.

**Cause, as the authors give it.** A chain of four parts:

1. The base image of the nodes, Ubuntu 22.04, had a "legacy security update channel" enabled. It installed a security update for systemd on running nodes.
2. The update restarted `systemd-networkd`. In this version it removes, when it starts, the IP rules that it does not know.
3. Among them were the rules of Cilium, the CNI plugin. The nodes lost their network connectivity, and on AWS and Azure so did the pods.
4. The time window for updates was the default of the operating system, 06:00 to 07:00 UTC, everywhere.

Their normal process changes one region at a time and replaces nodes instead of changing them. This channel went around it. A new or rebooted node does not show the fault, because there `systemd-networkd` starts before the plugin writes its rules. So "no obvious test reproduces the exact sequence".

**How it was detected.** By internal monitoring, three minutes after the trigger.

**Recovery.** On Google Cloud and Azure the instances kept running without a network, and a restart repaired them with their local data. On AWS, automatic replacement terminated the unhealthy instances. That brought stateless services back quickly, but data on local disks was lost and had to be rebuilt. Then came the order: first the control plane of each region that manages the Kubernetes clusters, then the clusters, then the services. The regions with their CI/CD (build and delivery) and automation tools were affected too.

**What they changed.** The update channel was disabled, and `systemd-networkd` was configured to leave the routing table alone. They audited for similar channels, and plan tests with failures of this size.

#### In this book's terms: Datadog

*My analysis.*

- **Mechanism.** The node's routing rules have several writers and no controller that defends them. [[04 - Node Operating System, Kernel and Runtime Setup]] says it for kernel settings: the last writer wins. [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] shows the same kind of source-based rules on AWS, and [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]] describes Cilium. I did not check how current versions of systemd and Cilium behave together.
- **Independent copies with the same clock.** The five regions had no connection to each other. They shared an image and a time of day. [[05 - High Availability Control Planes]] makes the same point about its availability model: a common cause hits all copies, and no number of copies helps.
- **What Kubernetes does with mass failure.** If a large part of a zone is not ready, the node lifecycle controller slows down or stops evictions ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]). Here the cloud provider acted on its own rules, outside that protection.
- **Symptom.** "Many nodes at once" in [[06 - Troubleshooting Clusters and Nodes]].
- **What would have caught it.** CH-11, which was written with this incident in mind: can anything change a running node outside your rollout? CH-9 asks the related question whether all control plane nodes are configured the same.

## Patterns across the incidents

*This section is my analysis.* Twelve published incidents are not a sample. They show what can happen, not how often.

| Pattern | Incidents that show it |
|---|---|
| The trigger was routine work or an automatic change | OpenAI, Monzo, Boskos, CircleCI, both Ministry of Justice incidents, Grafana Labs, Datadog |
| The weakness was older than the trigger | Monzo (two weeks), Boskos (December to March), CircleCI (one day), Grafana Labs (one day), Datadog (an image default, never harmful before) |
| DNS made it worse | Zalando, OpenAI, Render. During the repair: CircleCI, vadosware |
| A step of the repair widened the damage | Monzo, Render, CircleCI, vadosware |
| The way to see or repair was inside the failure | Zalando (alerts), OpenAI (API access), Datadog (automation), vadosware (`kubectl`) |
| Going back to the old version did not help | Monzo, CircleCI, Ministry of Justice (OPA) |
| A test before had passed | OpenAI (staging), Grafana Labs (a week on an internal cluster) |
| Load came back harder than before | Zalando, OpenAI, Grafana Labs, Datadog |
| A resource limit was missing, too small or changed unseen | Zalando, Blue Matador, Ministry of Justice (disks) |

**1. A deployment you did not know about.** Boskos, the lost label and the priorities of Grafana Labs have the same form. The cluster's stored objects had changed, the running pods had not, and the next replacement of a pod applied the change. Desired state that has not been exercised is untested. Regular replacement of nodes and pods turns this from a surprise at night into a small event by day.

**2. Rolling back a version does not roll back state.** The state was in the kernel's rules (CircleCI), in a label (Ministry of Justice) and in the clients' stale view (Monzo). Before you roll back, ask *where the bad state lives*.

**3. The data plane is independent only as long as nothing restarts.** At Render, services failed when DNS had to start again. At OpenAI, they failed when caches ran out. Monzo's proxies continued with old addresses until they were restarted. In each case the independence was real and temporary.

**4. A restart is a test of all start-up dependencies at once.** That is why it is a poor first step. Restart *one* instance and look. CircleCI did this with one node and learned from it where the fault was. Monzo restarted several hundred proxies.

**5. A cache delays the alarm.** DNS caches hid OpenAI's failure while the rollout went on. A rollout must wait longer than the longest cache that can hide its effect.

**6. Independent clusters share more than their diagram shows.** At Datadog it was an image and a clock, at OpenAI one pipeline that reached all clusters within half an hour. Several clusters limit the blast radius only if changes reach them one after the other.

### How they noticed

| Noticed by | Incidents |
|---|---|
| Alerts that worked | OpenAI, Grafana Labs, Blue Matador, Datadog, Ministry of Justice (disks) |
| The people making the change | Ministry of Justice (OPA) |
| Users, or errors in applications | Boskos, CircleCI |
| A call from another team, because automatic alerts were down | Zalando |
| By chance | vadosware |
| Not clear from the source | Monzo, Render |

Fast detection did not mean fast recovery. OpenAI and Datadog knew within minutes and needed hours. Grafana Labs also knew within minutes, and could act at once, because the remedy, more nodes, did not depend on the broken part.

### What postmortems tend to leave out

These observations are about the twelve sources above. They are not criticism: a public report is a gift.

- **Versions.** OpenAI, Render, Monzo and CircleCI, among others, name no Kubernetes version. Then a reader cannot tell whether the fault still exists.
- **The exact object.** OpenAI does not name the API calls, Boskos not the update strategy, the OPA page not the failure policy. These are the details you would need to search your own cluster.
- **Why the weakness was there.** Who removed the label? Why did etcd's memory rise? The honest sources say that they do not know, as Blue Matador does.
- **Whether the actions were done, and helped.** Most reports end with plans. Render is the exception: it wrote years later and could say that the change had worked.
- **What limited the damage.** Few reports explain why it was not worse, though that is what a reader should copy. The Kubernetes project's report has a heading for it, "Where we got lucky", although the answer there is "We didn't, really".
- **The incidents that nobody publishes.** Small teams, embarrassing causes and near misses are missing. So are security incidents in this file.

> [!warning] A root cause is a choice
> CircleCI writes that there was no single trigger, and Zalando lists six factors. If a report names only one cause, ask which other condition had to be true. Removing any of them would also have prevented the incident.

## Good practice

All of these are **rules of thumb**, drawn by me from the incidents named in brackets. Each has a test.

- **Keep a way in that does not need the thing that is broken.** An emergency credential, access to the machines, tools outside the cluster. (OpenAI, Zalando, Datadog.) Test: block your normal path to the API server for ten minutes and try to delete a DaemonSet in a test cluster.
- **Watch every cluster from outside.** (Zalando.) Test: scale CoreDNS to zero in a test cluster. Does a person receive an alert?
- **Keep DNS off the control plane nodes, and practise its cold start.** (Render, OpenAI.) Test: in a test cluster, stop the API server and see that names still resolve. Then restart DNS and see what changes.
- **Judge an agent by its API requests, not only by its CPU and memory.** (OpenAI, Render.) Test: count its requests per node in the audit log, note how many objects each one reads, and calculate both for your largest cluster.
- **Roll out by cluster, with pauses that are longer than your caches.** (OpenAI, Datadog.) Test: write down the longest time to live that could hide a failure, and compare it with the pause.
- **Remove every path that can change nodes outside your rollout.** (Datadog.) Test: list the timers and services on a node that install packages, and look at the time they run.
- **Before an upgrade, make sure that the running pods match their objects.** (Boskos, OPA, Grafana Labs.) Test: recreate one pod of each important workload on the day before.
- **After a rollback, run the same checks as after an upgrade.** (CircleCI.) Test: is there a written list, and does it contain kube-proxy's sync errors?
- **Introduce cluster-wide defaults last.** (Grafana Labs.) Test: list the pods whose `spec.priority` differs from what their class or your default would give them now.
- **In an incident, change one instance first.** (Monzo, CircleCI, Render, vadosware.) Test: ask before each restart, "What does it need in order to start, and does that work now?"

## Failure modes

The incidents as a table for quick lookup. "Fix" is what the authors did, and "Read" is where this book explains it.

| Symptom | Cause in the incident | Fix in the incident | Read |
|---|---|---|---|
| All names fail, CoreDNS restarts with `OOMKilled` | Query spike and a small memory limit (Zalando) | Higher memory limit | [[07 - Cluster DNS and Service Discovery]] |
| API servers overloaded shortly after a new agent | Expensive calls from every node (OpenAI) | Reduce load, block access, add capacity, remove the agent | [[04 - API Priority and Fairness]] |
| Control plane down, then running services fail | DNS servers restarted without an API server (Render) | Later: DNS on worker nodes, etcd on its own nodes | [[05 - High Availability Control Planes]] |
| Requests go to addresses of pods that are gone | Proxies received no updates (Monzo) | Restart, and removal of the empty Service | [[04 - Services and EndpointSlices]] |
| A workload crashes when its node is drained | Its new version had never started (Boskos) | A repaired version | [[05 - StatefulSets]] |
| Connections between services fail, all pods look healthy | kube-proxy could not write its rules (CircleCI) | Restart of all nodes | [[05 - kube-proxy and the Service Data Plane]] |
| New control plane nodes lack system pods | A webhook applied to `kube-system` (Ministry of Justice) | The page names only the missing label | [[05 - Admission Control, Webhooks and CEL Policies]] |
| `kubectl` refused, kubelet does not start after a reboot | Expired certificates (vadosware) | New certificates, then new credentials for each component | [[03 - Cluster PKI and Certificates]] |
| Production pods disappear one after the other | Newer pods had a higher priority (Grafana Labs) | More nodes, then correct priorities | [[04 - Priority and Preemption]] |
| `SystemOOM` on one node after another | An agent without a limit (Blue Matador) | A limit | [[08 - Resource Requests, Limits and Quality of Service]] |
| `Evicted` and "no space left on device" on new nodes | Smaller disks (Ministry of Justice) | Back to the old nodes, then corrected ones | [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] |
| Many nodes lose the network at the same time | A service on the host removed the plugin's rules (Datadog) | Restart or replacement of the nodes | [[04 - Node Operating System, Kernel and Runtime Setup]] |

## Debugging

### Questions the incidents teach you to ask

The order is mine. The method itself is in [[06 - Troubleshooting Clusters and Nodes]].

1. **What changed in the last hour, and in the last month?** Include things that nobody did by hand: package updates, expiry dates, new nodes. (Datadog, vadosware, Monzo.)
2. **Are the failures on some nodes or on all?** If one node works after a restart, compare it with one that does not. (CircleCI, Datadog.)
3. **Are the failures only on new things?** New pods, new nodes, new connections. Then look at admission, priorities, node configuration and start-up dependencies. (OPA, disks, Grafana Labs.)
4. **Did it get worse in steps?** A growing failure suggests caches that expire, or components that restart into the fault. (OpenAI, Zalando.)
5. **Which signal says "healthy", and what does it really test?** (CircleCI.)
6. **What will this repair restart, and what does that need?** (Monzo, Render.)

Read-only commands that would have given early evidence, as examples:

```bash
# Restarts in all namespaces, not only your own (Blue Matador)
kubectl get pods -A --sort-by='.status.containerStatuses[0].restartCount'

# StatefulSets that may have pods on an older template: CURRENT and UPDATE differ (Boskos)
kubectl get statefulsets -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,CURRENT:.status.currentRevision,UPDATE:.status.updateRevision'

# Priorities of the running pods (Grafana Labs)
kubectl get pods -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,CLASS:.spec.priorityClassName,PRIORITY:.spec.priority'

# Labels that webhook exemptions depend on (Ministry of Justice)
kubectl get namespace kube-system --show-labels

# Do all nodes have the disk you expect? (Ministry of Justice)
kubectl get nodes -o custom-columns='NAME:.metadata.name,DISK:.status.allocatable.ephemeral-storage'

# On which nodes does cluster DNS run? (Render)
kubectl -n kube-system get pods -l k8s-app=kube-dns -o wide
```

### How to write your own report

A form that would have answered my open questions about the twelve sources:

- Versions of Kubernetes, etcd, the network plugin and the node image.
- The timeline with a time zone, including the *earlier* changes that prepared the failure.
- The exact object, field or request.
- What was tried and did not help, and what made it worse.
- What limited the damage.
- What you do not know.
- A date on which somebody checks whether the actions were done.

## Checklist

- [ ] We can reach and repair a cluster whose API server is overloaded or down.
- [ ] An alert from outside the cluster reaches a person when DNS or monitoring in the cluster fails.
- [ ] We know on which nodes cluster DNS runs, and what happens if it has to start without the API server.
- [ ] The memory limit of CoreDNS fits a spike, not only the average.
- [ ] New agents are reviewed for their API requests at the size of our largest cluster.
- [ ] Changes reach clusters one after the other, with pauses longer than our caches.
- [ ] Nothing installs packages on running nodes outside our rollout.
- [ ] The pods of each important workload were recreated recently, so their stored template is known to work.
- [ ] Webhook exemptions use the immutable name label, and a deleted pod in `kube-system` comes back.
- [ ] End dates of all certificates are watched from outside.
- [ ] Priority classes were given to important workloads before a default class was set.
- [ ] Every agent has a memory request and a limit.
- [ ] A new node group is compared with the old one before anything is drained.
- [ ] kube-proxy sync failures raise an alert.
- [ ] After an incident we write down versions, objects, failed attempts and open questions.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break.

1. **Replay a small Render.** Arrange that cluster DNS runs on a control plane node. Make the API server unavailable and watch a client that resolves a Service name in a loop. Then restart DNS. Observe which of the two steps the client notices.
2. **Replay a small Grafana.** Fill a cluster with pods that name no priority class. Create a class with a global default. Then add one more pod. Observe `spec.priority` of old and new pods, and the events.
3. **Hold a review.** Take one incident and your own production cluster. Observe, for each condition the incident needed, whether it is true for you today. Write down the evidence, not the opinion.

## Sources

**Incident reports.** All were fetched and read as raw text on 2026-12-29.

| Organisation | Title | Published | URL |
|---|---|---|---|
| Zalando | "Total DNS outage in Kubernetes cluster" | 2019-02-04 (first commit) | `https://github.com/zalando-incubator/kubernetes-on-aws/blob/dev/docs/postmortems/jan-2019-dns-outage.md` |
| OpenAI | "API, ChatGPT & Sora Facing Issues", write-up | 2024-12-13 01:17 UTC | `https://status.openai.com/incidents/ctrsv3lwd797` |
| Render | "Breaking down OpenAI's outage: How to avoid a hidden DNS dependency in Kubernetes" | 2024-12-17 | `https://render.com/blog/a-hidden-dns-dependency-in-kubernetes` |
| Monzo | "RESOLVED: Current account payments may fail - Major Outage (27/10/2017)", post 95 | 2017-10-30 | `https://community.monzo.com/t/resolved-current-account-payments-may-fail-major-outage-27-10-2017/26296/95` |
| Kubernetes project | "March 26th, 2019 Boskos Outage" | 2019-03-26 (first commit) | `https://github.com/kubernetes/test-infra/blob/master/docs/post-mortems/2019-03-26.md` |
| CircleCI | "Incident Report: 2023-03-14 - Delays Starting Jobs" | 2023-03-24 | `https://discuss.circleci.com/t/incident-report-2023-03-14-delays-starting-jobs/47555` |
| UK Ministry of Justice, Cloud Platform | "Incident on 2020-02-25" | No date on the page | `https://runbooks.cloud-platform.service.justice.gov.uk/incidents/2020-02-25.html` |
| vadosware | "2019-12 K8s certificate expiration outage" | 2020-01-03 | `https://vadosware.io/post/2019-12-k8s-cert-expiration-outage` |
| Grafana Labs | "How a Production Outage Was Caused Using Kubernetes Pod Priorities" | 2019-07-25 | `https://grafana.com/blog/how-a-production-outage-was-caused-using-kubernetes-pod-priorities/` |
| Blue Matador | "Post Mortem: Kubernetes Node OOM" | 2019-07-09 | `https://www.bluematador.com/blog/post-mortem-kubernetes-node-oom` |
| UK Ministry of Justice, Cloud Platform | "Incident on 2023-09-18 - Lack of Disk space on nodes" | No date on the page | `https://runbooks.cloud-platform.service.justice.gov.uk/incidents/2023-09-18-lack-of-diskspace.html` |
| Datadog | "2023-03-08 Incident: Infrastructure connectivity issue affecting multiple regions" | 2023-05-16 | `https://www.datadoghq.com/blog/2023-03-08-multiregion-infrastructure-connectivity-issue/` |
| Datadog | "2023-03-08 incident: A deep dive into the platform-level impact" | 2023-05-24 | `https://www.datadoghq.com/blog/engineering/2023-03-08-deep-dive-into-platform-level-impact/` |

The pages of the Ministry of Justice are published under the Open Government Licence v3.0.

**Finding candidates.** The community list "Kubernetes Failure Stories" (`https://codeberg.org/hjacobs/kubernetes-failure-stories`, read 2026-12-29) was used only to find reports, never as a source for their content. It is a good place to continue reading.

**Behaviour of Kubernetes v1.38.** Taken from the linked files of this book, which give the documentation pages and source paths. No behaviour was newly established for this file.

## Self-check questions

1. A control plane is down, and all services still answer. Why is it risky to restart the DNS servers now? Which incident shows it?
2. Grafana Labs' production pods had been running for a long time. Why did a priority class that was created a day earlier decide their fate?
3. The team at the Ministry of Justice rolled its upgrade back, and new control plane nodes still failed. What does this tell you about the place of the fault?
4. OpenAI's change passed in staging. Name two reasons from the write-up why the test and the first minutes of the rollout did not show the problem.
5. Datadog's regions had no network connection to each other. What did they share?
6. CircleCI had returned kube-proxy to its old version the day before. Why was the network not safe again?
7. Boskos ran well for days after its StatefulSet had been given a broken image. What would you check before draining nodes to find such a case?
8. You read a report that names one root cause and no versions. Which questions do you still have before you apply it to your cluster?

> [!success]- Answers
> 1. A running CoreDNS answers from its last known state. A new one needs the API server to fill its caches. The restart turns a control plane problem into an outage of running services. Render shows it.
> 2. The priority is written into a pod at creation. The old pods had none. New pods received the default `medium`, which was higher, and so did each replacement. The new pods could preempt the old ones.
> 3. It was not in the new version. It was in the state of the cluster: the label that exempted `kube-system` from the policy webhook was gone.
> 4. The effect appeared only above a certain cluster size, and DNS caches on each node delayed the visible failures. In addition, only CPU and memory had been evaluated, not the load on the API servers.
> 5. The base image with its automatic update channel, and the update window from 06:00 to 07:00 UTC.
> 6. After the rollback a small number of sync errors had appeared, because the format of the rules differed between the versions. The rules live in the node's kernel and are not reset by a change of the kube-proxy version. As endpoints changed, the errors grew.
> 7. Compare `status.currentRevision` with `status.updateRevision`, and the image of the running pod with the image in the template. Better still, recreate the pod at a time when somebody is watching.
> 8. Which versions were involved, and is the fault fixed? Which exact object or request? Which other conditions had to be true? What was tried without success? Were the actions carried out, and did they help?

**Next:** [[Kubernetes/_landing]]
