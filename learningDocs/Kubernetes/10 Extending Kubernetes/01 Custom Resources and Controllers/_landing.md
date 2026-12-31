#kubernetes #extending

# Custom Resources and Controllers

> [!abstract] What you will learn
> - How to define your own API type, validate it, and change its version without losing data.
> - How a program reads, changes and follows API objects, and which code you generate instead of writing.
> - How to write a controller that is safe to run twice, and how to design one that owns many objects or an outside system.
> - How to test a controller so that a crash between any two writes is covered, and how to examine a sick one.
> - What limits a controller, how to measure it, and how to choose its requests and limits.
> - What makes a controller an operator, and how to build one from the first sketch to a safe uninstall.

This sub-part is the most common way to extend Kubernetes: a new API type, together with a controller that acts on it. It is the longest of the five, and it goes from the first schema to an operator with three releases. The chapters contain Go code, so basic Go is needed for most of them. The control loop itself is explained in [[01 - Controllers, Informers and the Reconciliation Loop]] and is not repeated here.

The code in [[03 - Code Generation and Typed Clients]], [[05 - Advanced Controller Design]], [[06 - Testing and Debugging Controllers]], [[07 - Controller Performance and Scale]] and [[09 - Building an Operator Step by Step]] was compiled and tested against a real API server v1.38.0, without a full cluster. Each of these chapters says what was run and what was not.

## Reading order

1. [[01 - Custom Resources and CRDs]]: when is a new API type the right tool? How do you change its schema or version while objects are stored?
2. [[02 - Programming Against the API - client-go and Friends]]: which client fits which job? Which limits and retries apply without your knowledge?
3. [[03 - Code Generation and Typed Clients]]: which tool writes which file? What happens when a marker is misspelled?
4. [[04 - Writing Controllers with controller-runtime]]: what does each return value of `Reconcile` do? Why can a read be older than your own last write?
5. [[05 - Advanced Controller Design]]: how do you avoid duplicates when the cache is behind? How do you create something exactly once in an outside system?
6. [[06 - Testing and Debugging Controllers]]: which test finds which bug? How do you read the metrics and profiles of a sick controller?
7. [[07 - Controller Performance and Scale]]: what limits your controller first? How do you turn measurements into requests and limits?
8. [[08 - Operators - Patterns, Pitfalls and Lifecycle]]: is an operator the right answer at all? In which order do you upgrade it and its CRDs?
9. [[09 - Building an Operator Step by Step]]: how does all of this come together in one program?

The first four chapters build on each other, so read them in order. [[05 - Advanced Controller Design]] and [[06 - Testing and Debugging Controllers]] assume that you have written a small controller. [[08 - Operators - Patterns, Pitfalls and Lifecycle]] is about the decisions above the code, and you can read it without Go. [[09 - Building an Operator Step by Step]] uses everything before it.

On a first pass, read [[01 - Custom Resources and CRDs]], [[02 - Programming Against the API - client-go and Friends]], [[04 - Writing Controllers with controller-runtime]] and [[08 - Operators - Patterns, Pitfalls and Lifecycle]]. Leave [[03 - Code Generation and Typed Clients]] until you publish Go types for others, and [[07 - Controller Performance and Scale]] until you have thousands of objects. If you learn better from a complete example, start with [[09 - Building an Operator Step by Step]] and go back to the others when it links to them.

## You are ready to move on when…

- You can explain what happens to stored objects when you tighten a validation rule.
- You can explain what a conflict on an update means, and who has to handle it.
- You can explain why a reconcile request holds a name and not an event, and what follows for your code.
- You can name a protection against duplicates that works even with a cache that is behind.
- You can describe a test that ends the controller after every single write.
- You can explain why more workers do not always make a controller faster.
- You can say why an action that happens once does not belong in a `spec`.
- You can put the steps of an operator upgrade and of its removal in a safe order.

## Where this sub-part connects

- [[Kubernetes/07 Internals/03 Controllers/_landing]] explains caches, queues, leader election and finalizers, which every controller here depends on.
- [[Kubernetes/10 Extending Kubernetes/02 API Server Extensions/_landing]] continues with webhooks and conversion between versions of your type.
- [[Kubernetes/06 Security/_landing]] covers the permissions of controllers.
- [[Kubernetes/04 Storage/_landing]] shows operators for databases at work.

**Next:** [[01 - Custom Resources and CRDs]]
