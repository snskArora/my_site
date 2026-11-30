#argocd #app-controller #sync #diff #health

# Sync, diff and health

> [!abstract] What you will learn
> - The difference between refresh, hard refresh and sync, and how diffing and tracking work.
> - How sync options, phases, waves and hooks order and shape a sync.
> - How automated sync, self-heal, prune, selective sync and sync windows decide when work happens.
> - How health is assessed and how resource actions and deletion work.
> - How reconciliation timing and webhooks decide when Argo CD notices a change.

Once the repo server has produced manifests, the application controller compares them with the cluster, applies them and judges the result. This sub-module covers that loop: the difference between refresh, hard refresh and sync, how diffing works and how to customise it, how resources are tracked, the sync options, phases, waves and hooks, automated sync with self-heal and prune, selective sync, sync windows and skip reconcile, health assessment, resource actions, application deletion and orphaned resources, and the timing and webhooks that decide when Argo CD notices a change.

## Reading order

1. [[01 - Refresh, Hard Refresh and Sync]]: what does each verb read, write and bypass, and which one do you need?
2. [[02 - How Diffing Works]]: what question does the diff answer, and how are live and desired objects paired and normalised?
3. [[03 - Diff Customization and ignoreDifferences]]: where do diff rules live, and why is an ignored field still overwritten by a sync?
4. [[04 - Resource Tracking]]: how does Argo CD decide which live objects belong to which Application?
5. [[05 - Sync Options]]: which options exist, where do they come from, and how do they combine?
6. [[06 - Sync Phases, Waves and Hooks]]: in what order does a sync apply things, and what are hooks?
7. [[07 - Automated Sync, Self-Heal and Prune]]: when does the controller sync on its own, and how does the self-heal back-off work?
8. [[08 - Selective Sync, Sync Windows and Skip Reconcile]]: what do selective syncs give up, and how do windows and `skip-reconcile` stop work?
9. [[09 - Health Assessment and Lua Health Checks]]: how is health computed and aggregated, and how do you write a Lua check?
10. [[10 - Resource Actions]]: what are Lua resource actions, and what actually controls who may run them?
11. [[11 - Orphaned Resources, Finalizers and Application Deletion]]: what happens when an Application is deleted, and what is an orphaned resource?
12. [[12 - Reconciliation Timing and Webhooks]]: how often does Argo CD look at Git, and how do webhooks change that?

Chapters 1 to 4 explain how Argo CD compares and which objects it owns, and later chapters refer back to them. Chapters 5 to 8 are about applying: options, ordering, automation and limits on when a sync may run. Chapter 9 is health, which the waves and hooks of chapter 6 depend on. Chapters 10 and 11 cover acting on live objects and deleting them, and chapter 12 covers timing and can be read on its own once you know what a refresh is.

## You are ready to move on when…

- You can say which of refresh, hard refresh and sync to use when a chart was re-published under the same version, and why.
- You can explain what Argo CD's diff compares, and the difference between client-side and server-side diff.
- You can write an `ignoreDifferences` rule and say why the next sync may still overwrite the field.
- You can explain how the tracking annotation decides what an Application owns and what is never pruned.
- You can say how a manual sync request's options combine with the Application's own.
- You can describe how a sync advances through phases and waves and which waves are waited on.
- You can list what stops an automated sync from firing, and why self-heal skips hooks and history.
- You can explain how sync windows are enforced and why a running sync can stall.
- You can name the six health statuses and explain how application health is aggregated.
- You can say when a cascade deletion happens and which resources survive it.
- You can explain why a new commit can stay invisible for longer than one reconciliation interval.

## Module wrap-up

### What changed in your mental model?

Before: "sync" is one button, the diff is a byte comparison and Argo CD polls Git every three minutes. After: refresh, hard refresh and sync are separate actions with different caches, the diff asks whether applying Git would change the live object, tracking metadata decides what Argo CD owns, and a sync is an ordered, staged operation judged by health. Timing depends on informer resyncs, jitter and a cached branch resolution, and webhooks are only a prompt to refresh.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, what happens from a push to Git until the Application shows `Synced` and `Healthy`: how the change is noticed, how the diff is computed, how the sync is ordered, and how health is judged.

### What to build next

Read [[02 Argo CD/04 Projects, RBAC and Multi-Tenancy/_landing]] next: it covers who may do all of this.

**Next:** [[01 - Refresh, Hard Refresh and Sync]]
