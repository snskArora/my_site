#argocd #gitops

# Argo CD and GitOps

> [!abstract] What you will learn
> - What GitOps is: the principles behind it, the delivery models it replaces, and the repository and promotion designs that make it work at scale.
> - How Argo CD works inside, component by component, traced through its source code at v3.6.3: API server, repo server, application controller, cluster cache, Redis, commit server and ApplicationSet controller.
> - How to run Argo CD in production: sync, diff and health semantics, projects and RBAC, multi-cluster fleets, sharding, high availability, upgrades, observability and disaster recovery.
> - How the rest of the Argo family fits in: Argo Rollouts for progressive delivery, Argo Workflows for pipelines and jobs, Argo Events for event-driven automation, and Argo CD Image Updater for automated image promotion.
> - How to attack and defend a GitOps platform, with threat models for each component and lessons from published Argo security advisories.

A book on GitOps and the Argo projects, written for an engineer who already works with Kubernetes and wants to know Argo CD both as an operator and from the inside. Every behaviour, default and configuration key in it is taken from the Argo source code at the pinned release tags, from the official documentation, or from the specification it depends on, and each one is cited where it is used. The book is purely informational: examples are illustrative manifests and code built from the source and docs, not captured runs.

> [!info] Status: Argo part complete
> The plan was approved on 2026-11-30 and every Argo chapter, pattern, threat model and reference page in the table of contents below is written. A Flux part will follow the Argo part.

## Versions this book targets

