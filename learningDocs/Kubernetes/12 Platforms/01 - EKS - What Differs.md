#kubernetes #platforms

# EKS - What Differs

> [!abstract] What you will learn
> - Which Kubernetes versions Amazon EKS offers, how long each is supported, and what a late upgrade costs.
> - What AWS runs for you, what it hides, and the short list of control plane settings you can change.
> - How an IAM identity becomes a Kubernetes username and groups, and why two authorization systems answer every request.
> - How a pod gets AWS credentials with IRSA and with EKS Pod Identity, step by step, and which to choose.
> - What each node option takes over: managed node groups, self-managed nodes, Karpenter, Auto Mode, Fargate.
> - Why pods use up VPC addresses, how to calculate pods per node, and what prefix delegation does and does not solve.
> - How load balancers, storage, autoscaling, upgrades and add-ons differ from what this book has described so far.

## Summary

Amazon EKS (Elastic Kubernetes Service) runs upstream Kubernetes. Your manifests, the API and the controllers behave as described in the rest of this book. What differs is **who runs the parts, how you log in, and what the parts are plugged into**.

- **The control plane is a service, not a set of machines.** AWS runs the API servers and etcd in its own network. You reach them through one endpoint. You get no etcd access and no free choice of flags.
- **Identity comes from AWS IAM.** IAM (Identity and Access Management) is the AWS system of users, roles and policies. People, nodes and pods all start from it.
- **The network is the VPC.** A VPC (Virtual Private Cloud) is your private network in AWS. By default every pod gets a real address from it. That makes routing simple and addresses scarce.
- **You still own a lot.** Nodes, add-ons, network policies, storage classes, upgrades of everything except the control plane, and access rules remain yours unless you choose EKS Auto Mode.

| Part of this book | Same as upstream | Different on EKS |
|---|---|---|
| Workloads | All built-in kinds | On Fargate: no DaemonSets, no privileged pods, one pod per node |
| Networking | Services, NetworkPolicy, Gateway API objects | Pod addresses from the VPC, policy enforcement must be switched on, AWS load balancers |
| Storage | Claims, classes, CSI | The EBS driver must be installed, and new clusters have no default StorageClass |
| Scheduling | The default scheduler | One scoring setting is adjustable, no custom scheduler configuration |
| Security | RBAC, Pod Security admission | IAM authentication, access policies beside RBAC, encryption of all API data by default |
| Control plane | API semantics | No flags, no etcd, no control plane nodes in `kubectl get nodes` |
| Running clusters | Version skew policy | 14 + 12 months of support, rollback within 7 days, add-ons with their own lifecycle |

> [!info] How to read the facts in this file
> Everything about AWS was read on **2026-12-28**, and the version pages again on 2026-12-29. The main source is the Amazon EKS User Guide, in its public source repository at the commit of 2026-12-27, together with the EKS Best Practices Guide (commit of 2026-11-04). Software versions are the latest release tags on that day: VPC CNI v1.23.4, AWS Load Balancer Controller v3.8.0, EBS CSI driver v1.70.0, EFS CSI driver v4.0.1, Karpenter v1.16.0. Clouds change quickly, so check anything with a number or a date in it.

## Versions and support

### EKS is behind upstream

This book describes Kubernetes v1.38, released on 2026-12-16. **EKS does not offer 1.38 yet.** The newest version is 1.37, and the release calendar names no date for 1.38. The last three versions arrived on EKS 41, 41 and 36 days after the upstream release (my calculation from the table).

| Version | Upstream release | On EKS since | Standard support ends | Extended support ends | State on 2026-12-28 |
|---|---|---|---|---|---|
| 1.37 | 2026-08-26 | 2026-10-01 | 2027-12-01 | 2028-12-01 | Standard |
| 1.36 | 2026-04-22 | 2026-06-02 | 2027-08-02 | 2028-08-02 | Standard |
| 1.35 | 2025-12-17 | 2026-01-27 | 2027-03-27 | 2028-03-27 | Standard |
| 1.34 | 2025-08-27 | 2025-10-02 | 2026-12-02 | 2027-12-02 | Extended |
| 1.33 | 2025-04-23 | 2025-05-29 | 2026-07-29 | 2027-07-29 | Extended |
| 1.32 | 2024-12-11 | 2025-01-23 | 2026-03-23 | 2027-03-23 | Extended |

So when a file in this book says "new in 1.38", an EKS cluster does not have it. For features that changed between 1.37 and 1.38, see [[06 - Upgrades, Version Skew and API Deprecations]].

EKS supports all stable features of the Kubernetes API. New beta APIs are off by default, as upstream. **Alpha features are not supported**, and you have no way to set a feature gate on the control plane.

### Standard and extended support

A version gets **14 months of standard support** from its release on EKS, then **12 months of extended support**. That is 26 months, well beyond the upstream project's own window.

| | Standard | Extended |
|---|---|---|
| Fee per cluster and hour | 0.10 USD | 0.60 USD (0.10 + 0.50) |
| Fee for 730 hours | 73 USD | 438 USD |
| You get | Patches for the control plane, add-ons and node images | The same, for the three networking add-ons and the AWS images too |

What happens at the end of standard support depends on the cluster's **upgrade policy**, the field `upgradePolicy.supportType`:

- `EXTENDED`: the cluster stays on its version and the fee goes up.
- `STANDARD`: AWS upgrades the control plane to the next version automatically.

At the end of *extended* support AWS upgrades the control plane in any case. It announces no exact time and sends no notice right before. Only the control plane moves. Your managed and self-managed nodes and your add-ons stay where they were.

> [!warning] Set the upgrade policy yourself
> The policy decides between a surprise bill and a surprise upgrade. The default depends on the tool: the guide says that a cluster made in the console has extended support disabled, and one made in any other way has it enabled. Once a cluster is *in* extended support, you cannot switch it off. You can only upgrade.

### Platform versions

Between Kubernetes versions, AWS ships **platform versions**, named `eks.1`, `eks.2` and so on for each minor version. A platform version stands for the Kubernetes patch version, the enabled API server flags and AWS's own fixes. On this date the newest for 1.37 is `eks.9` with Kubernetes 1.37.1.

AWS moves all clusters to the newest platform version by itself. You can neither choose nor delay it. The consequence for you: API servers are replaced from time to time without you doing anything. Clients must reconnect, and must look up the endpoint's name again when they do.

If a cluster falls more than two platform versions behind, AWS probably *could not* update it. The guide lists the usual causes: the cluster's IAM role, a subnet or a security group was deleted, or a subnet has too few free addresses. Such a cluster will fail its next upgrade for the same reason.

## The control plane

### What AWS runs

Each cluster has its own control plane, not shared with other clusters. It consists of at least two API server instances and three etcd instances across three Availability Zones. (An Availability Zone is a separate group of data centres within a region.) The scheduler and the controller manager run on the API server instances. [[05 - High Availability Control Planes]] explains what this layout survives.

The control plane lives in a VPC that belongs to AWS. To reach *your* VPC, EKS places **2 to 4 network interfaces** into the subnets you name when you create the cluster. AWS calls a virtual network interface an ENI (elastic network interface). Everything that the API server must reach in your network goes through these: the kubelet on port 10250 for `kubectl logs` and `exec`, admission webhooks, and aggregated API servers.

```mermaid
flowchart LR
  subgraph A["VPC owned by AWS"]
    LB["Network Load Balancer"] --> API["API servers (2 or more)"]
    API --> ETCD["etcd (3)"]
  end
  subgraph B["Your VPC"]
    ENI["2 to 4 network interfaces of EKS"]
    N["Nodes and pods"]
  end
  U["kubectl outside"] -->|"public endpoint, 443"| LB
  N -->|"private endpoint, 443"| ENI
  ENI --> API
  API -->|"kubelet 10250, webhooks"| ENI
  ENI --> N
```

Three practical rules follow.

- **Those subnets need free addresses.** At least 6 each, and AWS recommends 16. An upgrade or a change of the logging settings needs up to five. A full subnet blocks both.
- **The security group must allow the way back.** A security group is a stateful firewall attached to a network interface. EKS creates a *cluster security group* that allows all traffic between its members, and attaches it to its own interfaces and to managed nodes. If you replace it with narrow rules, a webhook on port 9443 of a pod is easily forgotten.
- **You never see the control plane as nodes.** There are no control plane nodes, no static pods for `kube-apiserver` in `kube-system`, and no kubeadm.

### What you cannot do

| Upstream task | On EKS |
|---|---|
| Read, back up or restore etcd | No access is offered. AWS backs up clusters for its own recovery. Your options are API-level backups: AWS Backup for EKS, or Velero ([[07 - Backup, Restore and Disaster Recovery]]) |
| Set API server, scheduler or controller manager flags | Only the parameters in the next table |
| Turn feature gates on or off | Not offered for the control plane. On your own nodes you can set kubelet gates |
| Change the list of admission plugins | Fixed for each version. Use webhooks or CEL policies ([[05 - Admission Control, Webhooks and CEL Policies]]) |
| Provide an audit policy | No setting is offered. You can only turn the audit log on |
| Sign client certificates for users | The certificates page says "Client certificate signing is not supported". For serving certificates, use the signer `beta.eks.amazonaws.com/app-serving` |
| Run your own scheduler *profile* in the built-in scheduler | Not possible. You can run a second scheduler as a normal workload |
| Configure encryption at rest | Already on for all API data since 1.28, with a key owned by AWS or by you |

**The parameters you may set.** The feature is called *advanced Kubernetes control plane configuration* and works for version 1.31 and later:

| Parameter | Allowed values | Default | Condition |
|---|---|---|---|
| Scheduler `nodeResourcesFit.scoringStrategy` | `LeastAllocated`, `MostAllocated`, with weights | `LeastAllocated` | |
| `horizontalPodAutoscalerSyncPeriod` | `10s` to `15s` | `15s` | Provisioned control plane |
| `terminatedPodGcThreshold` | 10000 to 12500 | 12500 | Provisioned control plane |
| API server `eventTtl` | `10m` to `60m` | `60m` | |
| API server `serviceNodePortRange` | Ports 10260 to 32767 | 30000 to 32767 | |

`MostAllocated` is worth knowing, because it packs pods tightly without a second scheduler ([[02 - Scheduler Plugins One by One]]). A change takes several minutes, because the control plane is replaced in a rolling update.

