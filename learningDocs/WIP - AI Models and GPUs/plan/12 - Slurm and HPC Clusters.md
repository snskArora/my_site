#ai-infra

# Plan: Slurm and HPC Clusters

> [!abstract] In one paragraph
> Slurm is the job scheduler of most scientific supercomputers and of many AI training clusters. HPC means high performance computing. A platform engineer from the Kubernetes world meets it as a different culture: batch jobs instead of services, users with a shell and a home directory, strict queues, and years of proven practice in running large synchronous jobs. This subseries teaches Slurm from the first job to operating a GPU cluster, and then the bridge between Slurm and Kubernetes. It comes after training, because the jobs it schedules are then familiar, and before reliability, because prolog scripts, node health and draining are the first tools of fleet care.

## After this you can

- Submit, watch, debug and account for jobs like an experienced user, including arrays, dependencies and multi-node GPU jobs.
- Build a cluster with controller, database, login and compute nodes, from packages, with configuration in Git.
- Explain why a job is pending and which setting would change it.
- Configure GPUs, topology and fair share so that large training jobs and small jobs can share a cluster.
- Run containers on Slurm with Pyxis and Enroot, and get MPI and NCCL to start correctly.
- Upgrade Slurm, survive the loss of the controller, and drain and return nodes safely.
- Compare Slurm, Kubernetes and Slurm on Kubernetes for a given organisation, with reasons and not by taste.
- Choose between self-managed EC2, ParallelCluster, AWS PCS and HyperPod for a Slurm cluster on AWS.

## What you need first

- The subseries [[09 - Networks for AI]], [[10 - Storage and Data for AI]] and [[11 - Training and Fine-Tuning]].
- [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]] and [[01 - The Scheduler - Queue, Cycle and Framework]] for comparison.
- [[02 - Containers from First Principles]] and [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] for namespaces and cgroups (kernel limits per process group).
- Assumes solid Python and Go. Compiled code is written in Rust. C++ appears only where a topic says so. Bash is used everywhere.

## Topics

### A. The world of HPC

Purpose: learn the vocabulary and the reasons behind it.

1. **What an HPC cluster is** **(core)**: login, compute, management and storage nodes, shared home and scratch, batch culture, allocations, bare metal, tightly coupled jobs; what cloud engineers usually misjudge.
2. **Slurm and Kubernetes side by side** **(core)**: job against pod, partition against node pool, known capacity against growing capacity, imperative scripts against desired state, users against service accounts; a translation table.
3. **The scheduler landscape** **(optional)**: PBS, LSF, Grid Engine descendants, Flux, HTCondor, Ray and cloud batch services; Slurm's history, licence and owner.

### B. Slurm as a user

Purpose: nobody can run a cluster they have never used.

4. **First jobs** **(core)**: `sbatch`, `srun`, `salloc`, `squeue`, `scancel`, `sinfo`, job script directives, output files, exit codes, time limits, interactive work.
5. **Allocations, steps and tasks** **(core)**: job, step, task, CPU per task, nodes against tasks, steps inside an allocation, step dependencies, `srun` as launcher, environment variables, signals before the time limit.
6. **Arrays, dependencies and requeue** **(core)**: parameter sweeps, limits on arrays, chains, singleton, requeue with checkpoint, heterogeneous jobs, `scrontab`.
7. **GPU jobs** **(core)**: requesting GPUs per node, task and job, binding, CPU and memory per GPU, visible devices, `torchrun` under `srun`, multi-node start, common mistakes that leave GPUs idle.
8. **The user environment** **(core)**: modules with Lmod, Spack and EasyBuild, Conda and uv on shared storage, small-file pain, shell start files, remote editors, Open OnDemand and notebooks.
9. **Why is my job waiting?** **(core)**: reason codes, `scontrol show job`, `sprio`, estimated start, reservations, limits, a decision tree.

### C. Architecture and installation

Purpose: know each daemon, file and trust relationship.

10. **The daemons** **(core)**: `slurmctld`, `slurmd`, `slurmstepd`, `slurmdbd`, `slurmrestd`, `sackd`; what happens from `sbatch` to a running process and back; message trees between nodes; state files.
11. **Identity and authentication** **(core)**: same users everywhere, SSSD and LDAP, MUNGE against Slurm's own key-based authentication, JSON web tokens for the API, clock sync, access to nodes only with a job (`pam_slurm_adopt`).
12. **Installing from packages** **(core)**: building packages with the right plugins, order of start, database setup, ports, log files, configless mode where nodes fetch the configuration, first checks.
13. **The configuration files** **(core)**: `slurm.conf`, `cgroup.conf`, `gres.conf`, `topology.yaml`, `slurmdbd.conf`, node and partition lines, include files, what needs a restart, validation, Git and review.
14. **Resource enforcement** **(core)**: select plugin, cores, memory, cgroup v2, device confinement, out-of-memory events, task affinity, temporary directories per job, process limits.
15. **A small practice cluster** **(core)**: containers on one host, virtual machines, small nodes; one real GPU; what each variant can and cannot show.

