#kubernetes #operations

# Putting It Together

> [!abstract] What you will learn
> - How to go from requirements to a cluster design, starting with the failure that the design must survive.
> - What a small cluster, a production cluster over three zones and a platform for many tenants look like when every choice is explained.
> - What each of these designs does not protect against, and which signal tells you to move to the next one.
> - Which decisions are expensive to change later, and why.
> - How to review a cluster and a workload before they go live, what counts as evidence, and how to accept a risk with an owner and an expiry date.
> - Which defaults look safe and are not.
> - How twelve published incidents happened, and which patterns repeat across them.

This part introduces no new mechanism. It uses the rest of the book to answer three practical questions: what should you build, is it ready, and how do such systems fail in practice? The first file works through three designs. The second turns the checklists of the whole book into a review. The third reads twelve incidents that the affected people published themselves. Much of this part is the author's judgement, and the files say where. It assumes the earlier parts, but not all of them at once: every decision, question and incident links to the file that explains the mechanism, so you can also start here and follow the links.

## Reading order

1. [[01 - Reference Architectures]]: which failure must your cluster survive, and what does that decide? Which choices can you not take back?
2. [[02 - Production Readiness Review]]: is this cluster, or this workload, ready for production? What evidence would convince you?
3. [[03 - Failure Case Studies]]: what broke, and why did nobody see it coming? Which of these incidents could happen in your cluster?

The three files follow the life of a system: design it, check it, learn from its failures. [[01 - Reference Architectures]] is about choosing, and [[02 - Production Readiness Review]] checks what was built. [[03 - Failure Case Studies]] refers to the question numbers of the review, so keep [[02 - Production Readiness Review]] at hand when you read it. Apart from that, each file can be read alone.

On a first pass, read the Summary of [[01 - Reference Architectures]] and then only the design that is closest to your own cluster, followed by the section on decisions that are expensive to change later. In [[02 - Production Readiness Review]], read the section for a review of one hour and the section on surprising defaults, and keep the two tracks for the day of the review. In [[03 - Failure Case Studies]], read the table of incidents and the patterns, then pick the stories that match your own worries. If you are about to create a new cluster, read the first file completely before you do.

## You are ready to move on when…

- You can name the failure that your cluster must survive, and the test that shows that it does.
- You can explain why failure domains come before replicas, and why copies are not a backup.
- You can say what your design does not protect against, and who has accepted that.
- You can list the decisions in your cluster that cannot be changed with a restart, and the reason for each.
- You can work out which Kubernetes versions all of your add-ons support.
- You can tell an object that exists from a behaviour that has been shown, and ask for the second.
- You can write a finding, and an exception with an owner and an expiry date.
- You can name several defaults that produce no error and still leave a gap.
- You can explain why a restart is a poor first repair, and why going back to the old version does not always help.
- You can tell the trigger of an incident from the weakness that was there before it.

## Where this part connects

- [[Kubernetes/02 Workloads/_landing]] explains the probes, budgets, resources and shutdown behaviour that the workload track asks about.
- [[Kubernetes/03 Networking/_landing]] covers the address ranges, network plugin and DNS that belong to the decisions for life, and that several incidents turn on.
- [[Kubernetes/04 Storage/_landing]] covers the storage choices, and what happens to data when a node or a zone fails.
- [[Kubernetes/05 Scheduling and Capacity/_landing]] covers spare capacity, priorities and autoscaling.
- [[Kubernetes/06 Security/_landing]] explains the controls behind the security questions and the tenancy models.
- [[Kubernetes/07 Internals/_landing]] explains why the components in the incidents behaved as they did.
- [[Kubernetes/08 Running Clusters/_landing]] covers high availability, upgrades, recovery and cost, which every design has to settle.
- [[Kubernetes/09 Observability and Troubleshooting/_landing]] has the procedures for the day when something fails in spite of the review.
- [[Kubernetes/11 Ecosystem/_landing]] covers delivery, add-ons and multi-cluster tools that the larger designs use.
- [[Kubernetes/12 Platforms/_landing]] shows what changes when a provider runs the control plane.
- [[Kubernetes/_landing]] is the entry page of the book, with the full list of chapters and the reading paths.

**Next:** [[01 - Reference Architectures]]
