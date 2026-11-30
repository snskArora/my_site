#argocd #security #rbac #multi-tenancy

# Projects, RBAC and multi-tenancy

> [!abstract] What you will learn
> - What an AppProject restricts and what it does not, and where each restriction is enforced.
> - How Argo CD RBAC is modelled and evaluated, and why "deny wins" holds only inside one evaluation.
> - How local accounts and API tokens are stored, issued, checked and revoked.
> - How single sign-on turns an identity provider token into an RBAC subject and a list of groups.
> - How Applications in any namespace and sync impersonation add boundaries beyond AppProjects.
> - How the layers combine into multi-tenant designs.

One Argo CD instance usually serves many teams, and its controller runs with broad credentials on every destination cluster. This sub-module covers who may do what: the AppProject boundary, the Casbin-based RBAC policy language, local accounts and tokens, single sign-on through Dex or a direct OIDC provider, Applications outside the control-plane namespace, and sync impersonation. The last chapter puts these layers together into multi-tenant designs.

## Reading order

1. [[01 - AppProjects]]: what does a project restrict, how are its rules matched, and where does the controller enforce them?
2. [[02 - The RBAC Model and Policy Language]]: how is a request evaluated against `argocd-rbac-cm`, and what can a policy not deny?
3. [[03 - Local Users, Accounts and API Tokens]]: how are local accounts and tokens stored, verified and revoked?
4. [[04 - SSO in Argo CD]]: how does an SSO login become an RBAC subject and groups, and why can group changes lag?
5. [[05 - Applications in Any Namespace]]: why is write access to Applications in the control-plane namespace equivalent to admin, and what are the two gates for other namespaces?
6. [[06 - Sync Impersonation and Multi-Tenant Designs]]: how does a sync run with a per-destination service account, and how do the layers combine into a design?

Start with chapter 1: projects are the boundary the rest of the module builds on. Chapter 2 is the policy language that chapters 3 and 4 feed with subjects and groups, so read it before them. Chapters 3 and 4 cover the two ways an identity arrives and can be read in either order. Chapter 5 returns to projects with `sourceNamespaces`, and chapter 6 closes the module and assumes the rest.

## You are ready to move on when…

- You can say what an AppProject restricts, how the `default` project starts, and why `kubectl` write access to an AppProject is admin-equivalent.
- You can read a `p` and a `g` line in `argocd-rbac-cm` and explain the order in which default role, subject and groups are evaluated.
- You can explain why attaching denies to roles, not to users or secondary groups, matters, and why nothing can deny what `policy.default` allows.
- You can say what the `login` and `apiKey` capabilities give an account, and why token expiry is not containment.
- You can say whether `dex.config` or `oidc.config` applies when both are set, which claim becomes the RBAC subject, and which claims become groups.
- You can name the two allowances an Application outside the control-plane namespace needs.
- You can explain what sync impersonation changes, which operations it covers and which it does not.
- You can list the layers of a multi-tenant design and say when separate instances are needed.

## Module wrap-up

### What changed in your mental model?

Before: an AppProject is a permission system and Argo CD RBAC is the rest. After: the AppProject limits what an Application may deploy, RBAC limits what a subject may ask Argo CD to do, and they are separate checks. `kubectl` skips Argo CD's own RBAC, so Kubernetes write access to Applications or projects is itself a powerful permission. Without impersonation every sync runs with the controller's credential, so multi-tenancy is built from layers rather than from one setting.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, what is checked between "Asha logs in through SSO and syncs her Application" and "the controller applies a manifest": which identity is used, which RBAC and project checks apply, and which credential finally touches the cluster.

### What to build next

Read [[02 Argo CD/05 ApplicationSets/_landing]] next: it covers how to generate many Applications from one rule, and why the people who may author ApplicationSets need the same care.

**Next:** [[01 - AppProjects]]
