#argocd #patterns #repo-layout #multi-tenancy

# Architecture patterns

> [!abstract] What you will learn
> - How to choose between app of apps and ApplicationSets by asking who decides which Applications exist, and who may change that decision.
> - How to build a promotion pipeline around the rule "one kind of writer per environment", with the promotion trigger treated as a hint.
> - How to run one shared Argo CD for many product teams, and which component enforces each boundary between them.
> - How to run Argo CD for a fleet of clusters with an inventory, a label contract, ordered releases, capacity planning and a retirement runbook.
> - Where plaintext secrets appear in each GitOps secrets design, and what Argo CD recommends.
> - How the Argo projects join into one path from a push to a canary, with the identity and trust boundary at every hop.
> - How to review each design with an implementation checklist and a security review checklist, and when to choose it.

This module holds six architecture patterns that assemble the mechanics of the earlier modules into whole designs. Each pattern starts from a design question, draws the actors and trust boundaries, shows where each decision lives, gives a complete example and ends with two checklists and a decision table. The patterns link to the chapters that explain each mechanism instead of repeating them. They are written for Argo CD v3.6.3 and the other pinned versions of this book.

## Reading order

1. [[01 - App of Apps vs ApplicationSets]]: who decides which Applications exist, who may change that decision, and what happens when it changes by mistake?
2. [[02 - Environment Promotion Patterns]]: what writes each environment's desired state, what evidence moves a change forward, and which gate stops it?
3. [[03 - Platform-Team Multi-Tenancy]]: how does a platform team give many product teams self-service on one Argo CD, and which component enforces each line between them?
4. [[04 - Fleet Management Across Many Clusters]]: how do a cluster inventory, add-ons, ordered releases, capacity and retirement work as one system for dozens to thousands of clusters?
5. [[05 - Secrets in GitOps]]: where does a secret value turn into plaintext, and which of those places is safest?
6. [[06 - End-to-End Delivery with the Argo Projects]]: how do Argo Events, Argo Workflows, Image Updater, Argo CD and Argo Rollouts join into one path from a push to a canary?

Pattern 1 is the base: it decides how Applications come to exist, and patterns 3 and 4 build on it with tenants and clusters. Pattern 2 is about moving a change between environments, and pattern 6 supplies the path that brings a change to the first environment. Pattern 5 applies to every other pattern, because each of them deploys something that needs a secret.

## You are ready to move on when…

- You can say why neither app of apps nor ApplicationSets is governed by Argo CD's API RBAC for the child Applications, and what must fix the project of a child.
- You can say why a promotion notification is a hint, what the promotion job must re-read, and why it must not be able to merge into production.
- You can name the layers of multi-tenancy on one Argo CD, and say why impersonation is the boundary that holds when a project is wrong.
- You can say why cluster Secrets and their labels are deployments, and why the order of retiring a cluster matters.
- You can say where plaintext first appears in each of the three secrets designs, and why Argo CD cautions against injecting secrets during manifest generation.
- You can say which hops of the end-to-end path write desired state, and what makes the build action idempotent and safe against out-of-order builds.

## Module wrap-up

### What changed in your mental model?

Before: an architecture is a set of features to switch on. After: it is a placement of decisions and credentials. For each design the useful questions are who writes what, which component enforces each line, and where a mistake would spread.

### Can you explain this to a teammate?

Pick one design from this module, such as the shared Argo CD for many teams, and explain in five minutes and with a diagram who may write each file, which component checks it, and which boundary holds if an earlier check is wrong.

### What to build next

Read [[08 Security and Threat Models/_landing]] next for the next module, or go back to [[06 Image Updater and Promotion/_landing]] to review the Image Updater and promotion mechanics that patterns 2 and 6 build on.

**Next:** [[01 - App of Apps vs ApplicationSets]]
