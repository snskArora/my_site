#argocd #workflows #manifests #scaling

# Argo Workflows

> [!abstract] What you will learn
> - Why Argo Workflows is a run-to-completion engine, how it differs from Argo CD's continuous reconciliation, and how the Workflow resource, its node tree and the controller are built.
> - How the template types, steps and DAGs, parameters, expressions and artifacts compose into a pipeline and pass data between steps.
> - How WorkflowTemplates and CronWorkflows store, share and schedule workflow definitions.
> - How retries, exit handlers, lifecycle hooks, memoization, locks, parallelism and workflow restrictions control what runs, when and how often.
> - How workflow pods, executors, security contexts and RBAC work, and how the Argo Server authenticates callers.
> - How to scale, monitor and upgrade the controller, using Argo Workflows v4.1.7.

This module covers Argo Workflows at v4.1.7. It starts with what a workflow is and how the controller runs one, then covers the template types, steps and DAGs, parameters and expressions, and artifacts. It then covers reusable and scheduled definitions, failure handling and caching, concurrency limits, the pod model and its security context, the Argo Server, and operating the controller at scale. Each chapter traces behaviour through the Argo Workflows source at v4.1.7.

## Reading order

1. [[01 - Workflow Concepts and Architecture]]: what is a Workflow as both definition and execution record, how do phases and the node tree work, and how does the controller reconcile one?
2. [[02 - Template Types]]: which template types do work, where does each one run, and how are outputs captured?
3. [[03 - Steps and DAGs]]: how do steps and DAG templates order work, what do `depends`, `when`, loops and `continueOn` do, and how does failure propagate?
4. [[04 - Parameters, Variables and Expressions]]: how do values enter and leave a step, and when does an unresolved reference wait, stay literal or fail?
5. [[05 - Artifacts and Artifact Repositories]]: how do files move between pods through an object store, how is the repository chosen, and how does artifact garbage collection work?
6. [[06 - WorkflowTemplates and CronWorkflows]]: how are stored definitions referenced and merged, and how do cron schedules, concurrency and backfills behave?
7. [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]: when does the controller start another attempt, run a cleanup template or reuse a cached output?
8. [[08 - Synchronization, Parallelism and Workflow Restrictions]]: which layers limit concurrency, how do mutexes and semaphores queue, and what do the restriction modes enforce?
9. [[09 - Executors, the Pod Model and Security Context]]: what is in a workflow pod, how does the emissary executor work, and which identities and permissions does each container use?
10. [[10 - The Argo Server]]: what does the server add, how do the `client`, `server` and `sso` modes authenticate callers, and how do you debug 401 and 403 errors?
11. [[11 - Scaling and Operating Argo Workflows]]: how do you size, shard, archive, monitor and upgrade the controller?

Chapter 1 gives the model and the controller loop, and everything else builds on it. Chapters 2 to 5 are the authoring chapters: what a step is, how steps are ordered, how values flow and how files flow. Chapter 6 turns a workflow into a stored, shared or scheduled definition, and chapters 7 and 8 control failure, caching and concurrency. Chapter 9 explains the pods the controller creates and chapter 10 the server in front of the cluster API, and both are about identity and permissions. Chapter 11 is the day-two chapter.

## You are ready to move on when…

- You can say why a completed Workflow is a record and not a desired state, and what `stop`, `terminate` and `suspend` each do.
- You can name which template types run in their own pod, in the shared agent pod or nowhere, and say when `outputs.result` is captured.
- You can explain how a DAG decides to start or omit a task, and why a handled failure can still fail the DAG.
- You can say what a parameter is, how `{{...}}` differs from `{{=...}}`, and why an output of a skipped node is absent since v4.0.7.
- You can say what the `init` and `wait` containers do with artifacts, how the repository is chosen and frozen, and why artifact garbage collection needs its own permissions.
- You can explain the difference between `templateRef` and `workflowTemplateRef`, and what a CronWorkflow does with `concurrencyPolicy` and missed runs.
- You can say what `limit` counts in a `retryStrategy`, which exit handlers survive `argo stop`, and what a memoization key must look like.
- You can list the layers that limit concurrency, say how a lock is named, and say what `Strict` and `Secure` restrictions require.
- You can say what the emissary does, which containers a workflow pod has, and why permission to create Workflows is permission to create pods.
- You can say how the Argo Server picks an authentication mode per request and why `server` mode must not be exposed.
- You can say what fills the controller's memory, why you should set `ttlStrategy.secondsAfterCompletion`, and why the controller scales only vertically.

## Module wrap-up

### What changed in your mental model?

Before: a workflow is a script that runs containers in order, and Argo CD-style reconciliation keeps it correct. After: a Workflow is both program and execution record, the controller drives it to completion and then stops reconciling it, every template execution is a node in a tree, values and files move between pods through parameters, artifacts and `WorkflowTaskResult` objects, and the permission to create Workflows is permission to create pods, so RBAC, restrictions and the Argo Server's authentication mode decide who can run what.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, what happens between submitting a workflow with a fan-out DAG and its final phase: which component creates each pod, how a step's output reaches the next step, what a failed branch does to the result, and which limits and permissions apply along the way.

### What to build next

Read [[05 Argo Events/_landing]] next for the next Argo project, or go back to [[03 Argo Rollouts/_landing]] to compare a run-to-completion engine with progressive delivery.

**Next:** [[01 - Workflow Concepts and Architecture]]
