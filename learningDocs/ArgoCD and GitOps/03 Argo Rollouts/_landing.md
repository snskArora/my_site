#argocd #rollouts #progressive-delivery #health

# Argo Rollouts

> [!abstract] What you will learn
> - Why a Deployment's rolling update is not enough, what progressive delivery adds, and where Argo Rollouts sits in a GitOps setup.
> - How the Rollouts controller and the Rollout resource are built, and how to read Rollout status.
> - How the blue-green and canary strategies move traffic, decide each step and recover from an abort.
> - How traffic routers and plugins, analysis and metric providers, and experiments give the controller the data and the control it needs.
> - How Argo CD and the Rollouts controller share the same objects without fighting, using Argo CD v3.6.3 and Argo Rollouts v1.10.2.
> - How to operate the controller in production and how to migrate Deployments to Rollouts.

This module covers Argo Rollouts at v1.10.2. It starts with the gap that a Deployment's rolling update leaves open, then covers the controller and the Rollout resource, the blue-green and canary strategies, traffic routers, analysis and experiments. It then covers the join with Argo CD, running the controller in production, and migrating existing Deployments. Each chapter traces behaviour through the Argo Rollouts source at v1.10.2.

## Reading order

1. [[01 - Why Progressive Delivery]]: what does a rolling update let through, and what is the loop of limiting exposure, observing and deciding?
2. [[02 - Rollouts Architecture and the Rollout Resource]]: how is the controller built, what does the Rollout spec add to a Deployment, and how do you read its status?
3. [[03 - Blue-Green Deployments]]: how do the active and preview Services switch, and what decides promotion, abort and fast rollback?
4. [[04 - Canary Deployments]]: how do steps, weights and pod counts move the new version forward, and how do you debug a stuck canary?
5. [[05 - Traffic Management and Plugins]]: how does the controller pick a weight, which routers are built in, and how do plugins and Argo CD fit?
6. [[06 - Analysis and Metric Providers]]: how are measurements scheduled and judged, and what do `Successful`, `Failed`, `Error` and `Inconclusive` do to the Rollout?
7. [[07 - Experiments]]: how does an Experiment run extra ReplicaSets and analyses next to a rollout, and what ends it?
8. [[08 - Rollouts with Argo CD]]: how do the two controllers split the work, how is Rollout health computed, and what do actions, sync waves and diff customization change?
9. [[09 - Operating Rollouts]]: how do you run the controller, work with autoscalers, restart pods, roll back, and monitor with metrics?
10. [[10 - Migrating Deployments to Rollouts]]: how do you convert a Deployment, or reference it with `workloadRef`, without downtime under Argo CD?

Chapter 1 gives the motivation and chapter 2 the machinery, and everything else builds on them. Chapters 3 and 4 are the two strategies. Chapters 5, 6 and 7 supply what a canary needs beyond pod counts: traffic control, measurement and side-by-side testing. Chapter 8 joins the module to Argo CD, so it reads best after the health and diff material in [[02 Argo CD/03 Sync, Diff and Health/_landing]] (see in particular [[09 - Health Assessment and Lua Health Checks]], [[03 - Diff Customization and ignoreDifferences]] and [[10 - Resource Actions]]). Chapters 9 and 10 are the day-two chapters.

## You are ready to move on when…

- You can say what a rolling update checks, what it does not, and why a Rollouts rollback changes traffic and not Git.
- You can name the pieces of Argo Rollouts, say which sub-resources a Rollout owns, and read `status.phase`, `status.pauseConditions` and `currentPodHash == stableRS`.
- You can explain what a blue-green promotion needs and what the old stack does after the switch.
- You can explain what `setWeight: 5` means on ten replicas without a traffic router, and what a revert versus a new template does to the steps.
- You can say why the weight waits for pods and why Argo CD needs `ignoreDifferences` on weights the controller writes.
- You can explain how a measurement becomes a run result, and what `Failed`, `Error` and `Inconclusive` do to a Rollout.
- You can say what `terminate` does to an Experiment and how the Rollout reacts to each final phase.
- You can say why an aborted Rollout is `Synced` and `Degraded`, and why a Rollout in a multi-step sync keeps the operation running.
- You can name the controller's scaling levers, say how an HPA works with a Rollout, and name the `phase` values of `rollout_info`.
- You can choose between converting a Deployment and `workloadRef`, and say what `scaleDown` does.

## Module wrap-up

### What changed in your mental model?

Before: a healthy rolling update means a good release, and Argo CD owns everything about a Rollout. After: a rolling update only gates on readiness, progressive delivery is a loop of limited exposure, observation and an automatic decision, Argo CD owns the Rollout's `spec` from Git while the Rollouts controller owns its status, ReplicaSets and traffic objects, and a rollback inside the cluster leaves Git unchanged until you fix forward.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, what happens between a merged image change and full production traffic for a canary Rollout: which controller does what, how the weight and analysis decide each step, and what Argo CD shows if the analysis fails.

### What to build next

Read [[04 Argo Workflows/_landing]] next for container-native pipelines, or go back to [[02 Argo CD/_landing]] to see the Argo CD side of the join.

**Next:** [[01 - Why Progressive Delivery]]
