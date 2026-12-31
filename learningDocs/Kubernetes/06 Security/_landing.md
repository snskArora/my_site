#kubernetes #security

# Security

> [!abstract] What you will learn
> - What an attacker wants from a cluster, where the trust boundaries are, and which control closes each known escalation path.
> - How a request gets an identity, and which credentials can be revoked.
> - How role-based access control decides, and which permissions are more powerful than they look.
> - How pods get their own identity, and how systems outside the cluster can trust it.
> - How admission control inspects and changes objects, with built-in plugins, webhooks and policies.
> - How to confine a container, and when to give it another kernel.
> - How to protect Secrets and container images from their source to the node.
> - How to share a cluster between teams, and how to harden each component.
> - How to get back into a cluster when the normal login is broken, without leaving a door open.

This part explains how a cluster is attacked and defended. It begins with a threat model that serves as the map. It then follows a request through authentication, authorization and admission, moves on to the pod and the kernel below it, then to secrets and images, and ends with tenancy, hardening and emergency access for the whole cluster. It is written for defenders: it explains mechanisms and controls and leaves out attack steps. It assumes [[Kubernetes/01 Foundations/_landing]], above all containers and the API, and the pod from [[Kubernetes/02 Workloads/_landing]].

## Reading order

1. [[01 - The Kubernetes Threat Model and Attack Paths]]: what is worth protecting, and which boundaries are strong or weak? What can a compromised node still do?
2. [[02 - Authentication]]: who is calling, and how does the API server know? Which credentials can you take back, and how fast?
3. [[03 - Authorization and RBAC]]: why was this request allowed or refused? Which permissions imply more than they say?
4. [[04 - Service Accounts and Workload Identity]]: how does a pod get its token, and how long is the token valid? How can an outside system trust it?
5. [[05 - Admission Control, Webhooks and CEL Policies]]: what may change or refuse an object before it is stored? How does a webhook take a cluster down?
6. [[06 - Pod Security - Security Contexts and Pod Security Standards]]: what does each `securityContext` field change? What do the Baseline and Restricted standards check, and what do they not check?
7. [[07 - Sandboxing and Runtime Security]]: which kernel mechanism refuses which action? When is a separate kernel worth its cost?
8. [[08 - Secrets Management and Encryption at Rest]]: who can read a Secret, and which control stops which reader? How do you rotate a key without losing a read?
9. [[09 - Image and Supply Chain Security]]: who built this image, and is it the one you tested? Where should you enforce that?
10. [[10 - Policy Engines - Kyverno and Gatekeeper]]: what does an engine add to the built-in policies? What happens when its pods are down?
11. [[11 - Multi-Tenancy]]: which controls turn a namespace into a boundary? When are namespaces no longer enough?
12. [[12 - Cluster Hardening and Benchmarks]]: what is open by default, and what does kubeadm close? What does a benchmark result prove?
13. [[13 - Break-Glass and Emergency Access]]: which credential still works when the login, a webhook or a policy fails? How do you keep it safe until then?

Start with [[01 - The Kubernetes Threat Model and Attack Paths]], because it names each control and links to the file that explains it. The next four files follow the order in which the API server handles a write: [[02 - Authentication]], then [[03 - Authorization and RBAC]], and then [[05 - Admission Control, Webhooks and CEL Policies]], with [[04 - Service Accounts and Workload Identity]] as the special case of identity for pods. [[06 - Pod Security - Security Contexts and Pod Security Standards]] needs some admission knowledge, and [[07 - Sandboxing and Runtime Security]] goes deeper into the same kernel controls. [[10 - Policy Engines - Kyverno and Gatekeeper]] builds directly on the admission file. [[11 - Multi-Tenancy]] and [[12 - Cluster Hardening and Benchmarks]] combine the controls of all the other files, so they come late. [[13 - Break-Glass and Emergency Access]] is the last one, because it needs to know everything that can lock you out.

On a first pass, read [[01 - The Kubernetes Threat Model and Attack Paths]], [[03 - Authorization and RBAC]], [[04 - Service Accounts and Workload Identity]] and [[06 - Pod Security - Security Contexts and Pod Security Standards]]. If you operate the cluster, add [[02 - Authentication]], [[12 - Cluster Hardening and Benchmarks]] and [[13 - Break-Glass and Emergency Access]], and read the last one before you need it. You can skip [[07 - Sandboxing and Runtime Security]] until you write kernel profiles or run untrusted code, [[10 - Policy Engines - Kyverno and Gatekeeper]] until the built-in policies are not enough, and [[11 - Multi-Tenancy]] until several teams share a cluster.

## You are ready to move on when…

- You can explain why permission to create a Pod is a powerful permission.
- You can name the ways into a cluster that do not pass through the API server's checks.
- You can explain why most credentials cannot be revoked one by one, and what protects you instead.
- You can explain why role-based access control has no deny rule, and why the binding and not the role decides the scope.
- You can say what happens to a pod's token when the pod is deleted, and why an outside verifier does not notice.
- You can describe what happens to writes when a webhook is down, for both values of `failurePolicy`.
- You can explain why a Deployment that breaks a pod security standard is stored, and where the error appears.
- You can say what encryption at rest protects against, and what it does nothing against.
- You can explain why you should verify a digest and then run that same digest.
- You can say what a namespace with all controls isolates, and what its tenants still share.
- You can say which of your credentials still works when the identity provider is down, and who can use it.

## Where this part connects

- [[Kubernetes/02 Workloads/_landing]] explains how Secrets and configuration reach a container.
- [[Kubernetes/03 Networking/_landing]] covers network policies and the certificates of a service mesh.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] covers taints and priorities, which dedicated nodes and tenants rely on.
- [[Kubernetes/07 Internals/01 API Server/_landing]] shows where authentication, authorization and admission sit in the request path.
- [[Kubernetes/07 Internals/02 etcd/_landing]] covers the database that encryption at rest protects.
- [[Kubernetes/08 Running Clusters/_landing]] covers cluster certificates, node setup and upgrades.

**Next:** [[01 - The Kubernetes Threat Model and Attack Paths]]
