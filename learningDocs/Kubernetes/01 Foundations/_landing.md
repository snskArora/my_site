#kubernetes #fundamentals

# Foundations

> [!abstract] What you will learn
> - Which problem Kubernetes solves, and the one idea behind it: you store a desired state, and independent control loops move the observed state towards it.
> - What a container is on Linux: an ordinary process with restrictions, started from an image.
> - Which programs make up a cluster, who talks to whom, and what keeps working when one of them is down.
> - How the Kubernetes API is built: kinds, resources, versions, `spec` and `status`, watches, and protection against lost updates.
> - How kubectl decides which cluster and namespace it talks to, and what it does on your machine and on the server.
> - How the two forms of `kubectl apply` decide what to change and what to delete, and who owns each field.
> - How namespaces, labels, selectors, annotations and owner references organise and connect objects.

This part builds the vocabulary and the mental model that the rest of the book uses. It starts with one Deployment, followed from `kubectl apply` to a container that receives traffic. Then it takes the pieces of that story one at a time: the container, the cluster, the API, the command-line client, the way changes are applied, and the metadata that ties objects together. It assumes that you are comfortable with Linux and the command line. It does not assume that you have used Kubernetes before.

## Reading order

1. [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]: what happens at every step between `kubectl apply` and a running, reachable container? At which step is a workload stuck?
2. [[02 - Containers from First Principles]]: what makes a Linux process a container? What is really inside an image?
3. [[03 - Cluster Architecture]]: what does each component do, and what does it never do? What still works when one of them is down?
4. [[04 - The Kubernetes API - Objects, Groups and Versions]]: how does a manifest become a request to a URL? How does the API stop two writers from losing each other's changes?
5. [[05 - kubectl and kubeconfig]]: which cluster will this command act on, and with which credential? Which part of the work happens on the server?
6. [[06 - Declarative Management and Server-Side Apply]]: how does an apply know which fields are yours? What does a conflict mean, and how do you hand a field to another writer?
7. [[07 - Namespaces, Labels, Annotations and Selectors]]: what does a namespace separate, and what does it not? How do labels connect objects that know nothing about each other?

Begin with [[01 - How Kubernetes Works - From kubectl apply to a Running Container]], because it defines the terms and the running example that later files reuse. [[02 - Containers from First Principles]] stands on its own and needs no Kubernetes knowledge. [[03 - Cluster Architecture]] turns the story of the first file into a map. [[04 - The Kubernetes API - Objects, Groups and Versions]] is the base for the two files after it: kubectl is a client of that API, and server-side apply is one of its operations. [[07 - Namespaces, Labels, Annotations and Selectors]] can be read at any time after the first file.

On a first pass, read the first file completely and the Summary of each of the others. You can leave these for later: the kernel details in [[02 - Containers from First Principles]], the Konnectivity service in [[03 - Cluster Architecture]], and patch formats, pruning and `managedFields` in [[06 - Declarative Management and Server-Side Apply]]. Do not skip the section on not acting on the wrong cluster in [[05 - kubectl and kubeconfig]].

## You are ready to move on when…

- You can tell the story of one Deployment, from `kubectl apply` to traffic, and name the component that acts at each step.
- You can explain why no component in that story calls the next one, and what they do instead.
- You can say which kernel feature decides what a container sees, how much it may use, and what it may do.
- You can say what stops and what continues when the API server is down.
- You can tell a kind, a resource and an object apart, and explain what `resourceVersion` and `generation` are for.
- You can find out which cluster, user and namespace a kubectl command will use before you run it.
- You can explain what client-side apply and server-side apply each remember, and why they need a memory at all.
- You can explain why a namespace is a scope and not a wall, and what can go wrong when you change a label.

## Where this part connects

- [[Kubernetes/02 Workloads/_landing]] is the natural next part. It takes the Pod and the Deployment from the first file and explains each workload kind in full.
- [[Kubernetes/03 Networking/_landing]] continues where the first file publishes a Service address and traffic starts to flow.
- [[Kubernetes/06 Security/_landing]] covers the authentication, authorization and admission steps that every request passes.
- [[Kubernetes/07 Internals/_landing]] opens the components that this part shows from the outside.
- [[Kubernetes/08 Running Clusters/_landing]] shows how the components on the map are installed and kept healthy.

**Next:** [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]
