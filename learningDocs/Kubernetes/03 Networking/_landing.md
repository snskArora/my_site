#kubernetes #networking

# Networking

> [!abstract] What you will learn
> - What the Kubernetes network model promises, and how a network plugin gives each pod its address.
> - The path of a packet between two pods, on one node and between nodes, and what an overlay or an eBPF data path (small programs inside the kernel) changes.
> - How Flannel, Calico and Cilium are built, how they fail, and how to choose between them.
> - How a Service gets its address and its list of endpoints, and how kube-proxy turns both into kernel rules.
> - How traffic enters the cluster: load balancers in a cloud and on your own hardware, Ingress, and the Gateway API.
> - How DNS (the Domain Name System) works inside a cluster, what a short name costs in queries, and how lookups fail.
> - What a NetworkPolicy means exactly, who enforces it, and what it cannot express.
> - What a service mesh adds, what it costs, and when you do not need one.

This part follows traffic. It starts with the pod network at the bottom, moves up to Services and names, then to the ways into the cluster from outside, and ends with the controls on who may talk to whom. It assumes the pod, the Deployment and readiness from [[Kubernetes/02 Workloads/_landing]], and labels and selectors from [[Kubernetes/01 Foundations/_landing]]. General networking, such as routing, address translation, tunnels, DNS and TLS (Transport Layer Security, the encryption under HTTPS), is explained in the separate series at [[Networking/_landing]]. The files here link to it instead of repeating it.

## Reading order

1. [[01 - The Network Model and CNI]]: what does Kubernetes promise about pod addresses? Who builds the pod network, and in which steps?
2. [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]: which way does a packet take between two pods? Which hop lost it?
3. [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]: which processes and which state does each plugin have? Which choices are hard to change later?
4. [[04 - Services and EndpointSlices]]: how does a selector become a list of addresses? Why does a Service have no working backend?
5. [[05 - kube-proxy and the Service Data Plane]]: how does a packet to a virtual address reach a pod? When does the client's source address survive?
6. [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]: who fulfils a Service of type `LoadBalancer`? What happens to open connections when a node leaves?
7. [[07 - Cluster DNS and Service Discovery]]: which names exist, and what is in a pod's `/etc/resolv.conf`? Why are lookups slow, or wrong?
8. [[08 - Ingress]]: how do hosts and paths select a backend? What do the frozen API and the retired ingress-nginx controller mean for you?
9. [[09 - The Gateway API]]: how does a route attach to a gateway, and which rule gets the request? How do you move from Ingress?
10. [[10 - Network Policies]]: is this connection allowed? What does the API leave undefined?
11. [[11 - Service Mesh]]: where can the proxy run, and what does that change? What does an encrypted connection prove, and what not?

There are three chains. The first is the pod network: [[01 - The Network Model and CNI]], then [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]], then [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]. The second is the Service: [[04 - Services and EndpointSlices]] gives the API side, [[05 - kube-proxy and the Service Data Plane]] the kernel side, and [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] the way in from outside. The third is HTTP routing: [[09 - The Gateway API]] is the successor of [[08 - Ingress]]. [[07 - Cluster DNS and Service Discovery]] needs only the Services file. [[10 - Network Policies]] needs the network model, and becomes clearer after the kube-proxy file. [[11 - Service Mesh]] builds on almost everything before it. Before the kube-proxy file, read [[15 - NAT, Firewalls and Middleboxes]] if address translation and connection tracking are new to you.

On a first pass, read [[01 - The Network Model and CNI]], [[04 - Services and EndpointSlices]], [[07 - Cluster DNS and Service Discovery]], [[10 - Network Policies]], and the file for the entry API that you use, Ingress or the Gateway API. Leave the data paths, the plugin internals and the kube-proxy chains until you choose a plugin or have to debug one. You can skip [[11 - Service Mesh]] until somebody proposes a mesh.

## You are ready to move on when…

- You can state what the network model promises, and name the component that runs the network plugin.
- You can calculate the pod MTU (the largest packet a pod may send) for an overlay, and say what happens when it is wrong.
- You can explain why a Service that was applied without errors can still have no usable backend, and where to look.
- You can explain what the kernel's connection tracking remembers, and why changed rules affect only new connections.
- You can say when the client's source address is lost, and which traffic policy keeps it.
- You can count the DNS queries that one short name causes, and name a way to reduce them.
- You can explain why attaching a route to a Gateway needs both sides to agree.
- You can evaluate a set of network policies by hand, and explain why no policy can deny what another one allows.
- You can say which jobs of a service mesh you need, and which of them you can do without one.

## Where this part connects

- [[Kubernetes/02 Workloads/_landing]] explains the readiness and termination behaviour that decides when a pod receives traffic.
- [[Kubernetes/06 Security/_landing]] places network policy, admission control and workload identity in one threat model.
- [[Kubernetes/07 Internals/03 Controllers/_landing]] covers the built-in controllers and the cloud controller manager, which write EndpointSlices and load balancer status.
- [[Kubernetes/07 Internals/04 Nodes/_landing]] shows where in a pod's start the runtime calls the network plugin.
- [[Kubernetes/08 Running Clusters/_landing]] covers node kernel settings, address planning, and upgrades that a plugin or mesh can hold back.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] has the procedure for finding the hop where a packet stops.
- [[Networking/_landing]] has the packet-level background.

**Next:** [[01 - The Network Model and CNI]]
