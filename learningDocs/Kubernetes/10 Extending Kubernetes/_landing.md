#kubernetes #extending

# Extending Kubernetes

> [!abstract] What you will learn
> - How to add your own API type, and how to write, test, measure and ship the controller that acts on it.
> - How to put your own code into the path of an API request, and how to keep it from taking the cluster down.
> - How to extend the scheduler and the nodes, for placement rules, hardware and the start of containers.
> - How to connect your own network, storage and infrastructure to Kubernetes, and how to extend `kubectl`.
> - Which extension point fits which need, and when the right answer is to write nothing.
> - How Kubernetes itself is changed and released, and how to see a change that will affect you before it ships.

Kubernetes is meant to be extended without changes to its source code. This part covers every common way to do it, in five sub-parts with 21 chapters. It assumes that you know objects, versions and patches from [[04 - The Kubernetes API - Objects, Groups and Versions]]. Most chapters contain Go code, so basic Go helps.

Fifteen of the chapters build something complete. Their code was compiled, and its tests were run against a real API server v1.38.0, against real parts of Kubernetes, or against the released libraries of the project that calls the code. No complete cluster was used. Each of these chapters begins with what was run, with which versions, and what was not. Libraries change quickly, so expect small changes when you use the code with a later release.

## Reading order

1. [[Kubernetes/10 Extending Kubernetes/01 Custom Resources and Controllers/_landing]]: how do you define a type, and how do you write a controller for it that survives crashes, stale data and success?
2. [[Kubernetes/10 Extending Kubernetes/02 API Server Extensions/_landing]]: how does the API server call your code? What do all other users feel when that code is slow?
3. [[Kubernetes/10 Extending Kubernetes/03 Scheduler and Nodes/_landing]]: how do you add a placement rule, a device, or a step in the start of a container?
4. [[Kubernetes/10 Extending Kubernetes/04 Network, Storage, Cloud and CLI/_landing]]: how are a network plugin, a storage driver, a cloud provider and a kubectl plugin built?
5. [[Kubernetes/10 Extending Kubernetes/05 The Project/_landing]]: how does an idea become a stable feature, and how do you follow it?

The first sub-part carries the others. Its ideas return in every program here: act on state and not on events, make every step safe to repeat, and expect to be killed between two steps. The second sub-part builds on the first when the type is your own. The third and the fourth are collections of independent chapters, so pick the one that you need. The last one can be read at any time.

To find the right extension point first, read the map and the decision guide in [[01 - API Aggregation and Other Extension Points]]. Then choose by your role:

- **You operate clusters and write no controllers.** Read [[01 - Custom Resources and CRDs]] up to versions, the sections of [[08 - Operators - Patterns, Pitfalls and Lifecycle]] on upgrades, permissions and choosing an operator, and [[01 - The Kubernetes Project - SIGs, KEPs and Releases]] on changelogs and security fixes.
- **You write a controller or an operator.** Read the first sub-part in order. Add [[02 - Writing Admission Webhooks]] and [[03 - Conversion Webhooks and Moving a Type Through Versions]] when your type needs them.
- **You build a platform on your own hardware.** Read [[03 - Writing a Cloud Controller Manager]], and then the network or storage chapter if no existing product fits.
- **You want to understand how Kubernetes works from the other side.** [[04 - Building an Extension API Server]], [[01 - Writing a Scheduler Plugin]] and [[02 - Writing a CSI Driver]] show what the core components expect from their partners.

## You are ready to move on when…

- You can say which extension point fits a need, and name one that needs no code.
- You can explain why every extension must be safe to run twice, with an example from two different sub-parts.
- You can explain why a reconcile request holds a name and not an event, and what follows for your code.
- You can say which of your extensions can stop writes, new pods or deletions for the whole cluster when it is down.
- You can name the permissions that a user gains by being allowed to create an operator's custom resource.
- You can describe what a test against a real API server proves, and what only a real node can show.
- You can say what alpha, beta and stable promise, and where you check the stage of a feature.

## Where this part connects

- [[Kubernetes/01 Foundations/_landing]] introduces the API, `kubectl apply` and field ownership.
- [[Kubernetes/07 Internals/01 API Server/_landing]] shows how the API server stores, converts and serves the types that you add.
- [[Kubernetes/07 Internals/03 Controllers/_landing]] explains caches, queues, leader election and finalizers, which every controller here depends on.
- [[Kubernetes/06 Security/_landing]] covers admission policies, the permissions of controllers, and emergency access when an extension locks you out.
- [[Kubernetes/03 Networking/_landing]] and [[Kubernetes/04 Storage/_landing]] explain the plugins and drivers from the user's side.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] explains the scheduling framework and devices.
- [[Kubernetes/08 Running Clusters/_landing]] uses release cycles, deprecations and changelogs to plan upgrades.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] covers the failures that a broken webhook or aggregated API causes.
- [[Kubernetes/11 Ecosystem/_landing]] covers add-ons that are built with these methods.

**Next:** [[Kubernetes/10 Extending Kubernetes/01 Custom Resources and Controllers/_landing]]