### D. Scheduling policy

Purpose: turn an agreement between people into settings.

16. **Partitions and QOS** **(core)**: overlapping partitions, defaults and limits, quality of service levels, preemption modes, grace time, debug queue, long jobs, node weights.
17. **Priority and fair share** **(core)**: multifactor priority, age, size, fair tree algorithm with a hand-calculated example, decay per resource, normalised shares, how users game it.
18. **Backfill and scheduler tuning** **(core)**: main and backfill cycle, why true time limits help everybody, scheduler parameters, `sdiag`, effects at thousands of jobs, starvation of large jobs.
19. **Accounts, limits and billing weights** **(core)**: associations, account trees, trackable resources (TRES), group limits, GPU minutes, weights for whole-node use, declarative account management.
20. **Reservations and maintenance** **(core)**: project reservations, floating and flexible ones, maintenance windows, draining for a date, power saving and cloud bursting in outline.
21. **Extending the scheduler** **(deep)**: job submit scripts in Lua, SPANK plugins in C, prolog and epilog order, site factors, REST API clients in Go, key-value metadata, licences and hierarchical resources.

### E. GPUs, topology and networks

Purpose: the part that decides training speed.

22. **GPUs as generic resources** **(core)**: GRES, automatic detection for NVIDIA, AMD and TPU, types, sharing with shards and MPS, MIG, core affinity, links between devices, draining one GPU, common misconfiguration.
23. **Topology-aware scheduling** **(core)**: tree, block, ring, torus and flat plugins, `topology.yaml`, switches and waiting time, segments, partition-level topology, automatic generation, check with a collective test.
24. **Rack-scale systems** **(core)**: NVLink domains as blocks, IMEX per job and channels, segment size choice, one broken node in a rack, cooperation of scheduler and fabric manager.
25. **InfiniBand, RoCE and EFA in jobs** **(core)**: locked memory limits, device access, environment for NCCL, per-job network keys through switch plugins, rank order against rail, testing after boot.
26. **MPI and PMIx** **(core)**: what MPI is, PMI2 and PMIx (the start-up protocol between scheduler and library), Open MPI, MPICH and Intel MPI, `srun` against `mpirun`, version matching, Hello World across nodes, typical hangs.

### F. Containers

Purpose: reproducible software without breaking the HPC model.

27. **Why HPC containers differ** **(core)**: no daemon, no root, host network, host drivers, shared storage, one image on a thousand nodes; user namespaces and their risks.
28. **Enroot and Pyxis** **(core)**: import, create, start, squash files, hooks for GPU and network, credentials, `srun --container-image`, caching on local disks, mounts, saving a container, multi-node MPI.
29. **Apptainer** **(core)**: image file format, build without root, GPU flag, bind paths, signing, MPI models, relation to Singularity.
30. **Native OCI support and others** **(deep)**: Slurm's OCI runtime integration, rootless Podman, Charliecloud, Sarus; choosing one standard for a site.

### G. Operating the cluster

Purpose: day-by-day work, from the first alarm to the major upgrade.

31. **Daily operation** **(core)**: node states and reasons, drain and resume, stuck and completing jobs, `scontrol`, `sacctmgr`, log reading, ticket patterns, routine scripts, user communication.
32. **Accounting and reports** **(core)**: `sacct`, `sreport`, efficiency per job, idle GPU detection, chargeback, database growth, purge and archive, backups.
33. **Node health** **(core)**: health check program, LBNL Node Health Check, prolog tests against background tests, GPU diagnostics, automatic drain with reason, return to service; hand-over to the reliability subseries.
34. **High availability** **(core)**: backup controllers, shared state directory and its latency, database outage behaviour, what jobs survive, failover test, load-balanced login nodes.
35. **Upgrades** **(core)**: version window, order of daemons, database conversion time, rolling compute nodes, plugins rebuilt for each version, rollback limits, rehearsal.
36. **Monitoring** **(core)**: built-in metrics endpoint, exporters, queue time, utilisation against allocation, scheduler health, job view that joins Slurm with GPU metrics.
37. **Security** **(core)**: threat model with shell users, `slurmctld` exposure, job scripts as code, container escape paths, multi-tenant limits, security releases, secrets in environment variables.
38. **Large scale behaviour** **(deep)**: message fan-out, timeouts, start storms on shared storage, controller tuning, step manager, one or several clusters, end of federation.

