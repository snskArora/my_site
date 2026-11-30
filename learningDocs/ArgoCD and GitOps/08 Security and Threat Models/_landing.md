#argocd #security #threat-model #supply-chain

# Security and threat models

> [!abstract] What you will learn
> - How every threat model in this book is laid out, how its IDs, STRIDE checklist and ratings work, and what "verified" means.
> - Argo CD's documented security model at v3.6.3, the privilege map of its components and a layer-by-layer hardening checklist.
> - What Argo CD verifies about sources (GnuPG signatures on Git commits and tags), what it does not, and how pinning differs from provenance.
> - The threat models for the Argo CD control plane, the repo server, a shared multi-tenant instance and ApplicationSets with SCM generators.
> - The threat models for Argo Workflows and for Argo Events webhooks, the two Argo projects that run or trigger arbitrary work.
> - What the published advisories of the Argo projects teach, grouped into lessons that back the vectors in the models.
> - How to read an advisory's version fields and check which advisories apply to what you run.

This module holds the book's security material: two chapters on the security model and the supply chain, one chapter on the method, six threat models and one chapter on past advisories. Each threat model follows the same eight parts, so you can read any of them on its own once you know the method. The models link to the chapters that explain each mechanism instead of repeating them. They are written for Argo CD v3.6.3 and the other pinned versions of this book.

## Reading order

Start with chapter 00, which defines the conventions all threat models use: the part layout, the IDs, STRIDE and the rating scale.

1. [[00 - How These Argo Threat Models Work]]: how is each threat model laid out, what do the IDs and ratings mean, and what counts as verified?
2. [[01 - Argo CD Security Model and Hardening]]: what is Argo CD's documented security model, which component holds which credential, and which controls should you switch on, layer by layer?
3. [[02 - Supply Chain and Source Integrity]]: what does Argo CD verify about the content it deploys, what does it leave to other tools, and who can put content in front of the repo server?
4. [[03 - Threat Model - Argo CD Control Plane]]: what is worth protecting in the API server, controller, Redis and the `argocd` namespace, and how can each be attacked?
5. [[04 - Threat Model - Repo Server and Manifest Generation]]: what can an attacker who controls repository content do through the tools the repo server runs?
6. [[05 - Threat Model - Multi-Tenant Argo CD]]: what can one tenant do to another on a shared Argo CD, and which boundaries hold?
7. [[06 - Threat Model - ApplicationSets with SCM Generators]]: what happens when anyone who can create a repository or open a pull request influences the Applications that get generated?
8. [[07 - Threat Model - Argo Workflows]]: what does it mean that Argo Workflows is a pod controller, and which controls limit who can run what?
9. [[08 - Threat Model - Argo Events Webhooks]]: how does trust change along the path from an internet-facing EventSource to a Sensor, and which receivers verify their sender?
10. [[09 - Past Argo Advisories and What They Teach]]: what have the Argo projects published as security advisories, which lessons do they teach, and how do you check which ones apply to you?

Read 00 first, then 01 and 02 for the model and the supply chain. Model 03 is the one to start with among the threat models, because the others end at one of its boundaries. Model 04 opens up the repo server, and model 05 attacks the design from [[03 - Platform-Team Multi-Tenancy]] from the inside. Model 06 covers ApplicationSets with SCM generators, models 07 and 08 cover Argo Workflows and Argo Events, and chapter 09 ties the advisory history back to the vectors in all of them.

## You are ready to move on when…

- You can say what the IDs A, M, B, F, T, C, D and R stand for, and what "verified" means in this book.
- You can name the documented v3.6.3 defaults that shape most models, and say which component's compromise is the most serious.
- You can say what `sourceIntegrity` checks, what it does not cover, and why pinning gives reproducibility but not provenance.
- You can say why Kubernetes access to the `argocd` namespace is Argo CD admin access, and why a repo-server compromise is a cluster compromise.
- You can say what the project's `sourceRepos` governs for the repo server, and what the tools it runs can still fetch.
- You can say why impersonation is the second boundary between tenants, and why a templated `project` field in an SCM-driven ApplicationSet hands a choice to outsiders.
- You can say why `create` on Workflows is `create` on pods, and why authentication in Argo Events happens once, at the EventSource.
- You can describe the recurring shape of the advisories, and how to use the version fields to check which apply to you.

## Module wrap-up

### What changed in your mental model?

Before: security is a list of settings to turn on. After: it is a map of assets, actors and trust boundaries, with a control, a detection signal and a residual risk for each way across a boundary. A check that exists on the main path and is missing on a sibling path is the shape that recurs.

### Can you explain this to a teammate?

Pick one threat model, such as the shared Argo CD for many teams, and explain in five minutes and with a diagram what is worth protecting, who the attacker is, which boundary each attack crosses and which control holds if an earlier one is wrong.

### What to build next

Read [[09 Reference and Cheatsheets/_landing]] next for the next module, or go back to [[07 Architecture Patterns/_landing]] to review the designs that these threat models attack.

**Next:** [[00 - How These Argo Threat Models Work]]