**The admission plugins.** AWS publishes the list for each version. Compared with the upstream defaults of v1.38 ([[05 - Admission Control, Webhooks and CEL Policies]]), the list for 1.37 has four additions (my comparison):

- `NodeRestriction`, which upstream leaves off and which limits what a kubelet can change.
- `ExtendedResourceToleration`, which adds tolerations for extended resources such as GPUs automatically.
- `ObjectCount` and `DenyExemptAPF`, which do not exist in the upstream source. The page does not describe them.

`AlwaysPullImages`, `EventRateLimit` and `OwnerReferencesPermissionEnforcement` are not on the list, so designs that rely on them need another way.

> [!question] Verify against current documentation
> AWS does not publish the full set of flags, for example the node monitor grace period. If you enable the `api` log when you create a cluster, its first lines contain the API server's flags. AWS states that clusters with the same platform version have the same flags. Timings elsewhere in this book are upstream defaults, so measure them on EKS before you build on them.

**Encryption.** All API data, not only Secrets, is encrypted before it reaches etcd, with KMS v2 ([[08 - Secrets Management and Encryption at Rest]]). KMS is AWS's key management service. If you bring your own key, protect it well. With a *disabled* key the cluster degrades, and AWS strongly recommends enabling it again within 30 days. With a *deleted* key the cluster is lost for good.

### Standard and provisioned capacity

By default AWS scales the control plane with the load ("Standard mode"). For very large or bursty clusters you can reserve a size.

| | Standard | XL | 2XL | 4XL | 8XL |
|---|---|---|---|---|---|
| API concurrency (seats, 1.34 and later) | Scales | 2,000 | 4,000 | 8,000 | 16,000 |
| Scheduling rate (pods per second) | Scales | 167 | 283 | 400 | 400 |
| etcd database limit (1.34 and later) | 8 GB | 16 GB | 16 GB | 24 GB | 24 GB |
| Uptime commitment | 99.95% | 99.99% | 99.99% | 99.99% | 99.99% |
| Extra fee per hour | none | 1.65 USD | 3.40 USD | 6.90 USD | 13.90 USD |

*Seats* are the unit of [[04 - API Priority and Fairness]]. The etcd limit is real: if the data in use exceeds it, the cluster becomes read-only, as [[02 - etcd for Kubernetes - Data, Sizing and Operations]] describes. You cannot defragment or compact by hand here. You can only delete objects or move to a larger tier.

### Reaching the endpoint

| Public access | Private access | Effect |
|---|---|---|
| On | Off | **Default.** The API is reachable from the internet. Traffic from nodes leaves the VPC, but stays in Amazon's network |
| On | On | Nodes use the private way. Outside clients use the public one |
| Off | On | Only from the VPC or a connected network |

"Reachable" is not "open": every request still needs valid credentials. You can restrict the public endpoint to a list of at most 40 address ranges. If you do, also enable private access, or your nodes may lock themselves out, because they arrive from the address of a NAT gateway.

Private access works through DNS. EKS adds a private zone to your VPC, so the same name resolves to the EKS interfaces inside and to the public load balancer outside. For that, the VPC needs `enableDnsHostnames` and `enableDnsSupport`, and `AmazonProvidedDNS` in its DHCP options.

**The other direction.** By default AWS also manages the way from the control plane to webhooks and identity providers outside. With `controlPlaneEgressMode: CUSTOMER_ROUTED` this traffic goes through your subnets and your firewalls instead. Consider it well: **this switch cannot be undone**, and a missing route then breaks admission webhooks.

## Logging in: IAM authentication

### How an AWS identity becomes a Kubernetes user

Upstream Kubernetes lets you choose an authentication method ([[02 - Authentication]]). EKS has chosen one that you cannot turn off: IAM. An *IAM principal* is an IAM user or role. AWS recommends roles, because their credentials are short-lived.

```mermaid
sequenceDiagram
  participant K as kubectl
  participant C as aws eks get-token
  participant A as API server
  participant W as IAM authenticator (control plane)
  participant S as AWS STS
  K->>C: run the credential plugin
  C->>C: sign a GetCallerIdentity request, do not send it
  C-->>K: token "k8s-aws-v1." plus the signed URL
  K->>A: request with the bearer token
  A->>W: TokenReview (webhook token authentication)
  W->>S: send the signed request
  S-->>W: account, ARN and user ID of the caller
  W->>W: look up the access entry or aws-auth
  W-->>A: username and groups
  A->>A: authorize the request
```

STS (Security Token Service) is the AWS service that hands out temporary credentials and can tell who a caller is. The trick is that the token *is* a signed request to STS. The authenticator sends it on and learns from AWS itself who signed it. No password reaches Kubernetes, and an ARN (Amazon Resource Name, the unique name of an AWS object) comes back. The token is valid for 15 minutes (`kubernetes-sigs/aws-iam-authenticator` at v0.7.25). The client plugin fetches a new one in time.

`aws eks update-kubeconfig` writes the kubeconfig entry with this plugin. The mechanism behind it is explained in [[05 - kubectl and kubeconfig]].

Two other ways remain. You can add your own OIDC provider for people, and service account tokens work as everywhere.

### Access entries

An **access entry** is a record *in the EKS API*, not in the cluster. It connects one IAM principal with Kubernetes permissions. There are two ways to give permissions, and you can combine them:

1. **Kubernetes groups.** The entry names groups, and you bind those groups with RBAC ([[03 - Authorization and RBAC]]).
2. **Access policies.** The entry is associated with a set of permissions maintained by AWS, for the whole cluster or for listed namespaces. Names may contain wildcards, such as `dev-*`.

| Access policy | Compare with |
|---|---|
| `AmazonEKSClusterAdminPolicy` | `cluster-admin` |
| `AmazonEKSAdminPolicy` | `admin` |
| `AmazonEKSEditPolicy` | `edit` |
| `AmazonEKSViewPolicy` | `view` |

The guide calls the permissions "similar" to the upstream roles. Its access policy page lists the exact rules, and more policies. Be careful with `AmazonEKSAdminViewPolicy`: unlike `AmazonEKSViewPolicy`, it can read all Secrets.

```bash
aws eks create-access-entry --cluster-name my-cluster \
  --principal-arn arn:aws:iam::111122223333:role/shop-developers \
  --kubernetes-groups shop-devs

aws eks associate-access-policy --cluster-name my-cluster \
  --principal-arn arn:aws:iam::111122223333:role/shop-developers \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSViewPolicy \
  --access-scope type=namespace,namespaces=shop
```

The first command only names a group. A binding must exist in the cluster, and EKS does not check that it does:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: shop-devs-edit
  namespace: shop
subjects:
  - kind: Group
    name: shop-devs
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: edit
  apiGroup: rbac.authorization.k8s.io
```

**Which username appears in the audit log?** Unless you set one, EKS generates it:

| Principal | Entry type | Generated username |
|---|---|---|
| IAM user | `STANDARD` | The user's ARN |
| IAM role | `STANDARD` | `arn:aws:sts::111122223333:assumed-role/shop-developers/{{SessionName}}` |
| Node role | `EC2_LINUX`, `EC2_WINDOWS` | `system:node:{{EC2PrivateDNSName}}` |
| Node role | `EC2` (Auto Mode, or instance ID as node name) | `system:node:{{SessionName}}` |
| Fargate role | `FARGATE_LINUX` | `system:node:{{SessionName}}` |

Keep the session name. Without it, everyone who uses the role looks the same in the audit log.

### Two authorization systems at once

A request is allowed if **either** RBAC or an access policy allows it. That is easy to live with until you look for the source of a permission. Know these effects:

- `kubectl auth can-i --list` shows RBAC permissions only. Access policies are missing from the list.
- With `--as` or `--as-group` (impersonation), access policies no longer count. Only RBAC for the impersonated name applies. So you cannot test an access policy with `--as`.
- RBAC's escalation check looks at RBAC permissions only. Someone with `AmazonEKSAdminPolicy` alone cannot create a Role with those same permissions, although `can-i create roles` says yes. `AmazonEKSClusterAdminPolicy` avoids this, because it contains `escalate` and `bind`.
- Usernames and groups must not begin with `system:`, `eks:`, `aws:`, `amazon:` or `iam:`. So an access entry cannot put anyone into `system:masters`. Use the cluster admin policy instead.
- An entry remembers the *internal ID* of the principal. Delete an IAM role and create it again with the same name, and the entry no longer works. Create the entry again too.

### The older way: the aws-auth ConfigMap

Before access entries, the mapping lived in the ConfigMap `aws-auth` in `kube-system`. AWS now calls it **deprecated**. Its weakness is where it lives: whoever can write ConfigMaps in `kube-system` can make anyone an administrator, and one formatting mistake can lock everybody out. Access entries are repaired from outside, through the EKS API.

The **authentication mode** decides which of the two sources counts:

| Mode | Sources |
|---|---|
| `CONFIG_MAP` | `aws-auth` only |
| `API_AND_CONFIG_MAP` | Both. For the same principal, the access entry wins |
| `API` | Access entries only |

You can only move down this table, never back up. Auto Mode and hybrid nodes need access entries.

> [!warning] The API still defaults to the old mode
> A cluster created through the EKS API, an SDK or CloudFormation gets `CONFIG_MAP` if you say nothing. The console uses `API_AND_CONFIG_MAP`. Set `API` yourself for new clusters.

**Migrating.**

1. Switch to `API_AND_CONFIG_MAP`. EKS creates an entry for the cluster creator, and for nothing else that you added.
2. Create an access entry for each mapping of yours. `system:masters` becomes `AmazonEKSClusterAdminPolicy`. Roles of self-managed nodes get the type `EC2_LINUX` or `EC2_WINDOWS`.
3. Check that entries exist for the roles of managed node groups and Fargate profiles, before you touch their lines.
4. Remove the lines from the ConfigMap, and watch nodes and pipelines for a while.
5. Switch to `API`.

If a node role has neither an entry nor a line, its nodes become `NotReady`, and new ones cannot join.

### The cluster creator

The principal that creates the cluster becomes administrator by default (`bootstrapClusterCreatorAdminPermissions` is `true`). In the old mode this right is visible nowhere, and it cannot be removed. With access entries it is a normal entry that you can see and delete. The creator is often a pipeline role, so decide whether it should keep this power. You can set the value to `false` at creation. Then add at least one other entry, or nobody gets in.

### Anonymous access

Since version 1.32, EKS allows anonymous requests only to `/healthz`, `/livez` and `/readyz`. Everything else gets a 401, whatever RBAC says.

## AWS permissions for pods

A pod that reads from S3 or a database needs AWS credentials. There are three sources, and only two are good.

- **The node's role.** Every EC2 instance (a virtual machine in AWS) can fetch credentials of its own role from the *instance metadata service*, IMDS. If pods can reach IMDS, every pod on the node has the node's rights. Close this way (below).
- **IRSA**, IAM roles for service accounts. The older way, built on OIDC.
- **EKS Pod Identity.** The newer way, built on an agent on each node.

Both good ways begin with a projected service account token ([[04 - Service Accounts and Workload Identity]]). They differ in who exchanges it for AWS credentials.

### IRSA, step by step

**Set up once per cluster:** register the cluster's OIDC issuer URL as an identity provider in IAM. **Once per role:** write a trust policy that names this provider. **Once per workload:** annotate the ServiceAccount.

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: web
  namespace: shop
  annotations:
    eks.amazonaws.com/role-arn: arn:aws:iam::111122223333:role/shop-web
```

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Federated": "arn:aws:iam::111122223333:oidc-provider/oidc.eks.us-west-2.amazonaws.com/id/EXAMPLE"
    },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "oidc.eks.us-west-2.amazonaws.com/id/EXAMPLE:aud": "sts.amazonaws.com",
        "oidc.eks.us-west-2.amazonaws.com/id/EXAMPLE:sub": "system:serviceaccount:shop:web"
      }
    }
  }]
}
```

What happens when a pod starts:

1. A pod with this ServiceAccount is created. A mutating webhook that EKS runs sees the annotation.
2. The webhook adds a projected token volume with audience `sts.amazonaws.com`, and the variables `AWS_ROLE_ARN` and `AWS_WEB_IDENTITY_TOKEN_FILE`.
3. The kubelet requests the token and writes it to the file. It renews it when 80% of its lifetime or 24 hours have passed.
4. The AWS SDK in the container finds the variables and calls `AssumeRoleWithWebIdentity` at STS with the token.
5. STS checks the signature against the issuer's public keys, then compares `aud` and `sub` with the trust policy.
6. STS returns temporary credentials. The SDK signs its requests with them.

> [!warning] Always write the `sub` condition
> It is what ties the role to one ServiceAccount. A trust policy that checks only `aud` accepts every ServiceAccount of the cluster.

### EKS Pod Identity, step by step

**Set up once per cluster:** install the add-on *EKS Pod Identity Agent*, a DaemonSet. On Auto Mode it is built in. **Once per role:** a trust policy that names a fixed AWS service. **Once per workload:** an *association* in the EKS API.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "pods.eks.amazonaws.com" },
    "Action": ["sts:AssumeRole", "sts:TagSession"]
  }]
}
```