### H. Provisioning

Purpose: build nodes the way you build everything else: from code.

39. **Bare metal provisioning** **(core)**: PXE boot, stateless and stateful nodes, Warewulf, xCAT, MAAS, NVIDIA Base Command Manager, OpenHPC as a recipe collection, golden images, firmware settings.
40. **Configuration and drift** **(core)**: Ansible roles, image build pipeline, parallel shells, secrets, test cluster, canary nodes, kernel and driver updates under running jobs.
41. **Slurm on AWS** **(core)**: plain EC2, ParallelCluster, AWS Parallel Computing Service, SageMaker HyperPod with Slurm; who runs the controller, upgrades, EFA, FSx, Capacity Blocks, UltraServers with block topology, custom images, cost and exit.
42. **Slurm on Google Cloud, Azure and GPU clouds** **(deep)**: Cluster Toolkit and Cluster Director, Azure CycleCloud, managed Slurm at specialist providers; same requirement list for each.
43. **Hybrid and bursting** **(deep)**: power save plugins that start cloud nodes, data movement, identity across sites, when it is worth it.

### I. Slurm and Kubernetes together

Purpose: the decision many platform teams face now.

44. **Choosing** **(core)**: workload mix, users, scale, gang and topology needs, services beside batch, skills, tools; arguments that are outdated on both sides; a decision sheet.
45. **Slinky: Slurm inside Kubernetes** **(core)**: operator, node sets, login sets, controller and accounting, images, identity, storage, GPUs and RDMA in worker pods, drain and scale-in, upgrades of two systems at once.
46. **slurm-bridge and shared scheduling** **(deep)**: Slurm as scheduler for pods, supported workload types, static split against shared nodes, who owns the node state, limits.
47. **Other combinations** **(deep)**: Soperator and its shared root idea, Slurm beside Kubernetes on separate nodes, a common submit layer (SkyPilot, dstack, Flyte), Kueue features that replace Slurm habits, SUNK as a commercial example.
48. **Migration in both directions** **(core)**: job scripts to TrainJob or JobSet, fair share to quotas, shell users to other access, data paths, parallel operation, what users lose and gain, success criteria.
49. **Capstone: from policy to running cluster** **(core)**: written policy of three groups, configuration in Git, test jobs that prove each rule, failure drill, upgrade drill, operations handbook.

> [!tip] Stopping point
> Parts B to D and chapters 22, 23, 28, 31 to 35 are the minimum to run a cluster with confidence. All (core) chapters are the full stopping point. Read part I early if the choice between Slurm and Kubernetes is already on the table.

## Practice

Slurm itself needs no GPU. Almost everything here can be learned on small virtual machines; only speed and rack topology need rented hardware.

| Exercise | What it teaches | Fits 4 GB? |
|---|---|---|
| Cluster in containers on one host, then three virtual machines built with Ansible | Installation, daemons, configuration | Yes, no GPU needed |
| One real GPU as GRES, with shards for two small jobs, then try to use memory above the share | GRES, sharing and its weak isolation | Yes: two jobs with models of about 0.5 GB each |
| Fair share simulation: three accounts, scripted load, predicted order against real order | Priority arithmetic | Yes, no GPU needed |
| Fake nodes: many `slurmd` processes on one host with a drawn tree and block topology, submit segment requests | Topology logic | Yes, no GPU needed. Uses the multiple slurmd build option |
| Pyxis and Enroot with a PyTorch image, one-GPU fine-tune of a 135M model, checkpoint on signal and requeue | Containers and preemption | Yes: about 2.2 GB plus activations |
| MPI Hello World and ring program in Rust (with the `mpi` crate, to verify) over three nodes, with `srun` and PMIx, then break the version match | MPI start-up | Yes, no GPU needed |
| Kill the controller, the database and one node during jobs; then a rehearsed upgrade between two major versions | High availability and upgrades | Yes, no GPU needed |
| Exporter or idle-GPU reporter in Go against `slurmrestd` | API and accounting | Yes |
| Job submit rule in Lua and a small SPANK plugin in C | Extension points | Yes, no GPU needed |
| Slinky on a small Kubernetes cluster, same job on plain Slurm and as TrainJob | Comparison | Yes with one GPU worker |
| ParallelCluster or AWS PCS with two EFA GPU instances and an NCCL test, placed by topology | Real cloud cluster | No, needs two EFA-capable GPU instances. A CPU-only version teaches the provisioning part |

## Suggested format

A running project: one practice cluster that grows with each part, a policy document as its specification, runbooks for part G, and a debate-style comparison for part I. Reason: Slurm is learned by operating it, and most of its difficult settings only make sense when a policy asks for them.

