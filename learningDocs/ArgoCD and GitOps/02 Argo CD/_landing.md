#argocd #argocd-core #multi-tenancy #scaling

# Argo CD

> [!abstract] What you will learn
> - How Argo CD's components fit together at v3.6.3, and which one owns each decision, cache and credential.
> - How a source becomes manifests, and how the controller diffs, syncs and judges them.
> - How projects, RBAC, single sign-on and impersonation make one instance multi-tenant.
> - How ApplicationSets generate Applications from rules, and what trust their authors need.
> - How to scale across clusters and operate the instance: sharding, high availability, upgrades, metrics, backups and troubleshooting.
> - How notifications, UI extensions, links and the terminal extend the instance, and who must trust whom.

This part is the core of the book. It takes Argo CD apart component by component and traces each behaviour to the source at v3.6.3, then builds up to running it for many teams and many clusters. It has eight sub-modules, and the order below follows a change on its way: from the components that handle it, through rendering, syncing and the rules about who may do what, to generating and scaling out Applications, operating the instance and extending it.

## The eight sub-modules

1. [[02 Argo CD/01 Architecture and Internals/_landing|01 Architecture and Internals]]: the components, the Application resource, the caches, configuration and installation flavours. The map the rest of the part refers to.
2. [[02 Argo CD/02 Sources and Manifest Generation/_landing|02 Sources and Manifest Generation]]: how the repo server picks a tool and renders Directory, Jsonnet, Kustomize, Helm and OCI sources, plus multiple sources, plugins, credentials and the source hydrator.
3. [[02 Argo CD/03 Sync, Diff and Health/_landing|03 Sync, Diff and Health]]: refresh versus sync, diffing and tracking, phases, waves and hooks, automated sync, health, deletion and reconciliation timing.
4. [[02 Argo CD/04 Projects, RBAC and Multi-Tenancy/_landing|04 Projects, RBAC and Multi-Tenancy]]: AppProjects, the RBAC policy language, accounts and tokens, SSO, Applications in any namespace and sync impersonation.
5. [[02 Argo CD/05 ApplicationSets/_landing|05 ApplicationSets]]: generators, combining and templating them, the policies that limit changes and deletion, progressive syncs and the security of ApplicationSet authors.
6. [[02 Argo CD/06 Multi-Cluster and Scale/_landing|06 Multi-Cluster and Scale]]: cluster credentials, bootstrapping, hub versus instance per cluster, sharding, manifest generation at scale, high availability and the Argo CD agent.
7. [[02 Argo CD/07 Operations/_landing|07 Operations]]: declarative setup, upgrades, metrics, logs and tracing, disaster recovery, tuning, troubleshooting, CI integration and release cadence.
8. [[02 Argo CD/08 Extending Argo CD/_landing|08 Extending Argo CD]]: notifications, UI and proxy extensions, deep links and badges, and the web-based terminal.

```mermaid
flowchart LR
    A["01 Architecture"] --> S["02 Sources"]
    S --> Y["03 Sync, Diff and Health"]
    Y --> P["04 Projects and RBAC"]
    P --> AS["05 ApplicationSets"]
    AS --> M["06 Multi-Cluster and Scale"]
    M --> O["07 Operations"]
    O --> E["08 Extending"]
```

## Goals

By the end of this part you can:

1. Draw Argo CD's architecture from memory and say which component owns each decision.
2. Follow a Git change through rendering, diff, sync and health, and explain each step.
3. Design projects, RBAC and multi-tenancy in layers, and say which boundary each layer provides.
4. Generate Applications at scale with ApplicationSets and say why their authors are trusted like admins.
5. Choose a topology for many clusters, and size and shard it with measurements rather than guesses.
6. Run the instance: keep its configuration in Git, upgrade it, observe it, back it up and troubleshoot it.
7. Add notifications, extensions and links, and say which credential each one uses.

## Reading order

Read sub-module 01 first: every later sub-module refers to its components. Sub-modules 02 and 03 follow the path of a change and are best read in order. Sub-module 04 can be read once you know what an Application is, and sub-module 05 builds on it. Sub-modules 06 and 07 need the earlier ones, and sub-module 08 can be read in any order after 04.

## You are ready to move on when…

- You can name each component and say what it owns, and say from a symptom which one to look at first.
- You can explain how a source is rendered, how the diff is computed and how a sync is staged and judged.
- You can say what an AppProject restricts, how RBAC is evaluated and why Kubernetes write access to Applications is admin-level.
- You can explain what an ApplicationSet controller owns in a generated Application and how its deletion paths differ.
- You can say how clusters are credentialled, assigned to shards and protected by high availability.
- You can say what to put in Git for the instance itself, what to back up and which four status fields start a troubleshooting session.
- You can say which feature of this part (notifications, extensions, terminal) runs with whose credential.

## Part wrap-up

### What changed in your mental model?

Before: Argo CD is a tool that watches Git and applies manifests. After: it is several components with separate jobs and credentials, in which rendering, comparing and syncing are separate steps with their own caches. Boundaries come from layers rather than a single setting, scale comes from structure as well as from sizing, and the instance itself is a system you configure in Git, observe, back up and extend deliberately.

### Can you explain this to a teammate?

Explain, in ten minutes and with a diagram, the life of one change from a commit in Git to a healthy resource in a cluster: which components touch it, which credentials they use, and what you would check first if it did not arrive.

### What to build next

Read [[03 Argo Rollouts/_landing]] next: it covers progressive delivery with Argo Rollouts, which works alongside the Argo CD you now know.

**Next:** [[02 Argo CD/01 Architecture and Internals/_landing]]
