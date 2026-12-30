#kubernetes #internals

# API Server

> [!abstract] What you will learn
> - Which filters and stages a request passes in `kube-apiserver`, in order, and what each one answers when it refuses.
> - How the server turns bytes into typed objects, fills in defaults, converts between versions and validates.
> - What the registry does for a create, an update, a patch and a delete, and where conflicts are found.
> - How objects are stored in etcd, and what a `resourceVersion` means for reads and watches.
> - How the watch cache answers most reads from memory and still gives consistent results.
> - How the server shares its capacity between clients, and how to find the client that causes overload.

This sub-part follows a request through the API server, down to the point where bytes leave for etcd. The first file covers the whole path. The other three each open one part of it: the type system, the storage layer, and the load control. It assumes the API as a client sees it, from [[04 - The Kubernetes API - Objects, Groups and Versions]], and the request steps outlined in [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]. All four files describe Kubernetes v1.38.0 and name the source paths.

## Reading order

1. [[01 - The API Server Request Path]]: what happens to a request, step by step? Which timer or limit stops it?
2. [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]: how does `apiVersion` and `kind` become a Go type and return to bytes? What must you change to add a field?
3. [[03 - Storage, Resource Versions and the Watch Cache]]: which reads come from memory, and which from etcd? What must a client do after a 410 answer?
4. [[04 - API Priority and Fairness]]: which requests run now, which wait, and which are refused? Who is overloading the server?

[[01 - The API Server Request Path]] is the frame for the other three, so read it first. After that, the order is free. [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]] explains the decoding, defaulting and conversion steps of that path. [[03 - Storage, Resource Versions and the Watch Cache]] explains its last step and all reads. [[04 - API Priority and Fairness]] explains one filter of the chain in depth. The estimate of what a list costs is easier to follow after the storage file.

On a first pass, read the request path and the storage file. Skip the API machinery file unless you work with custom resources, API versions or the Kubernetes code itself. Read the priority and fairness file when clients receive HTTP 429 answers, or before you run a large cluster.

## You are ready to move on when…

- You can name the three servers inside one `kube-apiserver` process, and say which one applies the filters.
- You can put authentication, load control, authorization, mutating admission, validation, validating admission and storage in the right order.
- You can explain the read-modify-write loop, and when a client sees a conflict in spite of it.
- You can explain why every built-in type has an internal version, and what a codec adds to a serializer.
- You can explain how the server gives a consistent read from its cache.
- You can explain why a watch can end with a 410 answer, and what a client must do then.
- You can explain what a seat is, and how priority levels and fair queuing isolate clients in different ways.

## Where this part connects

- [[Kubernetes/07 Internals/02 etcd/_landing]] is the next step down: what happens to a transaction after the API server sends it.
- [[Kubernetes/07 Internals/03 Controllers/_landing]] shows the client side of list and watch.
- [[Kubernetes/06 Security/_landing]] covers authentication, authorization and admission, which this sub-part only places in order.
- [[Kubernetes/08 Running Clusters/_landing]] covers high availability of the API server, storage migration during upgrades, and scale limits.
- [[Kubernetes/01 Foundations/_landing]] has the client's view of the same API.

**Next:** [[01 - The API Server Request Path]]