NVIDIA's professional certifications for AI infrastructure and AI operations touch this area. Their published topic lists can be used as a check of coverage. They are optional.

## What moves fast

State checked on 2026-12-31.

- Slurm 26.11 is the current major version (26.11.2 and 26.05.7 were released on 2026-12-29). It upgrades directly from 26.05, 25.11 and 25.05.
- New in 26.11: draining a single GPU and a DEGRADED node state, plugins for AMD GPUs without the RSMI library and for TPUs, memory limits for shards through a new cgroup controller, a default segment size, key-value metadata. Federation is deprecated and refuses to start without an extra option. The step manager is planned as default in 27.05.
- 26.05 added ring and 3D torus topology plugins.
- SchedMD, the company behind Slurm, is part of NVIDIA. Watch licence, support and roadmap; no change of licence was checked here.
- Slinky: slurm-operator and slurm-bridge 1.3.0 (operator release 2026-11-19, Kubernetes 1.35 to 1.37, Slurm 25.11 or later, controller high availability added). Support for Kubernetes 1.38: to verify.
- Soperator 5.0.1 exists as an alternative operator. Differences to Slinky: compare again.
- AWS PCS supports Slurm 26.05 and 25.11 and gained in-place major upgrades in June 2026. ParallelCluster 3.16 uses Slurm 25.11 and dropped Amazon Linux 2 and the AWS Batch scheduler. HyperPod gained automatic and partition-level Slurm topology in 2026.
- Pyxis 0.24.0, Enroot 4.2.1, Apptainer 1.6.1, PMIx 5.0.12, Warewulf 4.7.3, OpenHPC 4.2.1.
- Kubernetes closes some gaps itself: gang and topology-aware scheduling are beta in 1.38, behind feature gates. This changes the arguments in part I.

## Boundaries

- Kueue, JobSet, gang scheduling and the Kubernetes scheduler: existing Kubernetes notes and GPUs on Kubernetes.
- Training frameworks, launch commands inside the job, goodput: Training and Fine-Tuning. HyperPod in depth is taught there; here only its Slurm side.
- Fabric design, NCCL and EFA internals: Networks for AI. Lustre and shared storage: Storage and Data for AI.
- Burn-in, Xid errors, repair automation: Reliability and Observability. Here only the hooks that Slurm offers.
- Power, cooling and buying hardware: Data Centres, Capacity and Cost.
- LDAP and identity basics: existing identity notes, for example [[sso-architecture]].

## Sources to start from

- [Slurm overview](https://slurm.schedmd.com/overview.html) and [Quick Start Administrator Guide](https://slurm.schedmd.com/quickstart_admin.html)
- [Slurm release notes](https://slurm.schedmd.com/release_notes.html) and [Upgrade Guide](https://slurm.schedmd.com/upgrades.html)
- [Topology Guide](https://slurm.schedmd.com/topology.html) and [Generic Resource Scheduling](https://slurm.schedmd.com/gres.html)
- [Multifactor Priority](https://slurm.schedmd.com/priority_multifactor.html) and [Fair Tree](https://slurm.schedmd.com/fair_tree.html)
- [Accounting and Resource Limits](https://slurm.schedmd.com/accounting.html), [Authentication Plugins](https://slurm.schedmd.com/authentication.html), [Metrics Guide](https://slurm.schedmd.com/metrics.html)
- [Containers Guide](https://slurm.schedmd.com/containers.html), [Enroot](https://github.com/NVIDIA/enroot), [Pyxis](https://github.com/NVIDIA/pyxis), [Apptainer](https://apptainer.org/docs/user/latest/)
- [MPI Users Guide](https://slurm.schedmd.com/mpi_guide.html) and [Open MPI documentation](https://docs.open-mpi.org/)
- [Slurm block scheduling on GB200 NVL72](https://developer.nvidia.com/blog/achieving-peak-system-and-workload-efficiency-on-nvidia-gb200-nvl72-with-slurm-block-scheduling/) and [NVIDIA IMEX guide](https://docs.nvidia.com/multi-node-nvlink-systems/imex-guide/index.html)
- [Slinky documentation](https://slinky.schedmd.com/) and [Soperator](https://github.com/nebius/soperator)
- [Slurm versions in AWS PCS](https://docs.aws.amazon.com/pcs/latest/userguide/slurm-versions.html) and [ParallelCluster document history](https://docs.aws.amazon.com/parallelcluster/latest/ug/document_history.html)
- [LBNL Node Health Check](https://github.com/mej/nhc) and [Warewulf](https://warewulf.org/docs/)
- [slurm-docker-cluster](https://github.com/giovtorres/slurm-docker-cluster) for a first practice setup