```bash
aws eks create-pod-identity-association --cluster-name my-cluster \
  --namespace shop --service-account web \
  --role-arn arn:aws:iam::111122223333:role/shop-web
```

What happens when a pod starts:

1. A pod is created with a ServiceAccount that has an association. No annotation is needed.
2. EKS adds a projected token volume with audience `pods.eks.amazonaws.com` and a lifetime of 24 hours. It also sets `AWS_CONTAINER_CREDENTIALS_FULL_URI` to `http://169.254.170.23/v1/credentials`, and `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` to the token's path.
3. The AWS SDK calls this address with the token. It belongs to the agent on the same node, which listens on the host network.
4. The agent calls `AssumeRoleForPodIdentity` at the EKS Auth API, with the token and *with the node role's permission* to do so.
5. EKS Auth validates the token, finds the association and assumes the role. It adds session tags such as `kubernetes-namespace`, `kubernetes-service-account` and `eks-cluster-name`.
6. The agent hands the credentials to the SDK and caches them.

```mermaid
flowchart LR
  subgraph I["IRSA"]
    P1["SDK in the pod"] -->|"token, role ARN"| STS["AWS STS"]
    STS -->|"public keys"| O["OIDC issuer of the cluster"]
  end
  subgraph Q["Pod Identity"]
    P2["SDK in the pod"] -->|"token"| AG["Agent on the node"]
    AG -->|"AssumeRoleForPodIdentity"| EA["EKS Auth API"]
    EA -->|"association lookup"| AS["Associations in EKS"]
  end
```

### Which one to choose

AWS recommends Pod Identity "whenever possible".

| | IRSA | EKS Pod Identity |
|---|---|---|
| New cluster uses an old role | Every trust policy must be extended | Nothing changes in IAM |
| Scale limits | 100 OIDC providers per account by default. About 4 trust relationships per policy, 8 with a raised limit | 5,000 associations per cluster |
| One role for many workloads | All get the same rights | Session tags allow rules such as "only objects tagged with your namespace" |
| Calls to STS | From each SDK | None from the pod |
| Works on | EC2, Fargate, Windows, other clusters outside EKS | Linux EC2 nodes. The hybrid nodes page lists it as supported too |
| Role in another account | Trust policy there names the provider | The association takes a second, *target* role |
| Mapping visible in Git with the workload | Yes, as an annotation | No, it is an AWS resource |

So use Pod Identity on Linux nodes, and IRSA on Fargate, on Windows and wherever a cluster is not EKS. Three traps with Pod Identity:

- **The credential chain.** SDKs take the *first* source they find. Old credentials in environment variables win over a new association. The same order makes a migration safe: create the association first, then remove the old source.
- **Cached credentials.** The agent keeps them for 6 hours, or for 59 minutes with a target role. A changed association reaches running pods only after that. Recreate the pods if you cannot wait.
- **Proxies and firewalls.** Add `169.254.170.23` to `NO_PROXY`. With security groups for pods you need the enforcing mode `standard`.

### Closing the metadata service

IMDS answers with a *hop limit*: how many network hops the reply may travel. With a limit of 1, it reaches the host but not a normal pod, which is one hop further. Karpenter's default and Auto Mode use 1. For managed node groups, AWS's own pages contradict each other, so set it explicitly in a launch template (the contradictions are listed under Debugging).

Pods with `hostNetwork: true` always reach IMDS. A policy that forbids host networking is therefore part of this control ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).

### Service account tokens live 90 days, not a year

Upstream extends some service account tokens to one year, to help old clients. On EKS the extended lifetime is **90 days**. A client that reads its token once and never again gets 401 answers after 90 days. The audit log warns you before, with the annotation `authentication.k8s.io/stale-token`.

## Nodes

### The options and who does what

| | Managed node group | Self-managed | Karpenter | Auto Mode | Fargate |
|---|---|---|---|---|---|
| Machines are in | Your account, in an Auto Scaling group | Your account | Your account | Your account, but owned by EKS | AWS |
| Who creates nodes | EKS, up to the size you set | You | Karpenter, per pending pod | AWS, per pending pod | AWS, one per pod |
| Who patches the OS | AWS builds the image, **you** start the rollout | You | You choose the image, drift rolls it out | AWS | AWS |
| SSH or own image | Yes | Yes | Yes | No | No |
| DaemonSets | Yes | Yes | Yes | Yes | **No** |
| Own CNI plugin | With a custom image | Yes | Yes | No | No |
| Extra cost | None | None | None | A fee on top of each instance | Price per pod |

All types can live in one cluster. A sixth type, **hybrid nodes**, joins machines in your own data centre to an EKS control plane.

**Managed node groups.** EKS creates an Auto Scaling group (an AWS object that keeps a number of equal machines running) and handles draining. Know its limits:

- *An update respects PodDisruptionBudgets.* If a pod does not leave within 15 minutes, the update fails with `PodEvictionFailure`. With the force option it deletes the pods.
- *Making the group smaller does not.* The guide states that lowering `desiredSize` terminates nodes without honouring budgets. The same holds for rebalancing between zones. Drain first if it matters ([[10 - Disruptions, Eviction and Graceful Shutdown]]).
- *Nothing updates by itself.* AWS publishes patched images, and the group stays on the old one until you start the update.
- With volumes that belong to one zone and Cluster Autoscaler, use one group per zone.

**Self-managed nodes.** You build everything: launch template, scaling, draining, the access entry of type `EC2_LINUX`. Use them for what the others cannot do.

**Karpenter** creates machines directly, without node groups. You install and run it yourself. AWS supports it when it runs unmodified on EKS, but there is no SLA. [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]] covers the mechanism.

### EKS Auto Mode

Auto Mode extends the managed part into your nodes. AWS runs Karpenter, the load balancer controller and the EBS driver's controller in *its* infrastructure, and builds the node-side parts into the image. On an Auto Mode node you find no `aws-node`, `kube-proxy` or CoreDNS pods. CoreDNS runs as a system service on each node.

What you accept in return:

- **Nodes live at most 21 days**, then they are replaced. At that age AWS waits for no PodDisruptionBudget. Before it, budgets are respected up to the node's `terminationGracePeriod` (24 hours by default). Anything that cannot be moved within three weeks does not fit.
- **No access to the node.** No SSH, no Session Manager, no own image. The base is Bottlerocket with a read-only root filesystem and SELinux in enforcing mode.
- **No own CNI or network policy engine**, and none of the VPC CNI's warm pool settings.
- **At most 110 pods per node.**
- **Different API groups and drivers.** Node details are in the kind `NodeClass` of `eks.amazonaws.com`, volumes use the driver `ebs.csi.eks.amazonaws.com`, and Services get the class `eks.amazonaws.com/nlb`. Existing load balancers and volumes are not taken over.
- **Switching it off destroys things.** It terminates all of its nodes and deletes all of its load balancers. Volumes stay.

The pool API is Karpenter's own. Only the class reference and some labels differ:

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    spec:
      nodeClassRef:
        group: eks.amazonaws.com
        kind: NodeClass
        name: default
      requirements:
        - key: eks.amazonaws.com/instance-category
          operator: In
          values: ["c", "m", "r"]
        - key: eks.amazonaws.com/instance-cpu
          operator: In
          values: ["4", "8", "16"]
  limits:
    cpu: "200"
