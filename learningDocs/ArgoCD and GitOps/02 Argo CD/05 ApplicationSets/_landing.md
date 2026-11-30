#argocd #applicationset #multi-cluster #progressive-delivery

# ApplicationSets

> [!abstract] What you will learn
> - What the ApplicationSet controller does and does not do, and how its reconcile loop works.
> - How the List, Cluster, Git, SCM provider, pull request and other generators produce parameters.
> - How Matrix, Merge and post selectors combine and filter parameter sets.
> - How templates, Go templates and `templatePatch` turn parameters into Applications.
> - How policies, preserved fields and finalizers control modification and deletion.
> - How progressive syncs stage syncs, and why ApplicationSet authors need the same trust as admins.

Writing one Application per service per cluster does not scale, so the ApplicationSet controller turns a rule into Applications and keeps the list true as the inputs change. This sub-module covers the controller and its reconcile loop, every generator, the ways to combine them, templating, the policies that limit what the controller may change or delete, progressive syncs (Beta at v3.6.3), and the security model of whoever may author an ApplicationSet.

## Reading order

1. [[01 - ApplicationSet Controller Architecture]]: what does the controller own, how does a reconcile run, and what triggers it?
2. [[02 - List, Cluster and Git Generators]]: how do the List, Cluster and Git generators produce parameter maps, and what silently creates or deletes Applications?
3. [[03 - SCM Provider, Pull Request and Other Generators]]: how do SCM, pull request, cluster decision resource, plugin and OCI generators work, and what does the ApplicationSet webhook refresh?
4. [[04 - Matrix, Merge and Post Selectors]]: how do generators combine, which child wins a conflict, and how deep can they nest?
5. [[05 - ApplicationSet Templates and Go Templates]]: in what order does a parameter set become an Application, and what are the traps of each template engine?
6. [[06 - Controlling Resource Modification and Deletion]]: what does the controller own, what do the policies do, and what happens on each deletion path?
7. [[07 - Progressive Syncs]]: what does `RollingSync` stage, and what does it do to the generated Applications?
8. [[08 - ApplicationSet Security]]: what powers does an ApplicationSet author have, and which controls limit them?

Start with chapter 1: later chapters rely on its reconcile loop and ownership model. Chapters 2 and 3 cover the generators and can be read in either order. Chapter 4 combines them and assumes both, and chapter 5 covers what happens to the parameters afterwards. Chapters 6 and 7 are about what the controller may change, delete and stage. Chapter 8 draws the security conclusions from the rest and is best read last.

## You are ready to move on when…

- You can say what the ApplicationSet controller never does, and why a generation error deletes nothing while an empty result can.
- You can say which events trigger a reconcile and which generators poll on an interval.
- You can describe what the List, Cluster and Git generators emit, and what each needs to refresh.
- You can name the generators the ApplicationSet webhook refreshes and the ones it never does.
- You can predict the output of a Matrix or Merge generator, including which child wins a conflict and what a third nesting level does.
- You can explain what `goTemplate` changes, why `missingkey=error` is recommended, and when you need `templatePatch`.
- You can explain what the controller owns in a generated Application, what the four `applicationsSync` policies do and how the three deletion paths differ.
- You can say what `RollingSync` stages, when a step advances, and what it does to automated sync.
- You can list the powers of an ApplicationSet author and say why `project` should be hard-coded.

## Module wrap-up

### What changed in your mental model?

Before: an ApplicationSet is a template that stamps out Applications once. After: it is a controller loop that recomputes the full desired list on every reconcile, owns the spec of every generated Application and reverts edits. Generators are input sources, and whoever controls their input is a second set of authors. Combining, templating and policies all change what is created, updated or deleted, and an ApplicationSet author holds powers that call for admin-level trust.

### Can you explain this to a teammate?

Explain, in five minutes and with a diagram, how a new cluster label or a new Git directory becomes a running Application: which generator sees it, how the parameters are combined and rendered, and what stops the controller from deleting more than you intend.

### What to build next

Read [[02 Argo CD/06 Multi-Cluster and Scale/_landing]] next: it covers running Argo CD across many clusters and at scale.

**Next:** [[01 - ApplicationSet Controller Architecture]]
