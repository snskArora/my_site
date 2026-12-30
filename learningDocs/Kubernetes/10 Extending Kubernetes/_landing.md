#kubernetes #extending

# Extending Kubernetes

> [!abstract] What you will learn
> - How to add your own API type with a CustomResourceDefinition, validate it, and change its version without losing data.
> - How to read, change and follow API objects from a program, and what a client library does without telling you.
> - How to write a controller that is safe to run twice, and how its common bugs look from outside.
> - What makes a controller an operator, when not to write one, and how to judge one that somebody else wrote.
> - Every place where your own code can be plugged into Kubernetes, who calls it, and what breaks when it fails.
> - How Kubernetes itself is changed and released, and how to see a change that will affect you before it ships.

Kubernetes is meant to be extended without changes to its source code. This part starts with the most common way, which is a new API type together with a controller that acts on it. It then widens the view to the other extension points, and ends with the project that develops Kubernetes. It assumes that you know objects, versions and patches from [[04 - The Kubernetes API - Objects, Groups and Versions]]. The files on client-go and controller-runtime contain Go code, so basic Go helps there. The control loop itself is explained in [[01 - Controllers, Informers and the Reconciliation Loop]], and is not repeated here.

## Reading order

1. [[01 - Custom Resources and CRDs]]: when is a new API type the right tool? How do you change its schema or version while objects are stored?
2. [[02 - Programming Against the API - client-go and Friends]]: which client fits which job? Which limits and retries apply without your knowledge?
3. [[04 - Writing Controllers with controller-runtime]]: what does each return value of `Reconcile` do? Why can a read be older than your own last write?
4. [[08 - Operators - Patterns, Pitfalls and Lifecycle]]: is an operator the right answer at all? In which order do you upgrade it and its CRDs?
5. [[01 - API Aggregation and Other Extension Points]]: which extension point fits your need? What does a dead aggregated API break?
6. [[01 - The Kubernetes Project - SIGs, KEPs and Releases]]: how does an idea become a stable feature? What does a changelog not tell you before an upgrade?

The first four files build on each other. [[01 - Custom Resources and CRDs]] defines the type. [[02 - Programming Against the API - client-go and Friends]] shows how a program works with objects. [[04 - Writing Controllers with controller-runtime]] uses both to act on them. [[08 - Operators - Patterns, Pitfalls and Lifecycle]] is about the decisions above the code. [[01 - API Aggregation and Other Extension Points]] is a map with one topic in depth, the aggregation layer. It needs only the file on custom resources, because it compares the two. [[01 - The Kubernetes Project - SIGs, KEPs and Releases]] stands alone and can be read at any time.

What to read on a first pass depends on your role. If you operate clusters and write no controllers, read [[01 - Custom Resources and CRDs]] up to versions, the sections of [[08 - Operators - Patterns, Pitfalls and Lifecycle]] on upgrades, permissions and choosing an operator, and [[01 - The Kubernetes Project - SIGs, KEPs and Releases]] on changelogs and security fixes. If you write a controller, read the first four files in order. In both cases, use [[01 - API Aggregation and Other Extension Points]] as a reference: read its map and its decision guide, and leave the request walk-through until you run an extension API server.

## You are ready to move on when…

- You can say when a ConfigMap, a custom resource or an aggregated API is the right place for your data.
- You can explain what happens to stored objects when you tighten a validation rule.
- You can list the steps for removing an old version of a custom resource safely.
- You can explain what a conflict on an update means, and who has to handle it.
- You can explain why a reconcile request holds a name and not an event, and what follows for your code.
- You can say why an action that happens once does not belong in a `spec`.
- You can name the permissions that a user gains by being allowed to create an operator's custom resource.
- You can explain why one unavailable aggregated API stops the deletion of every namespace.
- You can say what alpha, beta and stable promise, and where you check the stage of a feature.

## Where this part connects

- [[Kubernetes/01 Foundations/_landing]] introduces the API, `kubectl apply` and field ownership.
- [[Kubernetes/07 Internals/01 API Server/_landing]] shows how the API server stores, converts and serves the types that you add.
- [[Kubernetes/07 Internals/03 Controllers/_landing]] explains caches, queues, leader election and finalizers, which every controller here depends on.
- [[Kubernetes/06 Security/_landing]] covers admission webhooks, policies and the permissions of controllers.
- [[Kubernetes/04 Storage/_landing]] shows operators for databases at work, and the driver interface for storage.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] explains the scheduling framework that scheduler plugins use.
- [[Kubernetes/08 Running Clusters/_landing]] uses release cycles, deprecations and changelogs to plan upgrades.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] covers the failures that a broken webhook or aggregated API causes.
- [[Kubernetes/11 Ecosystem/_landing]] covers add-ons that are built with these methods.

**Next:** [[::restricted::]]
