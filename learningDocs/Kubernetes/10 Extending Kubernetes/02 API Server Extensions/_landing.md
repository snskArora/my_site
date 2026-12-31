#kubernetes #extending

# API Server Extensions

> [!abstract] What you will learn
> - Every place where your own code can be plugged into Kubernetes, who calls it, and what breaks when it fails.
> - How to write an admission webhook that does not take the cluster down with it.
> - How to convert objects between versions of your type, and how to retire an old version completely.
> - How to build your own API server behind the aggregation layer, and when that is worth its cost.

The API server can call your code while it handles a request. It can ask a webhook whether an object is allowed, ask another one to convert it, or hand the whole request to a server that you wrote. This sub-part covers these three. They have one thing in common: a client waits while your code runs. A slow or dead extension is therefore a problem for everybody who uses the API, so availability takes up as much room here as the code.

The code in the last three chapters was compiled and tested against a real API server v1.38.0, without a full cluster. Each chapter says what was run and what was not.

## Reading order

1. [[01 - API Aggregation and Other Extension Points]]: which extension point fits your need? What does a dead aggregated API break?
2. [[02 - Writing Admission Webhooks]]: what does the API server send, and what may you answer? What does a webhook do to a write when it is slow, dead or badly certified?
3. [[03 - Conversion Webhooks and Moving a Type Through Versions]]: how do you change a type without losing data? What stays behind after a migration that looks complete?
4. [[04 - Building an Extension API Server]]: what can your own server do that a custom resource cannot? What does each missing interface take away from a client?

[[01 - API Aggregation and Other Extension Points]] is the map for the whole part, so begin there, even if you want only one of the others. After it, the order is free. Before [[02 - Writing Admission Webhooks]], read the admission chapter of the security part, [[05 - Admission Control, Webhooks and CEL Policies]]. It explains when a policy in CEL does the same job without a server. [[03 - Conversion Webhooks and Moving a Type Through Versions]] assumes [[01 - Custom Resources and CRDs]].

Most readers never need [[04 - Building an Extension API Server]]. Read its comparison with custom resources before you decide, and the rest only if the answer is yes. It is also the best way to understand what clients expect from a list and a watch.

## You are ready to move on when…

- You can say when a ConfigMap, a custom resource or an aggregated API is the right place for your data.
- You can explain why one unavailable aggregated API stops the deletion of every namespace.
- You can calculate how much a webhook lowers the availability of writes.
- You can explain how a webhook can block its own repair, and how to prevent it.
- You can list the steps for removing an old version of a type, and the two traps that remain in stored objects.
- You can explain what `resourceVersion` must mean if you serve your own watch.

## Where this sub-part connects

- [[Kubernetes/07 Internals/01 API Server/_landing]] shows where in the request path each extension is called.
- [[Kubernetes/06 Security/_landing]] covers admission, policies, and emergency access when a webhook refuses everything.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] covers the failures that a broken webhook or aggregated API causes.
- [[Kubernetes/10 Extending Kubernetes/01 Custom Resources and Controllers/_landing]] is the usual first choice for a new type.

**Next:** [[01 - API Aggregation and Other Extension Points]]
