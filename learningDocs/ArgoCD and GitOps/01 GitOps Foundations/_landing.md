#argocd #gitops #repo-layout #promotion

# GitOps foundations

> [!abstract] What you will learn
> - What GitOps is, using the four OpenGitOps principles, and how each maps onto an Argo CD mechanism.
> - How control loops, desired state and level-based reconciliation work, and how Argo CD adds its own loops.
> - What push and pull delivery mean, and why Argo CD's webhooks are notifications that trigger a pull.
> - What makes Git a source of truth, and how `targetRevision` forms, branch protection and source integrity decide who controls a deployment.
> - How repository layouts and environment and promotion models are chosen and what they cost inside Argo CD.
> - What drift and self-healing are, and where Argo CD sits among the other GitOps tools.

Before the Argo CD chapters, this module defines GitOps without tying it to one tool. It covers the OpenGitOps definition, the control-loop idea underneath it, push and pull delivery, Git as the state store, repository layouts, environments and promotion, drift and self-healing, and a map of the tool landscape. The later parts of the book use these ideas as their vocabulary, and each chapter ties them back to the Argo CD source at v3.6.3.

## Reading order

1. [[01 - What GitOps Is]]: what do the four principles say, and which common habits (such as CI running `kubectl apply`) fail them?
2. [[02 - Desired State and Reconciliation Loops]]: how is a control loop built, and what are Argo CD's refresh and operation loops?
3. [[03 - Push vs Pull Delivery]]: who reads the desired state, what triggers a change, and which way does the connection go?
4. [[04 - Git as the Source of Truth]]: what does Git guarantee on its own, and which controls must you add?
5. [[05 - Repository Layouts]]: how do repository and directory choices decide access, coupling and repo-server cost?
6. [[06 - Environments and Promotion Models]]: what is an environment, and how does a change move from one to the next?
7. [[07 - Drift and Self-Healing]]: what counts as drift, what can an agent see, and how should it respond?
8. [[08 - The GitOps Tool Landscape]]: where do Argo CD, Flux, Fleet, PipeCD and promotion tools sit, and how do you choose?

Chapters 1 and 2 give the definition and the loop mechanism, and everything else builds on them. Chapter 3 and chapter 4 cover how the desired state is read and where it lives. Chapters 5 and 6 are about organising that state across repositories and environments. Chapter 7 returns to the loop to ask what happens when the cluster moves away from Git, and chapter 8 is a map that can be read at any point after chapter 1.

## You are ready to move on when…

- You can state the four OpenGitOps principles and say why "CI runs `kubectl apply`" does not meet them.
- You can explain why a control loop is level-based and why missed events delay correctness instead of breaking it.
- You can name the three questions hidden in "push vs pull" and explain why a webhook payload is treated as untrusted.
- You can say what each form of `targetRevision` lets different people change, and what source integrity does and does not prove.
- You can choose between a monorepo, a repository per team and a repository per application, and say why environments should be directories rather than branches.
- You can compare the promotion models and say why a sync window delays the sync and not the merge.
- You can tell drift from an intended change, name the four responses to drift, and say what self-heal does not do.
- You can say which layer of a GitOps platform each of Argo CD, Flux, Fleet, PipeCD and Kargo occupies, and why two agents must never manage the same object.

## Module wrap-up

### What changed in your mental model?

Before: GitOps means manifests stored in Git, and "pull" means the tool polls a repository. After: GitOps is a set of testable properties of the desired state and the agent, reconciliation is a level-based loop that events only make faster, Git is trustworthy only as far as its refs and access are controlled, layouts and promotion are decisions about who may change what, and drift is something an agent can only see where it compares.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, how a merged change reaches `prod` in a GitOps setup: where the desired state lives, who pulls it, how an environment is promoted, and what happens if someone edits the cluster by hand.

### What to build next

Read [[02 Argo CD/_landing]] next: it takes these ideas into Argo CD itself.

**Next:** [[01 - What GitOps Is]]
