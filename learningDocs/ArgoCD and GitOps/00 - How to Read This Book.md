#argocd #gitops

# How to read this book

> [!abstract] What you will learn
> - How the book is organised and which path through it fits your goal.
> - The shape every chapter follows, and why each section is there.
> - The conventions: example names, callout types, diagrams, citations and version labels.
> - How facts are sourced and how to re-verify any claim yourself.
> - How tags work, so you can search the vault by topic.

## Who this is for

You run or are about to run workloads on Kubernetes, and you want to know GitOps and the Argo projects completely: well enough to operate Argo CD in production, to debug it when it misbehaves, and to explain from its source code why it behaves the way it does. Kubernetes itself is assumed knowledge. Every other term, acronym and specification is explained in one plain sentence the first time a chapter uses it.

## How the book is organised

The book is split into parts, one per project, with Argo CD split further into sub-modules. The full table of contents is on [[ArgoCD and GitOps/_landing]].

| Part | What it covers |
|---|---|
| 01 GitOps Foundations | The ideas, independent of any tool |
| 02 Argo CD | Architecture and internals, sources, sync/diff/health, projects and RBAC, ApplicationSets, multi-cluster and scale, operations, extensions |
| 03 Argo Rollouts | Progressive delivery: blue-green, canary, traffic management, analysis |
| 04 Argo Workflows | Container-native pipelines and jobs |
| 05 Argo Events | Event-driven automation |
| 06 Image Updater and Promotion | Moving new images through environments |
| 07 Architecture Patterns | Designs that combine the projects |
| 08 Security and Threat Models | Attacking and defending each component |
| 09 Reference and Cheatsheets | Lookup pages |

Every part and sub-module has a `_landing` page with its goals, reading order and a "ready to move on" checklist.

## The shape of a chapter

Every chapter uses the same sections in the same order, so you always know where to look when you come back to a topic.

| Section | Why it is there |
|---|---|
| Tags, title and "What you will learn" | Tells you in ten seconds whether this is the page you want |
| The problem | The real situation the feature exists for; without it the feature is just configuration |
| Concepts | The mental model, with diagrams |
| Example | A complete, illustrative manifest or program |
| Under the hood | Where the behaviour lives in the source: repository path, function name, what it does |
| Failure modes | A table of what goes wrong, the symptom, the cause and the fix |
| Debugging | Commands, status conditions, metrics and log lines to check |
| When to use | A decision table against the alternatives |
| Sources | Every source the chapter cites, in one place, for re-verification |
| The ending | Key takeaways, misconceptions, self-check questions with hidden answers, exercises, a mental-model reflection, an explain-it-to-a-teammate prompt, a flawed design to red-team, an interview question, and what to build next |

Architecture patterns (Module 07) replace "Under the hood" with implementation and security-review checklists. Threat models (Module 08) use an eight-part layout: assets, actors, trust boundaries, attack vectors, impact, controls, detection signals and residual risks. Reference pages (Module 09) are tables and lists without the ending.

## Conventions

### Versions

The book is pinned to Argo CD v3.6.3, Argo Rollouts v1.10.2, Argo Workflows v4.1.7, Argo Events v1.9.11, Argo CD Image Updater v1.5.1 and the Argo CD Agent v0.11.0. A sentence like "the default is 3 minutes" means "at the pinned tag". Features that the Argo CD docs mark Alpha or Beta at v3.6.3 carry that label wherever they appear.

### Examples are illustrative

This book has no labs and no captured runs. Every example is built from the official documentation and the source at the pinned tag, and says so in a `> [!info]` line. Argo resources in examples (Applications, AppProjects, ApplicationSets, Rollouts, Workflows, EventSources, Sensors, ImageUpdaters and the rest) are checked against the custom resource definitions (CRDs, the schemas that tell Kubernetes which fields a resource may have) shipped at the pinned tags, so field names and types are right. Fragments and templates that cannot be checked are marked `# not-validated` with the reason.

### Example names

- Organisation `example.com`; Git server `git.example.com`; Argo CD at `argocd.example.com`; container registry `registry.example.com`.
- Clusters `in-cluster` (where Argo CD runs), `staging` and `prod`.
- People: Asha (application developer), Ravi (platform admin), Mallory (attacker).

### Citations

- Source code: repository, repo-relative path and function, at the pinned tag, for example `argo-cd` `controller/appcontroller.go`, `processAppRefreshQueueItem`. Links point to the tag, not to the moving `master` branch.
- Documentation: the page, plus "read 2026-11-30" (or the date it was read), because the docs site changes over time.
- Specifications (Kubernetes API conventions, OCI, Helm, Kustomize, SOPS and others): the specification and section.
- Quotes are only of text that was actually fetched and read. If a claim could not be verified it is either left out or explicitly marked unverified.

### Callouts

| Callout | Meaning |
|---|---|
| `[!abstract]` | What the chapter teaches |
| `[!info]` | Context, or where an example came from |
| `[!tip]` | A practical shortcut |
| `[!warning]` | A trap that causes wrong results |
| `[!danger]` | A trap that causes outages or security holes |
| `[!question]` | Version- or vendor-sensitive: verify against current documentation before relying on it |
| `[!example]` | A worked scenario |
| `[!success]-` | Collapsed answers and discussions |

### Diagrams

Diagrams are Mermaid: `flowchart` for structure and `sequenceDiagram` for message flows between components.

### Tags

Every page carries `#argocd`, exactly one component tag (for example `#repo-server`, `#rollouts`, `#security`) and one to three topic tags from a fixed list: `#sync`, `#diff`, `#health`, `#rbac`, `#multi-tenancy`, `#multi-cluster`, `#scaling`, `#observability`, `#troubleshooting`, `#manifests`, `#secrets`, `#promotion`, `#progressive-delivery`, `#repo-layout`, `#supply-chain`, `#threat-model`. Search a topic tag to collect every page about it across the book.

## Reading paths

- **Operator path:** Module 01, then the Argo CD part in order, skipping the "Under the hood" sections on a first read, then Modules 03 and 06, then Module 08.
- **Internals path:** the Argo CD part in order, reading every "Under the hood" section with the source open at the pinned tag.
- **Pipeline path:** Module 01, the Argo CD architecture sub-module, then Modules 04, 05 and 07.

## How to study this material

Read a chapter, close it, and answer the self-check questions from memory before opening the answers. Do the red-team exercise in writing. When you come back to a topic later, the Sources section is your starting point for checking whether anything changed in a newer release.

## Sources

- Argo CD release v3.6.3: https://github.com/argoproj/argo-cd/releases/tag/v3.6.3 (read 2026-11-30)
- Argo CD feature maturity: `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3

**Next:** [[01 GitOps Foundations/_landing]]
