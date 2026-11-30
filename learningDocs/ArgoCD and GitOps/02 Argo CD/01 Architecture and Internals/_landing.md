#argocd #argocd-core #scaling #troubleshooting

# Architecture and internals

> [!abstract] What you will learn
> - Which components make up Argo CD at v3.6.3, what each one owns, and how they talk to each other.
> - How the Application resource is written, read and changed by people, the API server and the controller.
> - What the API server, repo server and application controller each do, and how to tell from symptoms which one is at fault.
> - How the cluster cache, Redis and the other caches keep Argo CD fast, and what happens when they are lost.
> - What the commit server is for and how it writes to Git.
> - Where configuration comes from, when a change takes effect, and which installation flavour to pick.

Argo CD looks like one product but is a small distributed system of cooperating processes, each with its own port, credentials, cache and failure modes. This sub-module is the map and the zoom-ins: an overview of every component and how they connect, the Application resource end to end, then the API server, the repo server, the application controller, the cluster cache, Redis and the other caching layers, the commit server, every configuration surface, and the official installation flavours. The later sub-modules of this module build on it.

## Reading order

1. [[01 - Argo CD Architecture Overview]]: which components exist, what does each own, who talks to whom and where does state live?
2. [[02 - The Application Resource End to End]]: what do the `spec`, `status` and `operation` parts of an Application mean, and what is its life from creation to deletion?
3. [[03 - The API Server]]: what does `argocd-server` serve on one port, and how are requests authenticated and authorised?
4. [[04 - The Repo Server]]: how does a source at a revision become manifests, and what do the manifest cache and the repository lock do?
5. [[05 - The Application Controller]]: how do the queues, one reconciliation pass and an operation run, and why is Git polling not exactly every three minutes?
6. [[06 - The Cluster Cache]]: how does the controller keep a watch-driven copy of each managed cluster, and how does an event become a refresh?
7. [[07 - Redis and the Caching Layers]]: which five caches exist, what lives in Redis, and why is Redis disposable for availability but not for security?
8. [[08 - The Commit Server]]: why is there a separate component that writes to Git, and what happens inside one commit request?
9. [[09 - Configuration Surfaces]]: where does configuration come from, and when does a change take effect?
10. [[10 - Installation Flavours]]: which manifest sets are shipped, how do they differ, and how do you choose?

Chapter 1 is the map and should be read first. Chapter 2 introduces the object that the rest of Argo CD works on. Chapters 3 to 5 cover the three main processes, the API server, the repo server and the controller, and can be read in any order after chapter 2. Chapters 6 and 7 explain the caches that the controller, repo server and API server rely on, so read chapter 5 before them. Chapter 8 covers the one component that writes to Git. Chapters 9 and 10 are about configuring and installing the whole system and can be read last.

## You are ready to move on when…

- You can name each Argo CD component, say which port it listens on and which privilege it holds, and explain why they are all the same executable.
- You can say who writes `spec`, `operation` and `status` of an Application, and why Kubernetes write access to Applications is admin-level.
- You can explain how the API server authenticates a request and where authorisation happens.
- You can describe what a `GenerateManifest` call does and what the manifest cache key is made of.
- You can explain why the controller separates the refresh queue from the operation queue, and what makes a refresh happen.
- You can explain how a watch event in a managed cluster becomes an application refresh.
- You can say which state is a disposable cache and which is the source of truth, and what a wiped Redis does.
- You can explain why the commit server exists and why it has no Kubernetes token.
- You can say when a configuration change takes effect and which surfaces need a pod restart.
- You can choose between `install.yaml`, `namespace-install.yaml` and `core-install.yaml` and say what the HA files change and do not change.
- You can say, from a symptom such as a stale UI tree or a slow sync, which component to look at first.

## Module wrap-up

### What changed in your mental model?

Before: Argo CD is one server that watches Git and applies manifests. After: it is several components with separate jobs and privileges. The controller reconciles and syncs, the repo server renders manifests and holds no Kubernetes token, the API server serves people and checks their rights, and the commit server alone writes to Git. Kubernetes objects are the source of truth, and Redis, the cluster cache and the repo server's disk are caches you can lose.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, which components take part when someone pushes a commit and the Application becomes synced: who notices the change, who renders the manifests, who compares and applies them, which caches are involved, and which component holds which privilege.

### What to build next

Read [[02 Argo CD/02 Sources and Manifest Generation/_landing]] next: it covers how the repo server turns each kind of source into manifests.

**Next:** [[01 - Argo CD Architecture Overview]]