| Component | Version | How it was checked |
|---|---|---|
| Argo CD | v3.6.3, released 2026-11-24 | [GitHub releases](https://github.com/argoproj/argo-cd/releases/tag/v3.6.3), read 2026-11-30. The v3.5 and v3.4 lines got patch releases the same day (v3.5.9, v3.4.15). gitops-engine, the sync and diff library Argo CD is built on, lives inside the argo-cd repository at this tag (`gitops-engine/`), so it is pinned by the same tag. |
| Argo Rollouts | v1.10.2, released 2026-11-04 | [GitHub releases](https://github.com/argoproj/argo-rollouts/releases/tag/v1.10.2), read 2026-11-30 |
| Argo Workflows | v4.1.7, released 2026-11-25 | [GitHub releases](https://github.com/argoproj/argo-workflows/releases/tag/v4.1.7), read 2026-11-30 |
| Argo Events | v1.9.11, released 2026-07-13 | [GitHub releases](https://github.com/argoproj/argo-events/releases/tag/v1.9.11), read 2026-11-30 |
| Argo CD Image Updater | v1.5.1, released 2026-11-24 | [GitHub releases](https://github.com/argoproj-labs/argocd-image-updater/releases/tag/v1.5.1), read 2026-11-30. It lives in the `argoproj-labs` organisation, not `argoproj`. |
| Argo CD Agent | v0.11.0, released 2026-11-11 | [GitHub releases](https://github.com/argoproj-labs/argocd-agent/releases/tag/v0.11.0), read 2026-11-30. Pre-1.0: expect breaking changes. |
| Flux (later part) | v2.10.1, released 2026-11-20 | [GitHub releases](https://github.com/fluxcd/flux2/releases/tag/v2.10.1), read 2026-11-30 |

Features that the Argo CD documentation marks Alpha or Beta at v3.6.3 (`docs/operator-manual/feature-maturity.md`) are labelled as such in every chapter that uses them, because Alpha and Beta features carry no backward-compatibility guarantee.

## Learning outcomes

By the end you can:

1. State the GitOps principles precisely and tell a real GitOps setup from "CI runs kubectl apply".
2. Draw Argo CD's architecture from memory and say which component owns each decision, each cache and each credential.
3. Follow a change from a Git commit to a synced resource through the source code: webhook or poll, refresh, manifest generation, diff, sync phases and waves, health assessment.
4. Predict and explain diffs, including normalization, ignore rules, server-side diff and resource tracking.
5. Design projects, RBAC and multi-tenancy that hold up against a hostile tenant.
6. Generate and roll out applications across fleets with ApplicationSets, generators and progressive syncs.
7. Scale and operate Argo CD: sharding, high availability, performance tuning, upgrades, metrics, disaster recovery and troubleshooting.
8. Ship safely with Argo Rollouts (blue-green, canary, traffic management, analysis), and know how it interacts with Argo CD.
9. Build pipelines and event-driven automation with Argo Workflows and Argo Events, and secure them.
10. Automate image promotion across environments, and compare the available promotion designs.
11. Threat-model a GitOps platform and harden every component.

## Prerequisites

- Working knowledge of Kubernetes: resources, controllers, RBAC, Services, Ingress or Gateway API, Helm and Kustomize basics, `kubectl`.
- Comfortable with Git and with reading YAML.
- Able to read Go. The source walkthroughs quote Go from the Argo repositories; small examples are in Go or Python.

## How to read this book

```mermaid
flowchart LR
    F["01 GitOps Foundations"] --> CD["02 Argo CD"]
    CD --> R["03 Argo Rollouts"]
    CD --> W["04 Argo Workflows"]
    W --> E["05 Argo Events"]
    CD --> IU["06 Image Updater and Promotion"]
    R --> P["07 Architecture Patterns"]
    E --> P
    IU --> P
    P --> S["08 Security and Threat Models"]
    S --> REF["09 Reference and Cheatsheets"]
```

Read Module 01 and the Argo CD part in order. Modules 03 to 06 can be read in any order after Argo CD. Module 07 combines everything, Module 08 attacks it, and Module 09 is for looking things up. Start with [[00 - How to Read This Book]] for the conventions every chapter follows.

## Table of contents

### [[01 GitOps Foundations/_landing|01 GitOps Foundations]]
- [[01 - What GitOps Is]]
- [[02 - Desired State and Reconciliation Loops]]
- [[03 - Push vs Pull Delivery]]
- [[04 - Git as the Source of Truth]]
- [[05 - Repository Layouts]]
- [[06 - Environments and Promotion Models]]
- [[07 - Drift and Self-Healing]]
- [[08 - The GitOps Tool Landscape]]
### [[02 Argo CD/_landing|02 Argo CD]]
#### [[02 Argo CD/01 Architecture and Internals/_landing|01 Architecture and Internals]]
- [[01 - Argo CD Architecture Overview]]
- [[02 - The Application Resource End to End]]
- [[03 - The API Server]]
- [[04 - The Repo Server]]
- [[05 - The Application Controller]]
- [[06 - The Cluster Cache]]
- [[07 - Redis and the Caching Layers]]
- [[08 - The Commit Server]]
- [[09 - Configuration Surfaces]]
- [[10 - Installation Flavours]]
#### [[02 Argo CD/02 Sources and Manifest Generation/_landing|02 Sources and Manifest Generation]]
- [[01 - Application Sources and Tool Detection]]
- [[02 - Directories and Jsonnet]]
- [[03 - Kustomize in Argo CD]]
- [[04 - Helm in Argo CD]]
- [[05 - OCI Sources]]
- [[06 - Multiple Sources]]
- [[07 - Config Management Plugins]]
- [[08 - Private Repositories and Credential Templates]]
- [[09 - The Source Hydrator]]
#### [[02 Argo CD/03 Sync, Diff and Health/_landing|03 Sync, Diff and Health]]
- [[01 - Refresh, Hard Refresh and Sync]]
- [[02 - How Diffing Works]]
- [[03 - Diff Customization and ignoreDifferences]]
- [[04 - Resource Tracking]]
- [[05 - Sync Options]]
- [[06 - Sync Phases, Waves and Hooks]]
- [[07 - Automated Sync, Self-Heal and Prune]]
- [[08 - Selective Sync, Sync Windows and Skip Reconcile]]
- [[09 - Health Assessment and Lua Health Checks]]
- [[10 - Resource Actions]]
- [[11 - Orphaned Resources, Finalizers and Application Deletion]]
- [[12 - Reconciliation Timing and Webhooks]]
#### [[02 Argo CD/04 Projects, RBAC and Multi-Tenancy/_landing|04 Projects, RBAC and Multi-Tenancy]]
- [[01 - AppProjects]]
- [[02 - The RBAC Model and Policy Language]]
- [[03 - Local Users, Accounts and API Tokens]]
- [[04 - SSO in Argo CD]]
- [[05 - Applications in Any Namespace]]
- [[06 - Sync Impersonation and Multi-Tenant Designs]]
#### [[02 Argo CD/05 ApplicationSets/_landing|05 ApplicationSets]]
- [[01 - ApplicationSet Controller Architecture]]
- [[02 - List, Cluster and Git Generators]]
- [[03 - SCM Provider, Pull Request and Other Generators]]
- [[04 - Matrix, Merge and Post Selectors]]
- [[05 - ApplicationSet Templates and Go Templates]]
- [[06 - Controlling Resource Modification and Deletion]]
- [[07 - Progressive Syncs]]
- [[08 - ApplicationSet Security]]
#### [[02 Argo CD/06 Multi-Cluster and Scale/_landing|06 Multi-Cluster and Scale]]
- [[01 - Cluster Management and Credentials]]
- [[02 - App of Apps and Cluster Bootstrapping]]
- [[03 - Hub-and-Spoke vs Instance per Cluster]]
- [[04 - Controller Sharding and Dynamic Cluster Distribution]]
- [[05 - Manifest Generation at Scale]]
- [[06 - Argo CD High Availability]]
- [[07 - The Argo CD Agent]]
#### [[02 Argo CD/07 Operations/_landing|07 Operations]]
- [[01 - Declarative Setup and Self-Management]]
- [[02 - Upgrades and Breaking Changes]]
- [[03 - Argo CD Metrics and Alerting]]
- [[04 - Logs, Tracing and Observability]]
- [[05 - Argo CD Disaster Recovery and Backups]]
- [[06 - Performance Tuning]]
- [[07 - The Troubleshooting Playbook]]
- [[08 - CI Integration and the argocd CLI]]
- [[09 - Release Cadence, Support and Feature Maturity]]
#### [[02 Argo CD/08 Extending Argo CD/_landing|08 Extending Argo CD]]
- [[01 - Notifications]]
- [[02 - Notifications Internals and Troubleshooting]]
- [[03 - UI Extensions and Proxy Extensions]]
- [[04 - Deep Links, External URLs, Badges and UI Customization]]
- [[05 - The Web-Based Terminal]]
### [[03 Argo Rollouts/_landing|03 Argo Rollouts]]
- [[01 - Why Progressive Delivery]]
- [[02 - Rollouts Architecture and the Rollout Resource]]
- [[03 - Blue-Green Deployments]]
- [[04 - Canary Deployments]]
- [[05 - Traffic Management and Plugins]]
- [[06 - Analysis and Metric Providers]]
- [[07 - Experiments]]
- [[08 - Rollouts with Argo CD]]
- [[09 - Operating Rollouts]]
- [[10 - Migrating Deployments to Rollouts]]
### [[04 Argo Workflows/_landing|04 Argo Workflows]]
- [[01 - Workflow Concepts and Architecture]]
- [[02 - Template Types]]
- [[03 - Steps and DAGs]]
- [[04 - Parameters, Variables and Expressions]]
- [[05 - Artifacts and Artifact Repositories]]
- [[06 - WorkflowTemplates and CronWorkflows]]
- [[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]
- [[08 - Synchronization, Parallelism and Workflow Restrictions]]
- [[09 - Executors, the Pod Model and Security Context]]
- [[10 - The Argo Server]]
- [[11 - Scaling and Operating Argo Workflows]]
### [[05 Argo Events/_landing|05 Argo Events]]
- [[01 - Event-Driven Architecture with Argo Events]]
- [[02 - The EventBus]]
- [[03 - EventSources and Webhook Authentication]]
- [[04 - Sensors, Dependencies and Filters]]
- [[05 - Triggers and Trigger Conditions]]
- [[06 - Argo Events Security and Service Accounts]]
- [[07 - Argo Events HA, DR and Operations]]
### [[06 Image Updater and Promotion/_landing|06 Image Updater and Promotion]]
- [[01 - Image Updater Architecture]]
- [[02 - Update Strategies and Write-Back Methods]]
- [[03 - Registries and Authentication]]
- [[04 - Promotion Pipelines]]
### [[07 Architecture Patterns/_landing|07 Architecture Patterns]]
- [[01 - App of Apps vs ApplicationSets]]
- [[02 - Environment Promotion Patterns]]
- [[03 - Platform-Team Multi-Tenancy]]
- [[04 - Fleet Management Across Many Clusters]]
- [[05 - Secrets in GitOps]]
- [[06 - End-to-End Delivery with the Argo Projects]]
### [[08 Security and Threat Models/_landing|08 Security and Threat Models]]
- [[00 - How These Argo Threat Models Work]]
- [[01 - Argo CD Security Model and Hardening]]
- [[02 - Supply Chain and Source Integrity]]
- [[03 - Threat Model - Argo CD Control Plane]]
- [[04 - Threat Model - Repo Server and Manifest Generation]]
- [[05 - Threat Model - Multi-Tenant Argo CD]]
- [[06 - Threat Model - ApplicationSets with SCM Generators]]
- [[07 - Threat Model - Argo Workflows]]
- [[08 - Threat Model - Argo Events Webhooks]]
- [[09 - Past Argo Advisories and What They Teach]]
### [[09 Reference and Cheatsheets/_landing|09 Reference and Cheatsheets]]
- [[01 - argocd CLI Cheatsheet]]
- [[02 - Application and AppProject Field Reference]]
- [[03 - Configuration Keys Reference]]
- [[04 - Annotations and Labels Reference]]
- [[05 - Argo CD Metrics Reference]]
- [[06 - Rollouts, Workflows and Events Quick Reference]]

**Next:** [[00 - How to Read This Book]]