```

Set `limits` in your own pools. The built-in pools `general-purpose` and `system` have none, so a runaway autoscaler has no ceiling.

If you mix Auto Mode with other nodes, keep the classic add-ons, including the CoreDNS Deployment. The other nodes cannot use the DNS service of an Auto Mode node.

### Fargate

On Fargate you have no nodes to manage. A **Fargate profile** selects pods by namespace and labels. A matching pod gets its own small virtual machine, which appears in the cluster as a node with one pod.

| You cannot use | What to do |
|---|---|
| DaemonSets | Put agents into the pod as sidecars |
| Privileged containers, `hostNetwork`, `hostPort` | Use EC2 nodes |
| EBS volumes, dynamic EFS volumes | EFS with volumes created beforehand |
| GPU, Arm, Windows, Spot | Use EC2 nodes |
| EKS Pod Identity, IMDS | IRSA |
| Topology spread constraints | One profile per subnet |
| Public subnets | Private subnets with a NAT gateway or VPC endpoints |
| NetworkPolicy of the VPC CNI | Security groups for pods |

The size of the machine is rounded **up** to fixed combinations, after 256 MB have been added for the Kubernetes components. A pod that requests 1 vCPU and 8 GB gets, and pays for, 2 vCPU and 9 GB. Fargate also still uses cgroup v1 (stated in the notes for 1.35), while most other systems have moved on. And a finished Job pod costs money until it is deleted, so set `ttlSecondsAfterFinished` ([[07 - Jobs and CronJobs]]).

AWS patches Fargate by evicting pods. It tries to respect your budgets and warns you, but deletes the pod in the end.

### Images, nodeadm and the kubelet

AWS publishes node images (AMI, Amazon Machine Image) called *EKS optimized*. For Linux there are two families.

| | Amazon Linux 2023 | Bottlerocket |
|---|---|---|
| Character | A normal distribution | Minimal, no shell, updated as a whole |
| Configured by | `nodeadm`, YAML | TOML settings |
| SELinux | Permissive | Enforcing ([[04 - Node Operating System, Kernel and Runtime Setup]]) |

Amazon Linux 2 is over: no new images since 2025-11-26, not even for clusters in extended support. Windows images exist too ([[07 - Windows Nodes and Mixed-OS Clusters]]).

On Amazon Linux 2023, a program called **nodeadm** takes the place of `kubeadm join`. It reads a `NodeConfig` from the instance's user data (text that you pass to a machine at launch):

```yaml
apiVersion: node.eks.aws/v1alpha1
kind: NodeConfig
spec:
  cluster:
    name: my-cluster
    apiServerEndpoint: https://EXAMPLE.gr7.us-west-2.eks.amazonaws.com
    certificateAuthority: Y2VydGlmaWNhdGVBdXRob3JpdHk=
    cidr: 10.100.0.0/16
  kubelet:
    config:
      maxPods: 110
    flags:
      - --node-labels=team=shop
```

The way of a kubelet setting: nodeadm writes its own defaults to the kubelet's main configuration file, and your `kubelet.config` part to a drop-in, which the kubelet lays on top ([[01 - The Kubelet - Architecture and the Sync Loop]]). Without a launch template, EKS writes the `NodeConfig` for you. With a custom image ID, EKS adds nothing, and you must provide all of it.

Some defaults of the image differ from the upstream kubelet (`awslabs/amazon-eks-ami` at tag v20261220):

| Setting | EKS image | Upstream default |
|---|---|---|
| Graceful node shutdown | 150 s, of which 30 s for critical pods, from 1.34 on | Off (0) |
| `kubeReserved` memory | 11 MiB × max pods + 255 MiB | None |
| `serverTLSBootstrap` | `true` | `false` |
| `serializeImagePulls` | `false` | `true` |
| `protectKernelDefaults` | `true` | `false` |

## Networking

### Pods with VPC addresses

The default network plugin is the **Amazon VPC CNI**, the DaemonSet `aws-node`. It builds no overlay. Every pod gets a real address of the VPC, and the VPC itself routes it. [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] follows the packets.

The plugin has two parts. `ipamd` is a long-running process that attaches network interfaces (ENIs) to the instance, gives them secondary addresses, and keeps some in stock. The small CNI program is called for each pod and asks `ipamd` for one address from this *warm pool*. So starting a pod normally needs no call to AWS.

The price: **every instance type has a maximum number of interfaces and of addresses per interface**. This, not CPU, is often what limits the number of pods.

### How many pods fit on a node

AWS's formula for the default mode:

`max pods = interfaces × (addresses per interface − 1) + 2`

The `− 1` is the primary address of each interface, which pods cannot use. The `+ 2` stands for `aws-node` and `kube-proxy`, which use the host's address.

| For an `m5.large`: 3 interfaces, 10 addresses each | Calculation | Pods |
|---|---|---|
| Default | 3 × (10 − 1) + 2 | **29** |
| With custom networking (first interface not used for pods) | (3 − 1) × (10 − 1) + 2 | **20** |
| With prefix delegation | 3 × (10 − 1) × 16 = 432 addresses | capped at **110** |

(The interface numbers are from `instance-info.jsonl` in the image repository. The second row is my application of the formula.)

**Prefix delegation** gives each slot a block of 16 addresses (a `/28`) instead of a single one. Set `ENABLE_PREFIX_DELEGATION=true`. It needs instances built on Nitro, AWS's current virtualization system.

The number that the kubelet really uses is decided in this order, highest first:

1. In a managed node group without a custom image, EKS sets the value and caps it: 110 below 30 vCPUs, 250 otherwise. It overrides your setting.
2. `maxPods` in the kubelet configuration.
3. `maxPodsExpression` in the `NodeConfig`, a formula that nodeadm evaluates.
4. The formula above.

> [!warning] Reserved memory does not follow your own `maxPods`
> nodeadm derives `kubeReserved` from *its* number of pods (steps 3 and 4), not from a `maxPods` that you set in the kubelet configuration. On an `m5.large` with `maxPods: 110` it reserves 11 × 29 + 255 = 574 MiB. For 110 pods the same formula would give 1,465 MiB. With many small pods the system may then run short of memory. Use `maxPodsExpression: "110"`, which both numbers follow, or set `kubeReserved` yourself.

### Running out of addresses

The stock itself consumes addresses. These settings control it:

| Setting | Default | Meaning |
|---|---|---|
| `WARM_ENI_TARGET` | 1 | Keep one whole interface free, with all its addresses |
| `WARM_IP_TARGET` | not set | Keep this many addresses free. Overrides the first |
| `MINIMUM_IP_TARGET` | not set | Keep at least this many addresses in total |
| `WARM_PREFIX_TARGET` | 1 (in the manifest) | With prefix delegation: keep one free block |

An address of a deleted pod also rests for 30 seconds before it is used again (`IP_COOLDOWN_PERIOD`), so that kube-proxy on all nodes can forget it.

AWS advises against `WARM_IP_TARGET` in large clusters or with many short-lived pods. It causes many calls to the EC2 API, which AWS throttles. If you use it, set `MINIMUM_IP_TARGET` too.

If the subnets are too small, you have four remedies.

| Remedy | What it does | Watch out |
|---|---|---|
| **Subnet discovery** | Add a subnet, tag it `kubernetes.io/role/cni=1`, and the plugin uses it. On by default since v1.18 | Removing the tag does not empty the subnet. Use the value `0` for that |
| **Custom networking** | Pods get addresses from other subnets, often from `100.64.0.0/10` | The first interface is lost for pods. IPv4 only |
| **Smaller stock** | Fewer unused addresses per node | More API calls |
| **IPv6 cluster** | A `/80` block per node, no shortage | Only for a new cluster, no Windows |

Prefix delegation is **not** on this list. It puts more pods on a node, but it takes addresses in blocks of 16, and the blocks must be contiguous. In a fragmented subnet it fails although addresses are free. The second worked example shows the numbers.

Custom networking uses one object per zone, which is matched to nodes by a label or annotation:

```yaml
apiVersion: crd.k8s.amazonaws.com/v1alpha1
kind: ENIConfig
metadata:
  name: us-west-2a
spec:
  subnet: subnet-0example1
  securityGroups:
    - sg-0example1
```

### Traffic that leaves the VPC

For destinations outside the VPC, the plugin replaces the pod's address with the node's primary address. If your firewall should see pod addresses, set `AWS_VPC_K8S_CNI_EXTERNALSNAT=true` and let a NAT gateway translate. The nodes must then be in private subnets.

### Security groups for pods

By default all pods share their node's security groups. With `ENABLE_POD_ENI=true`, chosen pods get their own. A controller in the AWS control plane attaches a *trunk* interface to the node, and gives each such pod a *branch* interface on it.

```yaml
apiVersion: vpcresources.k8s.aws/v1beta1
kind: SecurityGroupPolicy
metadata:
  name: web-db-access
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: web
  securityGroups:
    groupIds:
      - sg-0example2
