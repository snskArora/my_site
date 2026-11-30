#argocd #app-controller #multi-cluster #scaling

# Multi-cluster and scale

> [!abstract] What you will learn
> - How Argo CD stores cluster credentials, picks one for an Application, and what `argocd cluster add` creates.
> - How app of apps and cluster labels bootstrap a new cluster from Git.
> - What changes between one hub that manages many clusters and one Argo CD instance per cluster.
> - How controller sharding spreads clusters across replicas, and where it stops helping.
> - How manifest generation load grows with applications, and which levers cut it.
> - What high availability buys for each component, and which parts stay single.
> - How the Argo CD agent inverts hub-and-spoke so the hub holds no cluster credentials.

One Argo CD instance rarely stays small. This sub-module covers what happens when the number of clusters and applications grows: how cluster credentials are stored and used, how a new cluster is bootstrapped from Git, whether to run one hub or many instances, how the application controller is sharded, how the repo server copes with thousands of applications, what high availability does and does not cover, and the Argo CD agent, which reverses the connection direction.

## Reading order

1. [[01 - Cluster Management and Credentials]]: what is a cluster to Argo CD, how is its credential chosen, and who else can read it?
2. [[02 - App of Apps and Cluster Bootstrapping]]: how does a parent Application, or an ApplicationSet with cluster labels, bring up everything a new cluster needs?
3. [[03 - Hub-and-Spoke vs Instance per Cluster]]: which network paths, credentials and failure domains does each topology create?
4. [[04 - Controller Sharding and Dynamic Cluster Distribution]]: how are clusters assigned to controller replicas, and what can sharding not split?
5. [[05 - Manifest Generation at Scale]]: what multiplies repo-server load, and which levers raise the cache hit rate or spread the work?
6. [[06 - Argo CD High Availability]]: which failures matter, which components does the HA install make redundant, and what is the right replica count for each?
7. [[07 - The Argo CD Agent]]: how do an agent and a principal connect workload clusters to a central control plane, and what is the maturity of the project?

Start with chapter 1: every later chapter assumes that a cluster is a Secret and that the controller and the API server both hold its credential. Chapter 2 builds on it for bootstrapping, and chapter 3 uses both to compare topologies. Chapters 4 and 5 are about load on the controller and the repo server, and can be read in either order. Chapter 6 refers back to sharding from chapter 4, and chapter 7 closes the module as an alternative to the hub model of chapters 1 and 3.

## You are ready to move on when…

- You can say what makes a Secret a cluster, how `in-cluster` differs, and in what order `rawRestConfig` picks an authentication method.
- You can say what `argocd cluster add` creates on the target cluster and what `argocd cluster rm` does not clean up.
- You can explain why push access to an app-of-apps parent's repository is admin access, and why parents ignore children's health by default.
- You can list what a hub holds and what an instance per cluster multiplies, and say when two instances may touch one cluster.
- You can say how a cluster is assigned to a shard, what `ARGOCD_CONTROLLER_REPLICAS` must match, and why sharding cannot split one big cluster.
- You can name the factors that multiply repo-server load and what `manifest-generate-paths` changes.
- You can say which Argo CD components the HA install makes redundant and which stay at one replica.
- You can explain how the agent differs from hub-and-spoke, the difference between managed and autonomous mode, and why pre-1.0 status matters.

## Module wrap-up

### What changed in your mental model?

Before: scaling Argo CD means giving the controller and repo server more CPU and memory. After: scale comes from structure. A cluster is a Secret and a credential, the topology decides where credentials and failure domains sit, shards divide clusters, and the repo-server load is a product of applications, requests, miss rate and render cost. High availability protects change, not running workloads, because Argo CD being down never stops them, and the agent model removes the central credential store altogether.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, what happens when Argo CD grows from one cluster to two hundred: which component hits its limit first, which lever you reach for at each point, and what you would change in the topology instead of the sizing.

### What to build next

Read [[02 Argo CD/07 Operations/_landing]] next: it covers how to run the instance itself, from declarative setup and upgrades to metrics, backups, tuning and troubleshooting.

**Next:** [[01 - Cluster Management and Credentials]]
