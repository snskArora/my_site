#argocd #operations #observability #troubleshooting

# Operations

> [!abstract] What you will learn
> - How to keep Argo CD's own configuration in Git and let it manage itself.
> - How to upgrade safely across minor versions and what the notes from 2.14 to 3.6 changed.
> - Which metrics each component exposes and how to alert on them.
> - How logs, traces and profiles explain what metrics only flag.
> - What to back up, how to restore, and the mistakes that make a restore dangerous.
> - How to tune performance by measurement, and how to troubleshoot from symptoms.
> - How to drive Argo CD from CI, and how releases, support windows and feature maturity affect planning.

Running Argo CD is a job of its own. This sub-module covers the day-two work: declarative setup and self-management, upgrades and their breaking changes, metrics and alerting, logs and tracing, disaster recovery, performance tuning, a troubleshooting playbook, CI integration with the `argocd` CLI, and the release cadence that decides when you must upgrade.

## Reading order

1. [[01 - Declarative Setup and Self-Management]]: how do you put Argo CD's own configuration in Git, and what are the traps of a controller that reconciles itself?
2. [[02 - Upgrades and Breaking Changes]]: what is the upgrade procedure, and what did each minor version from 2.14 to 3.6 change?
3. [[03 - Argo CD Metrics and Alerting]]: which components expose metrics, where does application state live in the labels, and which alerts follow?
4. [[04 - Logs, Tracing and Observability]]: how do logs, traces and profiles show why something is slow or wrong?
5. [[05 - Argo CD Disaster Recovery and Backups]]: what is durable state, what does an export contain, and what can a restore do wrong?
6. [[06 - Performance Tuning]]: which levers move load, and why does raising one often only move the queue?
7. [[07 - The Troubleshooting Playbook]]: how do four status fields and layered error messages point to the component at fault?
8. [[08 - CI Integration and the argocd CLI]]: how does a pipeline observe or trigger Argo CD without hanging or reporting a false green?
9. [[09 - Release Cadence, Support and Feature Maturity]]: how long is a version supported, and which features carry no compatibility guarantee?

Start with chapter 1: it shows how the instance is described, and chapters 2 and 5 assume it. Chapters 3 and 4 form a pair on observability and are best read together, and chapter 6 uses their metrics. Chapter 7 draws on the logs and conditions from chapters 3 and 4 and can be read as soon as you know them. Chapter 8 is independent and can be read at any point after chapter 1, and chapter 9 closes the module with the planning view.

## You are ready to move on when…

- You can say which objects make up Argo CD's state, why `ServerSideApply=true` is needed for a self-managing Application, and why that Application needs no finalizer.
- You can describe the upgrade procedure and find the notes for every minor version you cross.
- You can say which ports the six components expose metrics on, and why `argocd_app_info` omits some Applications.
- You can say what Argo CD logs and traces by default, and what its tracing does not cover.
- You can say what `argocd admin export` contains and omits, and name the two catastrophic restore mistakes.
- You can explain why worker, semaphore and QPS settings form a chain, and why you tune by measurement.
- You can start from sync status, health, conditions and operation state and name the component to check.
- You can explain why `argocd app wait` can return early or hang, and what the exit codes mean.
- You can say how many minor versions are supported and which features are Alpha or Beta.

## Module wrap-up

### What changed in your mental model?

Before: operating Argo CD means installing it and watching the UI. After: it is a system with its own configuration to keep in Git, upgrade notes to read for every minor version, metrics, logs and traces to collect from each component, a small set of durable objects to back up, and levers that shift load rather than remove it. When the docs and the code disagree, the code wins, and the playbook starts from four fields rather than from a guess.

### Can you explain this to a teammate?

Explain, in five minutes, how you would take an instance configured by hand and make it recoverable and observable: what moves into Git, what you scrape and alert on, what you back up and rehearse, and how you decide when to upgrade.

### What to build next

Read [[02 Argo CD/08 Extending Argo CD/_landing]] next: it covers the notifications controller, UI and proxy extensions, links and badges, and the web-based terminal.

**Next:** [[01 - Declarative Setup and Self-Management]]