```

| Limit | Detail |
|---|---|
| Instance types | Most Nitro types. **No `t` types** |
| Number | Branch interfaces per type, for example 9 on `m5.large` |
| `maxPods` | These pods count towards it, although their addresses come on top |
| Mode `strict` (default) | All traffic leaves the node, even to a neighbour pod. NodeLocal DNSCache and `externalTrafficPolicy: Local` with instance targets do not work. TCP probes need `DISABLE_TCP_EARLY_DEMUX=true` |
| Mode `standard` | Those work. Traffic within the node is *not* filtered, and traffic out of the VPC uses the node's group |
| New pods only | A policy does not change running pods |

On Auto Mode the same idea exists under the same kind name in `eks.amazonaws.com/v1`, from 1.36 on, with a different spec. The manifests are not interchangeable.

### Network policies

Upstream leaves policy enforcement to the plugin ([[10 - Network Policies]]). On EKS:

- **It is off by default.** NetworkPolicy objects are accepted and do nothing until you enable the setting in the VPC CNI add-on (`enableNetworkPolicy`).
- A controller in the AWS control plane translates policies into `PolicyEndpoint` objects. An agent on each node turns them into eBPF programs. Do not edit those objects.
- From v1.21 it also enforces ClusterNetworkPolicy.
- It covers Linux EC2 nodes, not Fargate, not Windows, and only the pod's main interface.

> [!warning] A new pod starts with everything allowed
> In the default mode `standard`, a pod can send and receive freely until its rules have been loaded. If that gap matters, set `NETWORK_POLICY_ENFORCING_MODE=strict`. Pods then start with everything denied, and *every* connection needs a policy, including DNS.

Two documented properties surprise people who know other engines. The Service port must equal the container port. And the agent recognizes a workload by the pod name up to the last hyphen. So bare pods named `app-a` and `app-b` in one namespace share their rules. Pods made by controllers are not affected.

You may run Calico or Cilium instead ([[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]). AWS then supports the cluster, but not the plugin.

### IPv6, kube-proxy and CoreDNS

**IPv6.** A cluster is IPv4 or IPv6, chosen at creation and fixed. Dual-stack pods and Services, a standard upstream feature, are not supported. In an IPv6 cluster a pod reaches IPv4 destinations through a translation on the node.

**kube-proxy** runs as a DaemonSet in `iptables` mode, as upstream ([[05 - kube-proxy and the Service Data Plane]]). AWS recommends `nftables` mode for clusters with more than 1,000 Services, from version 1.36 on, and with VPC CNI v1.23.0 or later. IPVS is deprecated here as well.

**CoreDNS** starts with two replicas, whatever the size of the cluster. EKS adds a PodDisruptionBudget, which kubeadm does not, and spreads the pods over the zones. As an EKS add-on it can scale itself: the larger of nodes / 16 and CPU cores / 256. This must be switched on.

**Service range.** If you name none, EKS takes `10.100.0.0/16` or `172.20.0.0/16`. It cannot be changed later. Check it against every network you may ever connect.

## Load balancing

### Two controllers, one recommended

A Service of type `LoadBalancer` works on a fresh cluster, but not in the way you want. The controller that answers is the old AWS cloud provider, and it builds a *Classic* Load Balancer. AWS gives it critical fixes only. An Ingress does nothing at all, because no Ingress controller is installed.

Install the **AWS Load Balancer Controller** (LBC). [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] compares the two.

| Object | What the LBC builds |
|---|---|
| Service, type `LoadBalancer` | Network Load Balancer (NLB), for TCP and UDP |
| Ingress | Application Load Balancer (ALB), for HTTP |
| Gateway with HTTPRoute or GRPCRoute | ALB |
| Gateway with TCPRoute, UDPRoute or TLSRoute | NLB |

Its webhook sets `loadBalancerClass: service.k8s.aws/nlb` on every new Service of type `LoadBalancer`. Older Services keep their Classic Load Balancer. AWS advises against "taking over" an existing NLB from the old controller, because a second one may appear.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
  annotations:
    service.beta.kubernetes.io/aws-load-balancer-scheme: internet-facing
    service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: ip
spec:
  type: LoadBalancer
  loadBalancerClass: service.k8s.aws/nlb
  selector:
    app: web
  ports:
    - port: 443
      targetPort: 8443
```

Both annotations change a default. Without them the NLB is **internal**, and its targets are **nodes**.

### Instance or IP targets

| | `instance` (default of the LBC) | `ip` (recommended by AWS, default on Auto Mode) |
|---|---|---|
| The load balancer sends to | A node port | The pod's address |
| Extra hop through kube-proxy | Yes, perhaps into another zone | No |
| Health check tests | The node port | The pod itself |
| Fargate, hybrid nodes, IPv6 pods | No | Yes |
| Other CNI plugins on EC2 nodes | Yes | No, pod addresses must be known to the VPC |
| Rolling update without errors | Depends on the nodes | Use readiness gates |

With IP targets, a new pod can be `Ready` before the load balancer knows it. Label the namespace `elbv2.k8s.aws/pod-readiness-gate-inject: enabled`. New pods then count as ready only once their target is healthy.

### Details that cost an afternoon

- **Subnets need tags.** The LBC looks for `kubernetes.io/role/elb=1` on public and `kubernetes.io/role/internal-elb=1` on private subnets. It does not read route tables. Each subnet needs at least 8 free addresses.
- **One tagged security group.** If a node or pod interface has several security groups, exactly one must carry the tag `kubernetes.io/cluster/<name>`.
- **Certificates come from ACM**, AWS's certificate service. For Gateways, `certificateRefs` does not work. The LBC finds a certificate by hostname, or you name it in a `LoadBalancerConfiguration`.
- **Shared ALBs need trust.** Ingresses with the same `group.name` share one ALB. Anyone who may write an Ingress anywhere in the cluster can join the group and override rules. Use groups only within one trust boundary.
- **Rules run out.** Each NLB adds rules to the node security group. The default limit is 60 inbound rules per group.
- **Delete Services and Ingresses before the cluster**, or their load balancers stay and cost money.

**Gateway API.** The LBC supports it from v2.14.0 on (NLB routes from v2.13.3). Version 3.8.0 is built for Gateway API v1.6.0, and its controllers start by themselves when the CRDs are present ([[09 - The Gateway API]]). On Auto Mode you switch it on in the cluster's network settings. The controller names are `eks.amazonaws.com/gateway-alb` and `eks.amazonaws.com/gateway-nlb`.

## Storage

### Nothing works before you install a driver

EKS does not install the EBS CSI driver (EBS is AWS's block storage). Until you do, claims for EBS volumes stay `Pending`. Add it as an EKS add-on, and give its controller an IAM role, preferably with Pod Identity. Without the role you see `UnauthorizedOperation` in the claim's events.

**There is no default StorageClass.** EKS puts a class named `gp2` into new clusters, but since version 1.30 without the default mark. A claim without `storageClassName` therefore waits forever. (AWS's release notes for 1.30 say this. They have left the current page, and I read them in the page's history, in the version of 2026-06-25.) The class `gp2` also uses the older volume type, while AWS recommends `gp3`. Create your own:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3
  annotations:
    storageclass.kubernetes.io/is-default-class: "true"
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
parameters:
  type: gp3
  encrypted: "true"
```

Alternatively, set `defaultStorageClass.enabled` in the add-on. It creates `ebs-csi-default-sc`, which has the same binding mode. [[02 - Persistent Volumes, Claims and Storage Classes]] explains why `WaitForFirstConsumer` matters here: a normal EBS volume exists in one zone only.

On Auto Mode the provisioner is `ebs.csi.eks.amazonaws.com`, and you must create the class yourself too. The two drivers do not see each other's volumes. The way across is a snapshot.

### Which driver for what

| Driver | Storage | Access | Notes |
|---|---|---|---|
| EBS | Block volume in one zone | One node | Types `gp3` (default), `io2`, new `gp3a` and `io2a`. Two-zone volumes with `configurationType: multi-az-1` |
| EFS | NFS file system, all zones | Many nodes | A dynamic volume is an *access point*, not a new file system. Not for Windows |
| FSx, S3, instance store | See the User Guide | | Separate drivers |

[[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] compares performance and failure behaviour. For snapshots, install the CSI snapshot controller, also an add-on. Auto Mode does not include it.

### How many volumes fit on a node

| Instances | Limit |
|---|---|
| Newer Nitro types, for example M7i, C7i and M8g (AWS has a list) | Own limit for EBS, by size |
| Other Nitro types, for example M5 | Mostly 28 slots, **shared** with network interfaces and local NVMe disks |

The second row connects storage with networking. The VPC CNI adds interfaces as pods arrive, and each one takes a slot from the volumes. To know the real number, the driver's node pods must reach IMDS. With a hop limit of 1 they cannot, and the driver assumes one interface and one volume. The scheduler may then place a pod whose volume cannot be attached. Set `node.hostNetwork: true` in the add-on's configuration. Do not raise the hop limit for this, because that opens IMDS to every pod.

## Autoscaling

Pod autoscaling is upstream. The HPA needs a metrics source, and EKS installs metrics-server only if you or your tool ask for it. It is available as a community add-on ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]).

For nodes there are three ways:

| | Cluster Autoscaler | Karpenter | Auto Mode |
|---|---|---|---|
| Works with | Auto Scaling groups | EC2 directly | EC2 managed instances |
| Runs in | Your cluster | Your cluster | AWS |
| Image and version changes | Via the node group | Drift, within your budgets | Automatic, at most 21 days |
| You maintain | It, per Kubernetes minor version, and the groups | It and its CRDs | Pools only |
| Choose it when | You must keep managed node groups | You want control over images and nodes | You want as little node work as possible |

Do not let two of them manage the same capacity. AWS suggests *either* Auto Mode *or* Karpenter, and both together only for a migration. AWS advises to run Karpenter itself on a small node group or on Fargate, not on nodes that it manages.

Karpenter v1.16.0 lists Kubernetes 1.37 as its newest version, so it covers everything EKS offers today.

## Upgrades

### The order

[[06 - Upgrades, Version Skew and API Deprecations]] explains the rules. On EKS the order is:

1. **Check.** Read the upgrade insights, and look for deprecated APIs.
2. **Nodes up to the current version**, so that the gap stays small.
3. **Control plane**, one minor version. You start it, AWS does it. It cannot be paused or stopped. If the new API servers are not healthy, AWS goes back by itself.
4. **Add-ons:** VPC CNI, CoreDNS, kube-proxy, then the others. EKS never updates them by itself.
5. **Nodes** to the new version.
6. **Clients:** Cluster Autoscaler, `kubectl` and everything built against an old API.

With Auto Mode, steps 2, 5 and most of 4 disappear. After step 3, the nodes count as drifted and are replaced within the disruption budgets.

### Upgrade insights

EKS scans every cluster once a day against a list of known upgrade problems, above all the use of deprecated APIs. AWS extends the list over time. Two limits matter.

- It looks back over **30 days** of API usage. After you have fixed a client, the warning can stay for up to 30 days. And a client that runs only once a quarter is not seen.
- It checks **built-in APIs only**, not old versions of custom resources.

AWS once blocked upgrades with open findings and has taken that back for now. So reading them is up to you.

### Version skew

The kubelet may be up to three minor versions older than the API server, as upstream. AWS's own pages disagree on whether EKS *enforces* a stricter rule for managed node groups and Fargate. One page says the API rejects an upgrade while managed nodes are behind. Others allow three versions. Plan for the strict rule, and you are safe either way.

### Going back

The upstream upgrade documentation describes no way back for the control plane. **EKS has one**: within **7 days** of an in-place upgrade you can return to the previous minor version.

- One step back only, and not after an automatic upgrade at the end of extended support.
- The data in etcd stays as it is. Objects of APIs that the older version does not know remain and can cause trouble. The *rollback readiness* insights look for them.
- **Nodes first.** A kubelet must not be newer than the API server. Managed node groups can go back too. Fargate pods must be deleted and recreated.
- If the old version is in extended support, you must first set the upgrade policy to `EXTENDED`, and the higher fee starts again.

It is a safety net for the first days, not a replacement for a test cluster.

### The other clock: the cluster's CA

Each cluster has its own certificate authority (CA), and it expires. EKS rotates it in stages: add a successor, distribute it, activate it. AWS updates the control plane, Auto Mode and Fargate. **You** must replace all other nodes and give every external kubeconfig the new CA before activation. If you do nothing, AWS starts and finishes the rotation as the date approaches, and forgotten clients lose the connection. The *CA rotation* insight shows managed nodes. It cannot see self-managed or Karpenter nodes, or your pipelines. Background is in [[03 - Cluster PKI and Certificates]].

## Add-ons

An **EKS add-on** is a component that AWS installs into your cluster through its own API, with server-side apply ([[06 - Declarative Management and Server-Side Apply]]). The three networking components exist in two forms:

| Created with | You get |
|---|---|
| Console | EKS add-ons |
| `eksctl` 0.184.0 or later | EKS add-ons, plus metrics-server (says the add-ons page) |
| AWS CLI, API, most other tools | *Self-managed* copies: plain manifests that nobody updates |

A self-managed copy that nobody remembers is a frequent cause of trouble after several upgrades. Turn it into an EKS add-on, or manage it in Git.

**Which version fits?** There is no single table. Ask the API:

```bash
aws eks describe-addon-versions --addon-name vpc-cni --kubernetes-version 1.37 \
  --query 'addons[].addonVersions[].[addonVersion, compatibilities[0].defaultVersion]'
```

On this date, the newest add-on versions for 1.37 were `v1.23.2-eksbuild.12` for the VPC CNI, `v1.14.7-eksbuild.35` for CoreDNS and `v1.37.0-eksbuild.51` for kube-proxy. The add-on lags the project: the VPC CNI repository was already at v1.23.4.

**Configuration.** Use the add-on's *configuration values*, not `kubectl edit`. EKS owns certain fields. If you change one of them by hand, the next update either fails with a conflict or puts the old value back. The guide's own example: an update after a hand edit can switch off custom networking. The option `--resolve-conflicts` decides: `PRESERVE` keeps your values, `OVERWRITE` replaces them.

There are three grades of support. *AWS add-ons* are fully supported. *Community add-ons* (metrics-server, kube-state-metrics, cert-manager, external-dns, Fluent Bit and others) are packaged and patched by AWS, but it supports only installing and removing them. *Marketplace add-ons* are supported by their vendor. Karpenter and the AWS Load Balancer Controller are in none of the lists I read. Install them with Helm.

**EKS Capabilities** are something else: Argo CD, ACK (AWS objects as Kubernetes objects) and kro run in AWS's infrastructure and act on your cluster, for an hourly fee. [[03 - GitOps and Progressive Delivery]] covers Argo CD itself.

## Observability

**Control plane logs** go to CloudWatch Logs, AWS's log service, and are **all off by default**. There are five types:

| Type | Contents | Advice |
|---|---|---|
| `audit` | Who did what ([[03 - Events, Audit Logs and Tracing]]) | Turn on |
| `authenticator` | How IAM principals were mapped. Exists only on EKS | Turn on |
| `api` | API server log, with its flags at the start | Turn on before upgrades |
| `controllerManager` | Controller manager | As needed |
| `scheduler` | Scheduler | As needed |

They arrive after a few minutes, on a best-effort basis. You pay for each gigabyte, and the log group keeps everything until you set a retention period.

**Metrics.** `/metrics` of the API server works as upstream. The scheduler and the controller manager are not reachable directly, so EKS offers them through an API group of its own:

```bash
kubectl get --raw /apis/metrics.eks.amazonaws.com/v1/ksh/container/metrics
```

`ksh` stands for the scheduler. With `kcm` you get the controller manager. For the etcd size, watch `etcd_mvcc_db_total_size_in_use_in_bytes` in CloudWatch. It is the number that the limit is compared with. `apiserver_storage_size_bytes` includes free space and does not decide.

**Nodes.** The *node monitoring agent* is an add-on that reads system logs and sets additional node conditions, such as `NetworkingReady` and `StorageReady`. *Node auto repair* replaces a node when a condition stays bad, usually after 30 minutes. It is always on in Auto Mode and optional for managed node groups and Karpenter. It stops when more than 20% of the nodes are unhealthy. On Auto Mode a repair does not respect PodDisruptionBudgets.

**API calls to EKS itself**, such as creating an access entry, are in CloudTrail, AWS's audit log, and not in the Kubernetes audit log. To answer "who gave this person access?", you need both.

## Quotas and limits

| Limit | Default | Can be raised |
|---|---|---|
| Clusters per region and account | 100 | Yes |
| Managed node groups per cluster | 30 | Yes |
| Nodes per managed node group | 450 | Yes |
| Access entries per cluster | 3,000 | No |
| Pod Identity associations per cluster | 5,000 | Not through Service Quotas |
| Public endpoint CIDR ranges | 40 | No |
| Fargate profiles per cluster | 10 | Yes |
| Fargate vCPUs running at once | 6 | Yes |
| OIDC providers per account (IRSA) | 100 | Yes, to 700 |
| Rules per security group and direction | 60 | Yes |
| etcd size, Standard mode | 8 GB | Only with a larger tier |

The limits that bite first are often not in this table: free addresses in a subnet, and EC2's quota for vCPUs. Fargate's 6 vCPUs surprise everyone on the first real test. New accounts may start lower still.

## What drives the bill

[[09 - Cost and Efficiency]] treats costs in general. Particular to EKS:

- **The cluster fee**, six times higher in extended support.
- **Auto Mode's fee** on top of each instance. In AWS's own pricing example it is 0.172 USD on 1.434 USD of EC2 cost per hour, which is 12%.
- **NAT gateways.** Nodes in private subnets pull images through them, and you pay per gigabyte. VPC endpoints for ECR (AWS's image registry) and S3 avoid that.
- **Traffic between zones**, in both directions.
- **One load balancer per Service.** Share an ALB through Ingress groups or a Gateway.
- **Provisioned control plane tiers**, from 1.65 USD per hour.
- **CloudWatch Logs**, above all the audit log.

## Upstream assumptions that do not hold on EKS

| What upstream leads you to expect | What is true on EKS |
|---|---|
| The newest Kubernetes version is available | EKS is weeks behind. On 2026-12-28 the newest is 1.37 |
| A version lives about 14 months | 26 months, the last 12 at a higher fee |
| There is no documented way back from a minor version upgrade | There is one, for 7 days |
| `kubectl get pods -n kube-system` shows the control plane | Only add-ons. The control plane is invisible |
| I can snapshot etcd | No. Use AWS Backup or Velero |
| A feature gate turns on an alpha feature | Alpha features are not supported |
| An admin certificate gets me in when all else fails | There is none. Repair access through the EKS API |
| RBAC is the whole truth about permissions | Access policies also grant. `can-i --list` does not show them |
| Impersonation shows what someone may do | Not for access policies |
| Pod addresses come from a private cluster range | They come from your VPC and can run out |
| 110 pods fit on every node | Often far fewer, for example 29 on an `m5.large` |
| Dual-stack is available | IPv4 or IPv6, never both |
| A NetworkPolicy is enforced if the plugin supports it | Only after you enable it, and new pods start open |
| `kubectl drain` semantics apply when nodes go away | Not when a managed node group is made smaller |
| A default StorageClass exists | Not since 1.30 |
| Secrets are stored unencrypted unless configured | All API data is encrypted |
| Anonymous users can read `/version` | Health endpoints only, since 1.32 |
| Old service account tokens work for a year | 90 days |
| Graceful node shutdown is inactive | Active on Amazon Linux 2023 from 1.34 on |
| Every node can run a DaemonSet pod | Not Fargate |

## Worked examples

### Example 1: one developer, one request

> [!info] Illustrative
> Built from the User Guide's rules for access entries. Nothing was run.

Dana assumes the IAM role `shop-developers` with the session name `dana`. The role has an access entry with the group `shop-devs` (bound to `edit` in `shop`), and `AmazonEKSViewPolicy` for the namespaces `shop` and `dev-*`.

| Step | What happens |
|---|---|
| 1. `kubectl delete pod web-1 -n shop` | The plugin signs a `GetCallerIdentity` request. It becomes the bearer token |
| 2. Authentication | The authenticator learns the ARN of the assumed role and finds the access entry |
| 3. Result | Username `arn:aws:sts::111122223333:assumed-role/shop-developers/dana`, group `shop-devs` |
| 4. Authorization | The policy only allows reading. RBAC finds `edit` through the group and allows it |
| 5. Audit log | Contains the username with `dana` |

Three variations:

- `kubectl get pods -n dev-a`: allowed by the **policy**. RBAC has nothing for this namespace. `kubectl auth can-i --list -n dev-a` does not mention it.
- `kubectl get pods -n dev-a --as someone`: refused, even if Dana may impersonate. Policies do not count for the impersonated name.
- `kubectl delete pod x -n dev-a`: refused. Neither system allows it.

### Example 2: addresses for 100 small nodes

> [!info] Illustrative
> My arithmetic, from the settings in the VPC CNI repository at v1.23.4. The tables in its `docs` folder follow the same logic. 100 nodes of type `m5.large`, each with 5 pods that need an address.

**Default (`WARM_ENI_TARGET=1`).** The first interface has 1 primary and 9 pod addresses. With 5 pods, only 4 are free, and that is not a whole free interface. So `ipamd` attaches a second one.

- Per node: 2 interfaces × 10 = 20 addresses, for 5 pods.
- Cluster: **2,000 addresses for 500 pods.** A subnet with a `/21` (2,048) is nearly full.

**`MINIMUM_IP_TARGET=8`, `WARM_IP_TARGET=2`.** The plugin needs the larger of 8 and 5 + 2 = 7, so 8 pod addresses. They fit on the first interface.

- Per node: 8 + 1 primary = 9. Cluster: **900.**

**Prefix delegation (`WARM_PREFIX_TARGET=1`).** The 5 pods use one block of 16, and one more block is kept free.

- Per node: 2 × 16 + 1 primary = 33. Cluster: **3,300**, more than with the default.

With 60 pods per node it is the other way round. The default mode could not even hold them, because an `m5.large` stops at 29. With prefixes, 4 blocks are in use and 1 is free: 81 addresses for 60 pods. **Prefix delegation is a tool for density, not for saving addresses.**

### Example 3: volumes on a node with shared slots

> [!info] Illustrative
> The rule and the first line are AWS's own example for this type. The rest is my arithmetic.

An `m5.xlarge` has 28 slots. One is the primary interface, which leaves 27 for volumes. The root volume takes one: 26. Pods arrive, and the VPC CNI attaches two more interfaces: **24**.

If the driver cannot reach IMDS, it assumes one interface and one volume and reports 28 − 1 − 1 = **26**. The scheduler believes this number. The 25th volume is then placed on a node that has no slot, and the pod stays in `ContainerCreating` with `FailedAttachVolume`.

### Example 4: the price of a late upgrade

> [!info] Illustrative
> Fees from the EKS pricing page, read 2026-12-28. A month has 730 hours. Only the cluster fee is counted.

A cluster has been on 1.34 since its release on EKS. On 2026-12-02 the version entered extended support.

- Before: 730 × 0.10 = 73 USD per month.
- After: 730 × 0.60 = 438 USD per month. Difference: 365 USD.
- For 10 such clusters: 3,650 USD per month, for nothing but the delay.

One upgrade to 1.35 ends the fee, but only until 2027-03-27. Two upgrades, to 1.36, last until 2027-08-02. Each is a separate step, because EKS moves one minor version at a time.

## Good practice

- **Use access entries only (`API`).** **Documented** as the recommended way. Give people roles, not users, and keep the session name in the username.
- **Create a second administrator entry and test it** before you remove the creator's. **Rule of thumb:** a cluster needs two independent ways in. Test it by logging in with the second role.
- **Use Pod Identity on EC2 nodes, IRSA elsewhere.** **Documented.** Do not mix both for the same ServiceAccount.
- **Set the metadata hop limit to 1**, and forbid `hostNetwork` for ordinary pods. **Documented** by the best practices guide for security.
- **Restrict or close the public endpoint.** **Documented.** At least enable private access, so that nodes do not depend on the public one.
- **Give the cluster's network interfaces small subnets of their own.** AWS recommends at least a `/28`. **Rule of thumb:** keep pods out of them, so that a wave of pods can never block an upgrade. Watch the free addresses of these subnets.
- **Plan addresses for the largest cluster you can imagine**, including the stock. If you can, start with IPv6. **Documented** as AWS's first recommendation.
- **Declare all add-ons as EKS add-ons in your infrastructure code**, with pinned versions and configuration values. **Rule of thumb:** compare the declared and the running version once a month.
- **Upgrade three times a year.** **Rule of thumb:** each version appears about every four months and has 14 months. One upgrade per release never comes near extended support.
- **Turn on the `audit` and `authenticator` logs from the first day**, with a retention period. **Rule of thumb:** you cannot get them for the past. Test it by finding one of your own requests in the audit log.
- **Turn on deletion protection** for clusters that matter. **Documented.** It is a cluster setting that must be switched off before a deletion.
- **Use IP targets with readiness gates** for load balancers. **Documented.**

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `error: You must be logged in to the server (Unauthorized)` | The IAM principal has no access entry, or you use the wrong AWS profile | `aws sts get-caller-identity`, then compare with `aws eks list-access-entries` |
| Access broke although the role "is still there" | The role was deleted and created again. The entry holds the old internal ID | Delete the entry and create it again |
| All nodes of a group `NotReady`, authorization errors in the kubelet log | The access entry or `aws-auth` line of the node role was removed | Create an entry of type `EC2_LINUX` |
| Old nodes become `NotReady` hours after a change to the VPC | DNS attributes or DHCP options changed, and so did the private DNS name | Replace the nodes |
| `kubectl logs` and `exec` time out, everything else works | The way from the control plane to port 10250 is blocked | Security groups, network ACLs. After adding a CIDR to the VPC, allow up to an hour |
| Webhook calls time out after hardening | The cluster security group blocks the webhook's pod port | Allow it from the cluster security group |
| Pods in `ContainerCreating`, event contains `failed to assign an IP address to container` | Subnet empty, or the node's limit is reached | Free addresses, stock settings, another subnet |
| The same, and the CNI log says `InsufficientCidrBlocks` | Prefix delegation finds no contiguous `/28` | New subnet or a subnet reservation |
| Pods `Pending`: too many pods, but CPU is idle | `maxPods` of the instance type | Prefix delegation with new nodes, or larger types |
| Claim `Pending`, no events from a provisioner | No default class, or no EBS driver | Install the driver, create a class |
| Claim `Pending`, `UnauthorizedOperation` | The driver has no IAM role | Pod Identity association for `ebs-csi-controller-sa` |
| Pod uses the node's permissions | IMDS is reachable and no pod role is set, or old credentials come first in the chain | Hop limit 1, check environment variables |
| Pod Identity change has no effect | Cached credentials | Recreate the pods |
| Service gets a Classic Load Balancer | The LBC was missing when the Service was created | Install it, create the Service again |
| No load balancer appears, LBC log mentions subnets | Role tags missing | Tag the subnets |
| Updating a node group fails with `PodEvictionFailure` | A PodDisruptionBudget allows no eviction, or a pod tolerates every taint | Fix the budget, use force only as a last resort |
| Upgrade fails at once | Too few free addresses, or a deleted subnet, security group or role | Repair what the cluster refers to |
| NetworkPolicy has no effect | Enforcement is off, or the pod runs on Fargate | Enable it in the add-on |
| API server unavailable after a KMS change | The customer managed key was disabled | Enable it again quickly |

## Debugging

Start with the question *which side of the line is it on?* Control plane problems show in CloudWatch and in the cluster's health. Node problems show on the node. Permission problems can be in IAM, in the access entry or in RBAC.

```bash
# The cluster: version, platform version, endpoint, authentication mode, health
aws eks describe-cluster --name my-cluster

# Who am I for AWS, and who am I for Kubernetes?
aws sts get-caller-identity
kubectl auth whoami

# Access
aws eks list-access-entries --cluster-name my-cluster
aws eks list-associated-access-policies --cluster-name my-cluster \
  --principal-arn arn:aws:iam::111122223333:role/shop-developers

# Upgrade readiness and add-ons
aws eks list-insights --cluster-name my-cluster
aws eks describe-addon --cluster-name my-cluster --addon-name vpc-cni

# Network plugin and its settings
kubectl -n kube-system get daemonset aws-node -o yaml
kubectl get nodes -o custom-columns=NAME:.metadata.name,PODS:.status.allocatable.pods
```

**A pod cannot use AWS.** Work along the chain. Does the pod have the variables (`AWS_ROLE_ARN`, or `AWS_CONTAINER_CREDENTIALS_FULL_URI`)? If not, the ServiceAccount, the annotation or the association is wrong, or the pod is older than the change. If yes, look at the trust policy (`sub` and `aud`), and for Pod Identity at the agent on that node. Last comes the permission policy of the role.

**A node does not join.** Look for the access entry, then for the way to the endpoint (public address, NAT or private access), then for the user data. EKS nodes carry a script that collects all logs: `/etc/eks/log-collector-script/eks-log-collector.sh`. For nodes without SSH, `kubectl debug node` helps ([[06 - Troubleshooting Clusters and Nodes]]).

**You cannot find an Auto Mode machine in the EC2 console.** Since April 2026 new managed instances are hidden there by default. `kubectl get nodes` and the EKS console show them.

### Where the docs and the code differ

AWS's documentation is large, and some pages contradict each other. All were read on 2026-12-28.

| Topic | What the docs say | What another page or the code says | What it means for you |
|---|---|---|---|
| Extended support for new clusters | "View current cluster upgrade policy": enabled by default for all new clusters | "Kubernetes version lifecycle" (as of 2026-12-29) and "Enabling EKS extended support": a cluster made in the *console* has it disabled, one made in any other way has it enabled | Set `supportType` yourself |
| Nodes before an upgrade | "Troubleshoot problems": the API rejects the upgrade until managed nodes match the control plane | "Update existing cluster" and the best practices: the kubelet may be three versions behind | Bring nodes level first |
| Metadata hop limit in managed node groups | "Upgrade from Amazon Linux 2 to Amazon Linux 2023": 1 without a launch template | "Amazon EBS" page: managed node groups default to 2 | Set it in a launch template. If it is 2, every pod can reach the node's role |
| Add-ons with `eksctl` | "Amazon EKS add-ons": EKS add-ons since 0.184.0 | "Create an Amazon EKS cluster": self-managed copies | Check with `aws eks list-addons` |
| Security groups for pods on Auto Mode | "Manage compute resources": no | "Assign security groups to individual Pods in EKS Auto Mode": yes, from 1.36 on | The newer page is the detailed one |
| DRA for NVIDIA GPUs on Auto Mode | Release notes for 1.37: not supported | Auto Mode release notes of 2026-11-09: built in, from 1.36 on | The later note is probably right. Test it |
| Target type of an NLB on Auto Mode | "VPC Networking and Load Balancing in EKS Auto Mode": IP mode is the default | The annotation table recommends `instance` "for standard deployments" | Set the type explicitly |
| Control plane logs with Auto Mode | "Send control plane logs to CloudWatch Logs": every type is off until you enable it | Best Practices Guide, page on Auto Mode security: Auto Mode turns all types on by default | Check the cluster's logging settings, and the bill |
| Graceful node shutdown | I found nothing about it in the User Guide pages I read | nodeadm sets 150 s and 30 s from 1.34 on (`nodeadm/internal/kubelet/config.go`, tag v20261220) | Pods get at most 120 s on shutdown, critical pods 30 s ([[10 - Disruptions, Eviction and Graceful Shutdown]]) |

## Checklist

For a new EKS cluster:

**Before you create it (cannot be changed later)**

- [ ] IP family chosen: IPv4 or IPv6.
- [ ] Service range does not overlap with the VPC or any connected network.
- [ ] VPC chosen. At least two subnets in different zones for the cluster's interfaces, with 16 free addresses each.
- [ ] Pod subnets sized for the largest expected cluster, including the stock of addresses.
- [ ] Authentication mode `API`.

**Control plane**

- [ ] Newest version that your add-ons and controllers support.
- [ ] `upgradePolicy.supportType` set on purpose.
- [ ] Private endpoint on. Public endpoint off or restricted.
- [ ] `audit` and `authenticator` logs on, with a retention period.
- [ ] Own KMS key only if you need it, and protected against deletion.
- [ ] Deletion protection on.

**Access**

- [ ] Two tested administrator entries. The creator's entry kept or removed on purpose.
- [ ] People have roles with session names, bound to groups or access policies per namespace.
- [ ] Pod Identity Agent installed. IRSA provider registered if you use Fargate or Windows.
- [ ] Metadata hop limit 1 on all nodes. `hostNetwork` forbidden by policy.

**Nodes and network**

- [ ] Node option chosen, with one autoscaler for each kind of capacity, and limits set.
- [ ] `maxPods` calculated, and memory reservation checked against it.
- [ ] VPC CNI, CoreDNS and kube-proxy as EKS add-ons with pinned versions. CoreDNS autoscaling on.
- [ ] Network policy enforcement on, mode chosen.
- [ ] Subnets tagged for load balancers. AWS Load Balancer Controller installed, or Auto Mode.

**Storage and operation**

- [ ] EBS driver with an IAM role. A default StorageClass with `gp3` and encryption.
- [ ] Driver pods can reach IMDS (`node.hostNetwork`), if instances share slots.
- [ ] Snapshot controller and a tested backup through the API.
- [ ] Metrics source and node monitoring agent.
- [ ] Upgrade dates in the calendar: end of standard support, expiry of the cluster CA.
- [ ] Quotas checked: EC2 vCPUs, Fargate vCPUs, load balancers, rules per security group.

## Try it yourself

These need a throwaway cluster in a test account. It costs money while it exists. Delete Services and Ingresses first when you are done.

1. **Find the source of a permission.** Give one role a group and an access policy with different scopes. Predict for four requests which system allows each, then check. Observe what `kubectl auth can-i --list` leaves out.
2. **Watch the stock of addresses.** Start pods one at a time on a single small node. Note the number of network interfaces and addresses after each. Explain each jump with `WARM_ENI_TARGET`.
3. **Compare IRSA and Pod Identity.** Give the same workload its role in both ways, one after the other. Compare the environment variables and the contents of the token, above all `aud`.
4. **Provoke `PodEvictionFailure`.** Create a PodDisruptionBudget that allows no eviction, and update a node group. Observe the time until it fails, and the state in which the nodes are left.

## Sources

All pages were read on 2026-12-28, "Kubernetes version lifecycle" and "Platform versions" again on 2026-12-29. For the User Guide and the Best Practices Guide I read the published source text in the repositories `awsdocs/amazon-eks-user-guide` (commit 0b0e5ab, 2026-12-27) and `aws/aws-eks-best-practices` (commit edc514f, 2026-11-04). The base address of the User Guide is https://docs.aws.amazon.com/eks/latest/userguide/.

**Amazon EKS User Guide**

- Versions: `kubernetes-versions.html`, `kubernetes-versions-standard.html`, `kubernetes-versions-extended.html`, `platform-versions.html`, `view-upgrade-policy.html`, `enable-extended-support.html`. The note about the `gp2` class: the source of `kubernetes-versions-extended` at commit 2471175 (2026-06-25)
- Control plane: `eks-architecture.html`, `cluster-endpoint.html`, `control-plane-configuration.html`, `control-plane-egress.html`, `eks-provisioned-control-plane.html`, `envelope-encryption.html`, `cert-signing.html`, `certificate-authority-rotation.html`, `create-cluster.html`, `delete-cluster.html`, `deletion-protection.html`
- Access: `grant-k8s-access.html`, `access-entries.html`, `creating-access-entries.html`, `access-policies.html`, `access-policy-permissions.html`, `migrating-access-entries.html`, `auth-configmap.html`, `create-kubeconfig.html`
- Workload identity: `service-accounts.html`, `iam-roles-for-service-accounts.html`, `associate-service-account-role.html`, `pod-configuration.html`, `pod-identities.html`, `pod-id-how-it-works.html`, `pod-id-role.html`, `pod-id-abac.html`, `pod-id-assign-target-role.html`, `private-clusters.html`
- Nodes: `eks-compute.html`, `managed-node-groups.html`, `managed-node-update-behavior.html`, `update-managed-node-group.html`, `launch-templates.html`, `choosing-instance-type.html`, `al2023.html`, `eks-ami-deprecation-faqs.html`, `eks-optimized-ami-bottlerocket.html`, `fargate.html`, `fargate-profile.html`, `fargate-pod-configuration.html`, `fargate-pod-patching.html`, `node-health.html`, `node-repair.html`, `hybrid-nodes-overview.html`
- Auto Mode: `automode.html`, `auto-networking.html`, `automode-learn-instances.html`, `auto-upgrade.html`, `auto-disable.html`, `create-node-pool.html`, `create-storage-class.html`, `auto-configure-nlb.html`, `auto-configure-gateway-api.html`, `auto-sgp.html`, `auto-cost-control.html`, `auto-change.html`
- Networking: `network-reqs.html`, `sec-group-reqs.html`, `managing-vpc-cni.html`, `cni-increase-ip-addresses.html`, `cni-increase-ip-addresses-procedure.html`, `cni-custom-network.html`, `cni-subnet-selection.html`, `security-groups-for-pods.html`, `security-groups-pods-deployment.html`, `cni-network-policy.html`, `cni-network-policy-configure.html`, `cni-ipv6.html`, `external-snat.html`, `managing-kube-proxy.html`, `managing-coredns.html`, `coredns-autoscaling.html`, `alternate-cni-plugins.html`
- Load balancing and storage: `aws-load-balancer-controller.html`, `network-load-balancing.html`, `alb-ingress.html`, `ebs-csi.html`, `efs-csi.html`, `csi-snapshot-controller.html`
- Upgrades, add-ons, observability: `update-cluster.html`, `rollback-cluster.html`, `cluster-insights.html`, `autoscaling.html`, `eks-add-ons.html`, `addon-compat.html`, `updating-an-add-on.html`, `kubernetes-field-management.html`, `community-addons.html`, `capabilities.html`, `control-plane-logs.html`, `view-raw-metrics.html`, `integration-backup.html`, `troubleshooting.html`

**Other AWS pages** (fetched as raw pages)

- Amazon EKS pricing, https://aws.amazon.com/eks/pricing/
- AWS General Reference, "Amazon Elastic Kubernetes Service endpoints and quotas"
- Amazon EKS API Reference, "CreateAccessConfigRequest" and "AssumeRoleForPodIdentity"
- IAM User Guide, "IAM and AWS STS quotas". Amazon VPC User Guide, "Amazon VPC quotas"
- Amazon EC2 User Guide, "Amazon EBS volume limits for Amazon EC2 instances"
- EKS Best Practices Guide: "Prefix Mode for Linux", "Security Groups Per Pod", "Running kube-proxy in nftables Mode", "Optimizing IP Address Utilization", "Load Balancing", "EKS Control Plane", "Best Practices for Cluster Upgrades", "Identity and Access Management", "Karpenter"

**Repositories**

- The GitHub repository `aws/amazon-vpc-cni-k8s` at tag v1.23.4: `README.md`, `docs/eni-and-ip-target.md`, `docs/prefix-and-ip-target.md`, `config/master/aws-k8s-cni.yaml`, `cmd/routed-eni-cni-plugin/cni.go`
- `kubernetes-sigs/aws-load-balancer-controller` at tag v3.8.0: `docs/guide/gateway/gateway.md`, `docs/guide/service/nlb.md`, `docs/guide/service/annotations.md`, `docs/deploy/pod_readiness_gate.md`, `docs/deploy/configurations.md`
- `kubernetes-sigs/aws-ebs-csi-driver` at tag v1.70.0: `docs/parameters.md`, `docs/options.md`, `docs/faq.md`, the Helm chart
- `kubernetes-sigs/aws-efs-csi-driver` at tag v4.0.1: `docs/parameters.md`
- `awslabs/amazon-eks-ami` at tag v20261220: `nodeadm/internal/kubelet/`, `nodeadm/doc/`
- `kubernetes-sigs/aws-iam-authenticator` at tag v0.7.25: `README.md`, `pkg/token/token.go`
- `aws/amazon-eks-pod-identity-webhook` at tag v0.6.20: `README.md`
- `aws/karpenter-provider-aws` at tag v1.16.0: `website/content/en/preview/upgrading/compatibility.md`, `concepts/nodeclasses.md`
- `kubernetes/kubernetes` at tag v1.38.0: `pkg/kubeapiserver/options/plugins.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`

## Self-check questions

1. A colleague has the access policy `AmazonEKSViewPolicy` for the namespace `shop`. `kubectl auth can-i --list -n shop` shows almost nothing, yet `kubectl get pods -n shop` works. Why?
2. What does the bearer token of an EKS login contain, and how does the control plane learn who sent it?
3. In IRSA and in Pod Identity, who sends the pod's token to AWS, and to which service?
4. An instance type has 4 interfaces with 15 addresses each. How many pods fit with the default formula? How many addresses could prefix delegation offer, and which limit applies in a managed node group with 8 vCPUs?
5. Your subnets are nearly empty of free addresses. Why might prefix delegation make things worse?
6. You upgraded from 1.36 to 1.37 three days ago and want to go back. What must happen first, and what does not go back?
7. A new cluster has the EBS driver, but a claim without a class stays `Pending`. Why?
8. Which three things would you check if `kubectl get` works but `kubectl logs` times out?

> [!success]- Answers
> 1. The list shows RBAC permissions only. Access policies are a second authorization source, and either one can allow a request.
> 2. It contains a signed request to STS for `GetCallerIdentity`. The authenticator in the control plane sends the request to STS, and AWS answers with the identity that signed it. The authenticator then looks for the access entry.
> 3. IRSA: the SDK in the pod sends it to STS with `AssumeRoleWithWebIdentity`. Pod Identity: the SDK gives it to the agent on the node, and the agent sends it to the EKS Auth API.
> 4. 4 × (15 − 1) + 2 = 58 pods. Prefix delegation: 4 × 14 × 16 = 896 addresses. The managed node group caps the value at 110, because the instance has fewer than 30 vCPUs.
> 5. It takes addresses in blocks of 16 and keeps one block free, so lightly used nodes hold more addresses than before. The blocks must also be contiguous, and a nearly full subnet rarely has them.
> 6. The nodes that already run 1.37 must go back to 1.36 first, because a kubelet must not be newer than the API server. Add-on versions must fit 1.36. The data in etcd, add-ons and workloads do not go back.
> 7. New clusters have had no *default* StorageClass since version 1.30. Name a class in the claim, or create one with the default annotation.
> 8. The way from the control plane to the kubelet on port 10250: security groups, network ACLs, and whether the node is in a CIDR block that was added to the VPC only recently.

**Next:** [[02 - MicroK8s - What Differs]]
