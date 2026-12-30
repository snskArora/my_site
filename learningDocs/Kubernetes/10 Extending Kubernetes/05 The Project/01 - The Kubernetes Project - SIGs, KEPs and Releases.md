#kubernetes #extending #fundamentals

# The Kubernetes Project - SIGs, KEPs and Releases

> [!abstract] What you will learn
> - Who decides what in Kubernetes: the Steering Committee, special interest groups, working groups and the committees that work in private.
> - How an idea becomes a feature: the enhancement proposal, its metadata, graduation criteria and the production readiness review, read on one real proposal.
> - What alpha, beta and stable promise in practice, and where the promise is weaker than its name.
> - The v1.38 release cycle with its dates, what each freeze means for a user, and how long each release is supported.
> - How to read a changelog for upgrade risk, and what a changelog does not tell you.
> - Why the client library is `v0.38.0` when the cluster is `v1.38.0`, and how the code gets into its own repository.
> - How security fixes are prepared and announced, and which few sources to follow.

## Summary

Kubernetes is not run by one company. It is an open source project of the CNCF (Cloud Native Computing Foundation, the organization that holds the project's name and funds its infrastructure). Decisions are spread over many groups, and nearly all of them are written down in public repositories. For an operator this is useful: most changes that will affect a cluster are visible months before they ship.

Five facts carry most of this file:

1. **Technical decisions belong to special interest groups (SIGs).** The Steering Committee governs the project, but its charter says it should not keep technical responsibilities.
2. **A non-trivial feature needs a KEP**, a Kubernetes Enhancement Proposal. It states the design, the criteria for each stage, and the answers to a production readiness questionnaire. It is the best single document about any feature.
3. **There are about three minor releases a year.** Each gets about 12 months of normal patches and 2 months of maintenance. v1.38.0 came out on 2026-12-16 and reaches end of life on 2028-02-28.
4. **The changelog is the main upgrade document, but it is not complete.** Of the 30 feature gates that v1.38.0 removed, 9 are not mentioned in it at all (my comparison, shown below).
5. **Security fixes are prepared in private and announced on a mailing list and in a feed.** The changelog of a patch release may not say that an entry is a security fix.

> [!info] How current this is
> This file describes people and processes, which change faster than code. Everything was read on 2026-12-28. The sources and their commits are at the end. Names of current members are left out on purpose, because the lists change every year. Where a process document is likely to change, check its repository.

## How the project is governed

```mermaid
flowchart TD
  SC["Steering Committee: 7 elected members"]
  SC -->|"charters"| SIG["24 SIGs: own code, docs and processes"]
  SC -->|"charters, picks members"| COM["Committees: Code of Conduct, Security Response"]
  SC -->|"approves creation"| WG["9 working groups: discuss, own no code"]
  SIG -->|"divided into"| SUB["Subprojects: own directories and repositories"]
  SIG -->|"sponsor"| WG
  SUB -->|"OWNERS files"| CODE["Code, API, tests, docs"]
```

The counts are from `sigs.yaml` in the `kubernetes/community` repository at commit `fe52063599dd` (2026-12-23). That one file is the source for all the group pages.

### The Steering Committee

The Steering Committee has seven members. The members of the project who contributed enough in the past year elect them for two-year terms, with three or four seats open each year. At most one third of the members may come from one company. If a job change breaks that limit, members have to resign until it holds again.

Its charter gives it:

- the charters of all other groups, which means it decides who owns which area
- the governance rules and the values of the project
- the final word in non-technical disputes
- requests to the CNCF for money and support, and questions about the use of the name

The charter also says what it should not keep: "All technical responsibilities should be delegated to SIGs". A normal vote needs a majority of the seven seats (four), not of those present.

**Why it is built this way.** If a single body decided on features, the company with the most seats would decide the product. Delegation puts each decision near the people who maintain the code, and the company limit protects the body that does the delegating.

### Special interest groups and subprojects

A **SIG** (special interest group) is a permanent, open group that owns a part of the project. The governance document says that every identifiable part, such as a repository, a directory, an API, a test or an issue, is intended to be owned by some SIG. Anyone can join. Meetings are recorded and notes are public.

A SIG has two kinds of leaders:

| Role | Decides |
|---|---|
| Chair | How the group runs: meetings, communication, reports, tracking of its enhancements for a release |
| Tech lead | Technical matters: approves enhancement proposals, creates and closes subprojects, resolves conflicts between them |

The real work happens in **subprojects**. A subproject owns specific directories or repositories. For example, kubeadm is a subproject of SIG Cluster Lifecycle.

The grouping below is mine, to help you find the right group. The names are the official ones.

| Area | SIGs |
|---|---|
| API and storage of objects | API Machinery, Auth, etcd |
| Workloads and nodes | Apps, Autoscaling, Scheduling, Node, Windows |
| Infrastructure | Network, Storage, Cloud Provider, Cluster Lifecycle, Multicluster |
| Tools and signals | CLI, UI, Instrumentation |
| Across all components | Architecture, Scalability, Security |
| The project itself | Contributor Experience, Docs, K8s Infra, Release, Testing |

Two of them matter for almost every change. **SIG Architecture** owns the API conventions, the API review, the deprecation policy, the definition of conformance, the KEP process and the production readiness review. **SIG Release** owns the schedule and the production of releases.

### Working groups

A **working group** is temporary. It brings several SIGs together on one problem, such as device management or workload-aware scheduling. Its rules are strict: it must not own code, it has no authority ("only influence"), and it must have a goal at which it ends. Code that comes out of it is owned by a SIG.

For a user this means: a working group shows you where the project is heading, but a promise about a feature comes only from the KEP of a SIG.

### Committees

Some topics cannot be handled in public. **Committees** do not have open membership and do not always work in the open. Besides the Steering Committee there are two:

| Committee | Decides | How it is formed |
|---|---|---|
| Code of Conduct Committee | Reports about behaviour, and their consequences. The Steering Committee has delegated all of this authority to it | 5 members, elected by the Steering Committee for two years |
| Security Response Committee | Handling of reported vulnerabilities: severity, fix, date of disclosure | Nominated by its members, selected by the Steering Committee, at most 10 members |

### OWNERS files: who can approve a change

Governance reaches the code through files named `OWNERS`. Each applies to its directory and everything below it.

| Role | Command | Looks at |
|---|---|---|
| Reviewer | `/lgtm` ("looks good to me") | Quality and correctness of the code |
| Approver | `/approve` | Whether the change should be accepted at all: compatibility, API and flag conventions, effects on other parts |

A pull request (a proposed change on GitHub) needs both labels, and the approvals must cover every changed file through the nearest `OWNERS` files. Then a robot called Prow runs the tests again and merges. No person presses the merge button.

A directory can refuse the approvers of its parent with `no_parent_owners: true`. Two places in v1.38.0 use this to protect something important:

- `api/OWNERS`: the generated API description can be approved only by the group `api-approvers`. An API change also changes these generated files, so it cannot be merged without an API approver. The effect is my reading of the rule.
- `test/conformance/testdata/OWNERS`: the list of conformance tests can be approved only by `conformance-behavior-approvers`.

**Practical use.** To find out whom to ask about a piece of code, read the nearest `OWNERS` file. Its `labels` entry usually names the SIG. The way from a behaviour to its source file is shown in [[05 - Reading the Source - The Deployment Controller Line by Line]].

## From an idea to a feature: the KEP

A **KEP** is a directory in the repository `kubernetes/enhancements`, under the SIG that owns it. It holds two files: `README.md` with the design, and `kep.yaml` with metadata for tools. The number in its name is the number of a tracking issue in the same repository. One KEP follows a feature for its whole life. There is no new KEP for beta.

The project's rule for when you need one is "most non-trivial changes": most new features, major changes to existing ones, and anything controversial or wide-ranging. Bug fixes, refactoring and pure speed-ups normally do not need one. So the absence of a KEP does not mean that nothing changed.

```mermaid
flowchart LR
  I["Idea discussed with a SIG"] --> P["KEP merged as provisional"]
  P --> R["Design, test plan, graduation criteria"]
  R --> PRR["Production readiness review"]
  PRR --> IM["status: implementable"]
  IM --> A["Alpha: gate off"]
  A --> B["Beta: usually on"]
  B --> G["Stable: on, usually locked"]
  G --> X["Gate removed, about three releases later"]
```

Each step from alpha onwards goes through the same review again, in the release in which it happens.

### The status field

| `status` | Meaning in the process document (KEP-0000) |
|---|---|
| `provisional` | Proposed and being defined. The SIG accepts that the work must be done |
| `implementable` | The approvers have approved it for implementation |
| `implemented` | Implemented, no longer actively changed |
| `deferred` | Proposed, nobody is working on it |
| `rejected` | Will not go forward; kept as a record |
| `withdrawn` | Taken back by its authors |
| `replaced` | Another KEP took over |

> [!warning] A merged KEP is not a promise
> The template says it directly: a KEP that is merged is not necessarily complete or approved, and a `provisional` one is a working document. Do not plan around a `provisional` KEP.

### The sections, and which to read first

| Section | What an operator gets from it |
|---|---|
| Summary, Motivation, Goals, **Non-Goals** | What the feature will never do. Often the most useful half page |
| Proposal, Risks and Mitigations | The design in words |
| Design Details | API, algorithms, edge cases |
| Test Plan | How it is tested |
| **Graduation Criteria** | What had to be true for alpha, beta and stable |
| **Upgrade / Downgrade Strategy**, **Version Skew Strategy** | What happens in a cluster with mixed versions |
| **Production Readiness Review Questionnaire** | How to turn it off, how a rollout can fail, which metrics to watch |
| Implementation History | Which release did what |
| Drawbacks, **Alternatives** | Why it is not built the way you expected |

### Metadata: a target, not a result

Three fields in `kep.yaml` describe progress:

- `stage` is the stage the KEP aims at in the current development cycle.
- `latest-milestone` is the most recent release for which work was done. It can be the coming one.
- `milestone` lists the release for each stage. The template says "was, **or is targeted to be**".

This has a real consequence. KEP-5440, "Mutable Pod Resources for Suspended Jobs", has `stage: stable` and `milestone.stable: "v1.38"` in the repository at the end of December 2026. In the v1.38.0 source its gate `MutablePodResourcesForSuspendedJobs` is still in beta, with no entry for 1.38, and the release announcement does not list it as stable. The target was missed, and the metadata still shows the plan.

The `status` field is not reliable either. By my count, 13 KEPs have `stage: stable` and `latest-milestone` v1.38. Nine of them still say `implementable`, although most of those did ship as stable.

> [!warning] Where to look up the stage of a feature
> Use the KEP for the *why* and the *how*. For the stage in your version, use the feature list of that version in the source: `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` at the tag of your release.

### Production readiness review

A **production readiness review** (PRR) asks one question: can somebody who did not write this feature run it safely? The approvers come from a separate team in SIG Architecture. Their document explains why: a slightly "outsider" view finds items that the SIG missed. Since v1.21 it is blocking. Without an approval the KEP is not in the release, at any stage.

The questionnaire grows with the stage:

| Part of the questionnaire | Required from |
|---|---|
| Feature Enablement and Rollback: which gate, does it change defaults, can it be turned off, what happens when it is turned on again | Alpha |
| Rollout, Upgrade and Rollback Planning: how can a rollout fail, which metrics should trigger a rollback, was upgrade and downgrade tested | Beta |
| Monitoring Requirements, Dependencies | Beta |
| Scalability: new API calls, object sizes, resource use | Beta, encouraged at alpha |
| Troubleshooting: behaviour without the API server or etcd, known failure modes | Beta |

The approver for each stage is recorded in a small file under `keps/prod-readiness/<sig>/`.

**Rule of thumb:** before you use a beta feature in production, read this questionnaire. It takes ten minutes, and it is written for you. Why it helps: the authors had to name the ways in which it can fail. Test it on a feature you already know: check whether the failure you once met is listed.

## What alpha, beta and stable promise

The API side of the stages (versions, fields, deprecation rules) is in [[04 - The Kubernetes API - Objects, Groups and Versions]]. This section adds what the project's own documents require behind each word.

| | Alpha | Beta | Stable (GA, general availability) |
|---|---|---|---|
| Feature gate | Off | Usually on | On, usually locked |
| New built-in API version | Not served by default | Not served by default | Served |
| Support | May be dropped at any time without notice | Will not be dropped, details may change | Stays for many later versions |
| Advice in the documentation | Short-lived test clusters only | Only non-business-critical uses | Any use |
| Must be complete? | No | Yes: function, security, monitoring and tests | Only feedback from beta is left to resolve |
| Conformance tests | No | No | Required for non-optional features |

Three details are easy to miss.

**Beta is the moment of change.** Since KEP-5241 (in force since v1.34), everything about function, security, monitoring and tests must be complete before a gate is on by default. The only criterion left for stable is that problems found during beta are resolved, and that step should bring no significant change. The reasoning in the KEP: a gate that is on by default is on in every production cluster in the world. So your attention belongs to the release in which a gate turns on, not to the one in which it becomes stable.

**The documentation advises against beta for critical use, and beta gates are on in your cluster anyway.** Both are true. A gate that is on often only *allows* the use of a new field, and then you decide. But some gates change behaviour without your action.

**"Beta" can be off, and "stable" can be unlocked.** In the v1.38.0 feature list, with default settings, 15 of 117 beta gates are off, and 9 of 58 stable gates can still be switched (my count). `GenericWorkload` is an example of the first, `MutatingAdmissionPolicy` of the second.

### The life of a feature gate

The contributor guide on feature gates gives the reason for the usual path: a gate exists to make a new feature harmless quickly. It is not a long-term setting.

1. **Alpha:** `Default: false`.
2. **Beta:** usually `Default: true`, and you can turn it off. The KEP template recommends at least two releases between beta and stable, because back-to-back releases leave no time for feedback.
3. **Stable:** `LockToDefault: true`. Setting it to `true` still works. Setting it to `false` is an error.
4. **Removed:** after it has been locked for three releases. From then on, *any* mention stops the component.

The arithmetic for step 4: components can emulate the three previous releases. A gate locked in version X must therefore stay known until X+3 can no longer emulate a version in which it was unlocked.

| Gate | Locked in | Earliest removal | What happened |
|---|---|---|---|
| `DynamicResourceAllocation` | 1.35 | 1.38 | Removed in v1.38.0 |
| `DRADeviceTaints` | 1.38 | 1.41 | The changelog plans v1.41 |
| `StrictIPCIDRValidation` | 1.38 | 1.41 | Derived from the rule |

The Kubernetes Deprecation Policy, which is the promise to users, says less: a gate must keep working for at least 6 months or 2 releases after the feature becomes stable. Plan with the promise, not with the habit.

## API review and the rules for API changes

Every change to a core API needs an **API review**, on top of the SIG's own review. "API" is meant broadly here. The process document lists resource types and their validation, but also configuration files, flags, webhook formats and the kubelet's HTTP API. The review exists because a mistake in a stable API stays for years.

The rules come from "Changing the API" in the community repository. An API change is compatible if:

1. any call that worked before still works
2. any call that does not use the change behaves as before
3. a call that uses the change does no harm on a server that does not know it
4. the object can be converted between versions and back without loss
5. existing clients do not need to know about it, even when others use it
6. the API server can be rolled back without effect on objects that do not use the change

Two rules follow that explain a lot of what you see in Kubernetes:

- **A new field in a stable API starts as alpha.** While the gate is off, the API server removes the field from new objects, but keeps it in objects that already have it. One release later, at beta, the older server in a mixed cluster then does not destroy the data. This is why a field you set can disappear without an error.
- **Validation can normally not become stricter**, because rule 1 forbids it. Where it must, for example for security, the project uses **ratcheting**: a bad value that is already stored may stay, but a new or changed value must be good. The next section shows a real case.

The machinery behind this (conversion, defaulting, strict decoding) is in [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]. The rules also apply well to your own types ([[01 - Custom Resources and CRDs]]).

The review takes time. The process document expects a first review after about three weeks and a decision after about six. Late requests miss the release.

## The release cycle

### The v1.38 cycle with its dates

A cycle lasts about 15 weeks. The dates are from the release directory `releases/release-1.38` of the repository `kubernetes/sig-release` (commit `63bdcf7`, 2026-12-16). Deadlines are given in "Anywhere on Earth" time: a day ends when it has ended in the last time zone.

| Date (2026) | Event | What it means for the project | What it means for you |
|---|---|---|---|
| 31 August | Start | The new release team begins | |
| 22 September | KEP Readiness Deadline | No new KEP may join. A production readiness approver is assigned | The list of candidates is closed |
| 29 September | **Enhancements Freeze** | KEPs must be `implementable`, with test plan, criteria and approved readiness review | You can read what is *planned*. Much of it will still slip |
| 4 November | Feature Blog Freeze | List of planned feature articles is closed | |
| 16 November | **Code Freeze** and **Test Freeze** | Only fixes for release-blocking problems are merged | The content is now nearly final. Start reading |
| 23 November | Deprecations and Removals article | Published on the Kubernetes blog as "Sneak Peek" | First official list of what will break |
| 3 December | Release branch, v1.38.0-rc.0, **Docs Freeze** | Documentation must be ready to merge | A release candidate you can test |
| 9 December | v1.38.0-rc.1 | | Last chance to report a regression before the release |
| 16 December | **v1.38.0**, Thaw | The main branch opens for v1.39 | Combined changelog and release article appear |

From Code Freeze to the release there were 30 days. For planning, those 30 days are your early warning.

The dates above are the plan. The GitHub release pages show small shifts for the pre-releases: alpha.1 was planned for 23 September and published on 29 September, alpha.3 for 21 October and published on 28 October, beta.0 for 4 November and published on 6 November. The final release was on time.

> [!info] A name that changed
> The deadline one week before Enhancements Freeze was called "PRR Freeze" until v1.37. Since v1.38 it is the "KEP Readiness Deadline". Older articles use the old name.

**Why freeze at all.** Without a freeze, new code would arrive as fast as old problems are fixed, and the tests would never be green for long enough to trust them. The rule for the end is simple: jobs on the *blocking* dashboard should have at least three successive green runs when the decision is made.

**Exceptions.** A team that misses a deadline can ask for one, within three days (24 hours for Docs Freeze). The criteria are low risk, a short time (three days or fewer is reasonable) and an early request. The default answer to a missed deadline is the next release, four months later. A feature that is half done after Code Freeze can also be **pruned**: turned off, put behind an alpha gate, or reverted.

### The release team

Each release has a new team of volunteers. For v1.38 the roles were:

| Role | Task |
|---|---|
| Release Team Lead | The schedule and the final decisions |
| Enhancements | Tracks every KEP against the deadlines |
| Release Signal | Watches tests and open bugs. It took over the former CI Signal and Bug Triage roles |
| Docs | Documentation deadlines and the release notes |
| Communications | Release article and feature articles |
| Branch Manager | Creates the branch and builds the releases. This person is a Release Manager, from a permanent group |

Each role has "shadows", who learn it by doing and can lead it later. This is one of the common ways into the project.

### Patch releases and support

A minor release gets patches about once a month. The support period has two parts:

| Phase | Length | What is fixed |
|---|---|---|
| Standard | about 12 months | Security problems, regressions, critical bugs |
| Maintenance mode | about 2 months | Vulnerabilities with a CVE number, dependency problems, critical problems in core components |
| End of life | | Nothing |

A **CVE** is an entry with a unique number in the public list of known vulnerabilities.

State on 2026-12-28, from the project's schedule file:

| Release | Released | Maintenance mode from | End of life | Latest patch |
|---|---|---|---|---|
| 1.38 | 2026-12-16 | 2027-12-28 | **2028-02-28** | 1.38.0 |
| 1.37 | 2026-08-26 | 2027-08-28 | **2027-10-28** | 1.37.4 |
| 1.36 | 2026-04-22 | 2027-04-28 | **2027-06-28** | 1.36.8 |
| 1.35 | 2025-12-17 | 2026-12-28 | **2027-02-28** | 1.35.12 |
| 1.34 | | | 2026-10-27 (ended) | 1.34.13 |

The next patches of all four are planned for 2027-01-12.

Two notes for reading this table. The published dates of patches are *targets*. The patches of October 2026 had the target 13 October and appeared on GitHub on 28 October. And several documentation pages say that the project maintains the three most recent minor releases, while the schedule lists four. The fourth is the one in its last two months.

**What gets into a patch release.** A fix goes to the main branch first and is then **cherry-picked**, which means copied, to every supported branch. The rules allow only security fixes, regression fixes, critical bugs (data loss, memory corruption, crash, hang), what is needed for critical dependency updates, and test fixes. Bugs that occur only with an alpha gate turned on do not qualify. So a bug that annoys you may be fixed only in the next minor release, and this is by design: a patch must be safe to install without study.

Yearly support exists since v1.19. KEP-1498 gives the reason: a survey in 2019 found that about a third of the users ran production clusters on versions that were out of support. The KEP extended the period from 9 to 14 months, "12 months of support and 2 months of upgrade period". It also states two limits: the project does not maintain forks of its dependencies, and it does not plan long-term releases there. Longer support is sold by vendors.

How far components may differ in version, and in which order to upgrade, is in [[06 - Upgrades, Version Skew and API Deprecations]].

## Reading a changelog for upgrade risk

### Where the text comes from

Every pull request with an effect that a user can see must contain a release note, written by its author. If a user has to act, the note must contain the words "action required". A tool collects the notes, the Docs team edits them, and the result is a file `CHANGELOG/CHANGELOG-1.38.md` in `kubernetes/kubernetes`. The same notes can be searched at relnotes.k8s.io.

It follows that a changelog is as good as the notes. A change whose author wrote "NONE", or did not think of you, is not there.

### Structure of the file

| Part | Content |
|---|---|
| `# v1.38.0`, `# v1.38.1`, ... | One section for each release, newest first |
| Downloads | Checksums. Skip it |
| Changelog since ... | Tells you the version it is compared with |
| **Urgent Upgrade Notes** ("No, really, you MUST read this before you upgrade") | Notes marked as "action required", and some others |
| Changes by Kind | Deprecation, API Change, Feature, Bug or Regression, Other and more |
| Dependencies | Go modules that changed |

> [!warning] Read the file on the main branch, not at the release tag
> In the source at the tag `v1.38.0`, the file has only the sections of the pre-releases (alpha.1 to rc.1), each compared with the one before. The combined section "Changelog since v1.37.0" was added after the tag, by the commit `f8bb337` of the same day. It is more than a merged copy: it marks 14 entries as urgent, while the pre-release sections together marked 9. The five others were there, but in ordinary lists.

### A worked pass over v1.38.0

The combined section has about 500 entries. Read it in this order.

**1. Urgent Upgrade Notes: 14 entries, read all.** Sort them by the question "is this me?" The table is my summary.

| Entry | Affects you if |
|---|---|
| The gates `PodSchedulingReadiness` and `SeparateTaintEvictionController` are removed | they are in your configuration |
| `DRADeviceTaints` and `DRADeviceTaintRules` are locked | you set them to `false` |
| The kubelet refuses to start with a subordinate ID range that ends at or past 4294967295, or with a pod that has such a range on record | you use user namespaces for pods |
| The library `go-jose` is updated. RSA keys above 4096 bits are rejected | your OpenID Connect provider signs with such a key: its users can no longer log in |
| Env files: `KEY='value'#suffix` is now an error | you use `fileKeyRef` with such a line: the container may not start |
| Memory metrics on Windows now report committed memory | you have Windows nodes with alerts or autoscaling on memory |
| Labels of two scheduler metrics are renamed, two webhook metrics are replaced | your dashboards use them |
| `DRANodeAllocatableResources` changes a status field | you turned that alpha gate on |
| Four entries about scheduler plugin interfaces and the module path of `cel-go` | you compile Go code against Kubernetes |

Many entries will not concern you. But the one about key sizes shows why you read them all: it hides behind the name of a library, and it can lock out every user.

**2. Deprecation: 2 entries.** This section is short, and that is misleading. Deprecations and removals are mostly somewhere else, because an entry is sorted by the kind of the pull request. The removal of `metrics.k8s.io/v1alpha1` and of `apidiscovery.k8s.io/v2beta1` is under "API Change". So search the *whole* section for `remov`, `deprecat`, `no longer`, `locked` and `reject`.

**3. Feature gates: search, do not read.** The announced removals are spread over "Urgent", "API Change" and "Other (Cleanup or Flake)". And they are not all there:

> [!warning] The changelog does not list every removed gate
> I compared the feature lists of v1.37.0 and v1.38.0. 30 gates are gone. Nine of these names do not appear anywhere in the v1.38.0 section: `DisableAllocatorDualWrite`, `JobManagedBy`, `MultiCIDRServiceAllocator`, `NFTablesProxyMode`, `PreferSameTrafficDistribution`, `RecursiveReadOnlyMounts`, `ServiceAccountTokenJTI`, `ServiceAccountTokenNodeBinding` and `ServiceAccountTokenNodeBindingValidation`. A tenth, `InPlacePodVerticalScaling`, appears only in an unrelated bug fix. A component that still has any of them in its configuration stops with `unrecognized feature gate: NAME`.

The reliable method is a comparison of the two lists, not a search in the changelog:

```bash
F=test/compatibility_lifecycle/reference/versioned_feature_list.yaml
B=https://raw.githubusercontent.com/kubernetes/kubernetes
curl -sSfL $B/v1.37.0/$F | grep '^- name:' | sort > old.txt
curl -sSfL $B/v1.38.0/$F | grep '^- name:' | sort > new.txt
comm -23 old.txt new.txt   # gates that no longer exist
```

Then search your configuration for each name. The complete list for this upgrade is in [[06 - Upgrades, Version Skew and API Deprecations]].

**4. Defaults that changed.** Search for `enabled by default`. In this release one line says that `ConsistentGetFromCache` is new, in beta and on: the API server now reads the current object from its cache when it processes an update. You do nothing, and yet a central path of the API server is different. Note such lines. They are the first suspects if something is odd after the upgrade.

**5. API Change: 99 entries. Skim for your kinds.** Most are new alpha fields. The dangerous words are "changed validation", "required" and "reject".

**6. Bug or Regression: 232 entries. Search for the names of what you run.** A fix is also a change. For example, a rolling update of a StatefulSet now counts unavailable pods differently when `partition` is set.

**7. Everything between.** If you go from 1.36 to 1.38, the 1.37 file is part of your reading, including its patch releases.

### Patch releases have changelogs too

A patch should be safe, but that does not mean that nobody has to act. The section for v1.37.3 has its own Urgent Upgrade Notes: it brought the user namespace fix from the table above, with a kubelet that refuses to start on a node with a wrong ID range. An automatic patch upgrade would have found that out on the node. Read the few lines of each patch.

## Staging repositories, and why client-go has other numbers

Kubernetes is developed in one large repository, `kubernetes/kubernetes`. Other programs need parts of it as libraries: the API types, the client, the code of the API server. Importing the whole repository would be heavy, and it is not meant to be imported.

The solution is the directory `staging/src/k8s.io/`. In v1.38.0 it contains 35 Go modules, among them `api`, `apimachinery`, `client-go`, `apiserver` and `kubectl`. This is the only place where that code is edited. Inside the big repository the Go tools resolve `k8s.io/client-go` to the directory next door, through a workspace file (`go.work`) and `replace` lines in `go.mod`.

A robot, the **publishing bot**, copies each directory to its own repository:

1. It reads `staging/publishing/rules.yaml`. For each destination the file lists the branches, the source directory, the other staging modules it depends on, and a test. For `client-go` the test is to build it and run its tests.
2. It takes the new commits of `kubernetes/kubernetes` and keeps the parts that touch the directory. Each published commit records its origin in a line `Kubernetes-sha: ...`.
3. It rewrites the dependencies. In the source, `client-go` asks for `k8s.io/api v0.0.0`, a placeholder. In the published module at `v0.38.0` the same line says `k8s.io/api v0.38.0`.
4. It adds tags.

The production configuration makes the bot wait 14,400 seconds (four hours) between runs, so a merged change appears some hours later, not at once. You cannot send changes to the published repositories. Their pull request template says so.

### The version numbers

For each Kubernetes tag `v1.x.y`, the bot creates two tags in each published repository. They point to the same commit:

| Tag | For |
|---|---|
| `kubernetes-1.38.0` | People who want to recognize the release |
| `v0.38.0` | Go modules |

**Why `v0` and not `v1`.** The README of `client-go` states it: "The `v0.x.y` tags indicate that go APIs may change in incompatible ways in different versions." In semantic versioning, major version 0 makes no promise of compatibility. This is about *Go functions and types*, not about the HTTP API. The HTTP API is stable: an older client works with a newer server. But your Go code may not compile after you change the minor version of the library. The v1.38.0 changelog has several examples, such as `metav1.FieldsV1`, whose `Raw` field can no longer be read directly by default.

**Consequence:** all `k8s.io/*` modules in your `go.mod` should have the same minor version, because they were built and tested together. Which client works with which cluster is in [[02 - Programming Against the API - client-go and Friends]].

## Testing and conformance in outline

| Kind | Where | Tests |
|---|---|---|
| Unit | Next to the code | One package |
| Integration | `test/integration` | Real API server and controllers with special settings, without a full cluster |
| End to end (e2e) | `test/e2e`, `test/e2e_node` | A whole cluster or node |
| Conformance | A marked part of the e2e tests | What every Kubernetes must do |

Jobs run before a merge (presubmit) and on a schedule (periodic). The results are public at testgrid.k8s.io. The dashboards `sig-release-master-blocking` and `sig-release-1.38-blocking` are the ones that can stop a release.

**Conformance** is the definition of "this is Kubernetes" in the form of tests. SIG Architecture approves each test. The list for v1.38.0, `test/conformance/testdata/conformance.yaml`, has 467 entries. A test qualifies only if it covers a stable, non-optional feature, needs no alpha or beta API, works on every provider, needs no direct access to the kubelet, and has run without flakes for at least two weeks. That is the same rule from two sides: a stable, non-optional feature *needs* conformance tests, and only such a feature may *have* them.

So conformance says nothing about optional parts such as the enforcement of network policies. What the certificate is worth when you choose a distribution is in [[10 - Cluster Lifecycle Tools and Distributions]].

## Security fixes: the private path

### The process

1. **Report.** A finder uses the bug bounty program on HackerOne or writes to security@kubernetes.io. The documentation promises an acknowledgement and analysis within 3 working days.
2. **Fix team, first 24 hours.** One committee member leads. Engineers are chosen with the help of the `OWNERS` files.
3. **Fix, days 1 to 7.** The team rates the severity with CVSS (a standard score from 0 to 10), assigns a CVE number and develops in private repositories. The committee can assign the numbers itself. Below a score of about 7.0 the fix may be made in public, without mentioning the security aspect.
4. **Advance notice.** A private list of distributors gets the patches at least 7 days before publication. Members must run a certified distribution and accept an embargo, which means silence until the date. A provider may patch a fully hosted API server before that date, if users have no access to the binary.
5. **Release day.** The patches go to all supported branches, releases are built, and the announcement goes out. The recommended time is 16:00 UTC, not on a Friday.

The times are suggestions. If a problem is already public, everything becomes "as soon as possible". Critical and high problems *typically* get an extra release; medium and low ones wait for the next monthly patch.

**Why a private phase, and its price.** A public fix is also a description of the hole. Without the private phase, attackers would have the patch before most users have a build. The price is that some companies know earlier than you.

### How you hear about it

| Channel | Use |
|---|---|
| Mailing list `kubernetes-security-announce` | The documented channel, for security and major API announcements. Everyone who runs a cluster should be on it |
| Official CVE feed (JSON and RSS, in beta since v1.27), at /docs/reference/issues-security/official-cve-feed/ | For tools. 102 entries on 2026-12-28 |
| Tracking issue in `kubernetes/kubernetes` with the label `official-cve-feed` | The details: "Am I vulnerable?", affected and fixed versions, mitigation, detection |
| `oss-security` list, `#announcements` on Slack, discuss.kubernetes.io | Copies |

The feed covers more than the core. The newest entries on that day were about a Cluster API provider. An entry can also describe something that will not be fixed: in June 2026 the project corrected the records of three old CVEs, which wrongly named a fixed version, to say that all versions are affected. It warned that scanners may start to report them.

> [!warning] A patch changelog may not say that a fix is a security fix
> On 2026-12-08 the project announced two vulnerabilities rated High, CVE-2026-126533 (garbage collector) and CVE-2026-124275 (API server). Both are fixed in v1.37.4, v1.36.8 and v1.35.12. On 2026-12-28 the changelog of v1.37.4 listed both changes under "Bug or Regression", without the CVE numbers and without a severity. One entry reads "A parsed client-go JSONPath template is safe to evaluate from multiple goroutines". If you decide by the changelog alone whether a patch is urgent, you miss this. Decide by the announcements.

The two also show who is left out. The announcements state that the code has been affected since at least v1.11 and v1.12, "so unsupported versions are also affected". The fix exists only for supported ones. This is the practical meaning of "end of life". How such problems fit into an attack is in [[01 - The Kubernetes Threat Model and Attack Paths]].

## Following what will affect you

You do not have to follow the project. You need a few sources at the right time.

| When | Source | Time needed |
|---|---|---|
| Always | `kubernetes-security-announce` by email | Minutes per month |
| Always | `kubernetes-announce` by email: releases | Minutes per month |
| Monthly | Changelog section of the new patch, from "Changelog since" to "Dependencies" | 10 minutes |
| About 3 weeks before a release | The "Sneak Peek" article: planned deprecations and removals | 15 minutes |
| Release day | The release article, sections on deprecations and removals | 20 minutes |
| Before your upgrade | The combined changelog, as in the worked pass; the Deprecated API Migration Guide; comparison of the gate lists | Half a day |
| For a feature you depend on | Its KEP, and its tracking issue in `kubernetes/enhancements` | Subscribe once |
| Twice a year | The end-of-life dates on the Patch Releases page, against your upgrade plan | 5 minutes |

The minutes are my estimates.

The Sneak Peek is a forecast from before the release. It can be wrong: the one for v1.38 announced a change to the kubelet's `cgroupDriver` setting that is not in v1.38.0 ([[06 - Upgrades, Version Skew and API Deprecations]]). Treat it as a list of things to check.

Your own API server is also a source. It returns a `Warning` header for deprecated APIs, and the metric `apiserver_requested_deprecated_apis` shows which are in use, with the release that removes them in the label `removed_release`.

## Contributing in outline

You can influence what affects you, and the smallest steps are often the most effective.

1. **Report a bug well.** State the version, the steps, and what you expected. Add the SIG with `/sig <name>` in a comment, so that the owners see it.
2. **Give feedback on beta features.** Stable requires that the problems found in beta are resolved. A comment on the tracking issue while a feature is in beta counts more than a complaint afterwards.
3. **Test release candidates**, and report regressions between Code Freeze and release. In those weeks they get the most attention.
4. **Improve the documentation**, in `kubernetes/website`.
5. **Send code.** Sign the contributor license agreement (CLA), a legal statement that you may give this code. Talk to the SIG first. Issues with the label `good first issue` come with help. The contributor guide says that pull requests which only fix linter warnings are often not worth the effort for the reviewers.

The steps of responsibility are member, reviewer, approver and subproject owner. To become a member you need several contributions and two sponsors from different companies. A reviewer must have been a member for at least three months.

For a larger change, count backwards. For a new alpha field in the release after v1.38, the KEP has to be ready about three weeks after the cycle starts. The discussion with the SIG has to come before that. The same field is beta one release later at the earliest, and stable two releases after that if the KEP follows the template's advice. With v1.39 as the first release this means v1.40 and v1.42: about a year from the first to the last (three steps of four months).

## Worked examples

> [!info] How these examples were built
> The first and the third are read from public files, with the commits given at the end. The second is arithmetic on published dates. Nothing was run on a cluster.

### Example 1: one KEP from proposal to stable

KEP-4858, "IP/CIDR Validation Improvements", is owned by SIG Network. It became stable in v1.38 and can affect an upgrade. A **CIDR** is a notation for an address range, such as `192.0.2.0/24`.

**The metadata** (shortened from `keps/sig-network/4858-ip-cidr-validation/kep.yaml`):

```yaml
title: IP/CIDR Validation Improvements
kep-number: 4858
owning-sig: sig-network
participating-sigs:
  - sig-api-machinery
status: implemented
creation-date: 2024-09-18
stage: stable
latest-milestone: "v1.38"
milestone:
  alpha: "v1.33"
  beta: "v1.36"
  stable: "v1.38"
feature-gates:
  - name: StrictIPCIDRValidation
    components:
      - kube-apiserver
disable-supported: true
metrics: []
```

What this tells you in a minute: one gate, in the API server only. It took 27 months from the proposal to stable. It was on by default from v1.36, so *that* was the release with the risk. There is no metric for it.

**The problem.** Kubernetes accepted addresses such as `012.000.001.002`. Go code read this as `12.0.1.2`. Much code based on the C library reads the leading zero as octal and gets `10.0.1.2`. A check in one program and the use in another could then mean different addresses.

**The conflict with the API rules.** Stricter validation breaks rule 1: a call that worked would fail. The rules allow exceptions for security. The KEP limits the damage with ratcheting: an old bad value in an object may stay as long as an update does not change it.

**The Non-Goals** save you a wrong assumption. The KEP does not repair old values in etcd, does not cover flags or configuration files, and does not let you correct a bad value in an immutable field such as a Service's `clusterIP`.

**The path:**

| Release | Stage | What happened |
|---|---|---|
| v1.27 | before the KEP | Services return warnings for such values |
| v1.33 | Alpha, gate off | Warnings for the other kinds too |
| v1.36 | Beta, gate **on** | New bad values are rejected. You can still turn it off |
| v1.38 | Stable, locked | It can no longer be turned off |

**The readiness questionnaire** contains the answer an operator needs. To "How can a rollout fail?" it says: if an object with a bad address has to be created again. Its example is a DaemonSet whose template has a bad address in `dnsConfig.nameservers`. The DaemonSet object stays valid. But when a pod has to be replaced, for example during a rollout or after a drain, the controller creates a new Pod. That Pod is a *new* object, and the API server rejects it. To "Is there a metric?" it says no.

**From the KEP to an action.** Before v1.36, or at the latest before v1.38, search the templates for leading zeros and `::ffff:`. That is also the advice in the v1.38 release article.

**What the record shows about the process.** The Implementation History ends with the beta in v1.36. Nobody added a line for v1.38. The metadata, the gate list and the changelog all confirm the stable stage. Single sources in a volunteer project have gaps, so use two.

### Example 2: when does an upgrade plan break?

A team runs v1.35.12 on 2026-12-28 and upgrades once a year, in February.

- v1.35 reaches end of life on 2027-02-28. From today only maintenance fixes arrive.
- On 2027-02-01 the team goes to the newest release, v1.38. A control plane moves one minor version at a time, so this is three upgrades: 1.36, 1.37, 1.38.
- v1.38 reaches end of life on 2028-02-28. The next yearly date, February 2028, is just in time.

The plan works, but its margin is less than four weeks. If the team had stopped at v1.37, support would have ended on 2027-10-28, about three months before the next date. So a yearly rhythm works only if you go to the *newest* release each time, and early in its life.

General form: a release is supported for about 14 months. If you upgrade every 12 months to a release that is already *n* months old, it still has 14 - *n* months. So *n* must be at most 2. Here *n* is about 1.5 months.

### Example 3: is this patch urgent?

On 2026-12-09 a team sees v1.37.4. Its clusters run v1.37.3.

1. **Changelog:** one dependency update that names CVE numbers, and four bug fixes. No urgent notes. This looks like a routine patch.
2. **Announcement list:** two messages of 2026-12-08, both rated High.
3. **"Am I vulnerable?" for CVE-2026-126533:** common setups are affected, including clusters built with kubeadm. A user who can create objects and controls some Service, Pod or Node may obtain the token of the garbage collector, which can read every Secret.
4. **Decision:** many teams share this cluster, so users with these rights exist. The team does not wait for its monthly date. The control plane is upgraded first, because the fix is in kube-controller-manager and kube-apiserver. Nodes follow in the normal rhythm.
5. **Until then:** the announcement contains a ValidatingAdmissionPolicy that blocks the attack.

The changelog answered "what changed". Only the announcement answered "how soon".

## Good practice

- **Subscribe to `kubernetes-security-announce` with a team address.** *Documented* as the channel for security announcements. A personal address leaves with the person.
- **Decide on a minor release after reading, not on the release day.** *Rule of thumb.* The first patch release usually follows within weeks and fixes what early users found. Test: count the entries under "Bug or Regression" in the first patch of the last three releases.
- **Record the reason for every feature gate you set,** with its KEP number. *Rule of thumb.* A gate is temporary by definition, and somebody has to know when to remove it. Test: ask for the reason of any gate in your configuration.
- **Do not set gates to `true` that are on by default.** *Rule of thumb.* The line has no effect today and stops the component in the release that removes the gate.
- **Use alpha features only in clusters you can delete.** *Documented* on the Feature Gates page. An alpha API can disappear without a way to migrate.
- **Compare gate lists by tool.** *Rule of thumb*, from the nine missing names above. Test it on your next upgrade.
- **Quote a KEP together with a version.** *Rule of thumb.* A KEP describes a feature over years, and the text changes. State the stage from the feature list of the version you run.
- **Plan upgrades from the end-of-life date backwards.** *Rule of thumb.* The date is fixed long in advance, your free weeks are not.
- **Give feedback during beta.** *Documented:* the Feature Gates page asks for it and says that changes may not be practical later.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A component stops after an upgrade with `unrecognized feature gate: NAME`, and the changelog says nothing | The gate was removed without a release note | Remove it from the configuration. Compare the feature lists before the next upgrade |
| `cannot set feature gate NAME to false, feature is locked to true` | The feature became stable in this release | Remove the entry. If you needed it off, read the KEP for another setting |
| A feature "stable in v1.38" according to its KEP is missing or in beta | `kep.yaml` shows the target | Check the feature list of the release tag |
| The changelog in the source archive has no section for the final release | It is added after the tag | Read the file on the main branch |
| A DaemonSet is healthy, but its pods cannot be created again after an upgrade | Ratcheting: the old object may keep a bad value, a new Pod may not | Correct the template |
| Users cannot log in after the control plane upgrade, although nothing about authentication was in your notes | An urgent note named only a library (`go-jose`, key size) | Read all urgent notes, also those about dependencies |
| The scanner suddenly reports an old CVE for every version | The record was corrected to "unfixed" | Read the tracking issue. Apply the mitigation it gives |
| A bug is fixed on the main branch but not in your release | It does not qualify for a cherry-pick, or nobody asked for one | Ask on the pull request with a reason, or upgrade |
| Go code does not compile after a `client-go` update | Go APIs may change in every `v0.x` minor version | Read the API Change entries. Move all `k8s.io/*` modules together |
| Compile errors *inside* `k8s.io` packages, not in your code | Modules of different minor versions are mixed | Use the same `v0.x.y` for all |
| A pull request to `kubernetes/client-go` is ignored | The repository is a published copy | Send it to `kubernetes/kubernetes`, under `staging/src/k8s.io/client-go` |

## Debugging

**"Which stage does this feature have in my version?"** Use the running component first. The metric `kubernetes_feature_enabled` shows each gate with its stage and whether it is on. Without a cluster, read the versioned feature list at your tag.

**"When and why did this behaviour change?"**

1. Search the changelog of each version in between for the field, flag or component.
2. Open the pull request linked in the entry. Its description and discussion hold the reason, and often the KEP number.
3. Open the KEP and read Alternatives and Non-Goals.
4. If there is no entry, look at the history of the source file on GitHub. The merge commit names the pull request.

**"Who can answer this?"** The nearest `OWNERS` file gives the SIG. The SIG's page in `kubernetes/community` gives its mailing list, Slack channel and meetings.

**"Will this be fixed in my release?"** Look on the pull request for linked cherry-picks to `release-1.xx`. A label `do-not-merge/cherry-pick-not-approved` means that a Release Manager has not agreed yet.

**"Is this version of the document current?"** Process documents in these repositories have no version. Look at the date of the last commit of the file.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 or the project does | What it means for you |
|---|---|---|---|
| Beta gates | Deprecation Policy: at beta the gate "is enabled by default". The Feature Gates page says "usually" | 15 of 117 beta gates are off with default settings (`versioned_feature_list.yaml`) | Check each gate |
| Stable gates | Feature Gates page: a stable feature is always enabled, "you cannot disable it" | 9 of 58 stable gates are not locked, for example `ClusterTrustBundle` and `SELinuxMount` | You may still be able to turn one off for a time |
| Removed gates | The Feature Gates page still describes most gates that v1.38.0 removed. Of the 28 that have an entry, 5 are marked as removed | All 30 are unknown to the components | Do not use the page to decide whether a gate still exists |
| Length of Code Freeze | Release Cycle page: "~4 weeks" in one place, "~2 weeks" in two others | 30 days in v1.38, from the schedule in `kubernetes/sig-release` | Use the schedule of the release |
| Supported releases | Releases and Version Skew Policy pages: branches for the most recent three minor releases | The schedule data of the same site lists four, with the oldest in maintenance mode. v1.35 to v1.37 all received patches in December 2026 | Use the end-of-life date |
| Dates of patch releases | The Patch Releases page shows target dates | The October 2026 patches appeared 15 days after the target | Do not plan a change window on the target day |
| Who approves an exception | `release_phases.md`: the SIG is responsible. `EXCEPTIONS.md`: the release team approves or rejects | Two process documents of the same repository | Address both, as the request template does |
| List of staging repositories | `staging/README.md` lists 33 | The directory and `rules.yaml` have 35. `ktesting` and `streaming` are missing from the README | Trust the directory |
| Use of staging in the build | The community page "Staging Directory and Publishing" describes symbolic links in `vendor/` | v1.38.0 uses a Go workspace and `replace` lines, as `staging/README.md` says | Matters only if you build Kubernetes |
| client-go compatibility table | The README of client-go at v1.38.0 ends at Kubernetes 1.34 | Published tags go to `v0.38.0` | Apply the rule of the table, not its rows |

## Checklist

- [ ] A team address is subscribed to `kubernetes-security-announce` and `kubernetes-announce`.
- [ ] The end-of-life date of every cluster is written down, with a planned upgrade before it.
- [ ] A yearly upgrade goes to a release that is at most two months old.
- [ ] Before an upgrade, the combined changelog on the main branch was read, for each minor version in between.
- [ ] All Urgent Upgrade Notes were read, including those about dependencies.
- [ ] The whole section was searched for `remov`, `deprecat`, `no longer`, `locked`, `reject` and `enabled by default`.
- [ ] Removed gates come from a comparison of the two feature lists, not from the changelog.
- [ ] The stage of each beta feature in use was checked in the feature list of the running version.
- [ ] For each beta feature in production, somebody has read its production readiness questionnaire.
- [ ] No alpha gate is on in a cluster that you cannot delete.
- [ ] Patch releases are judged by the security announcements as well as by the changelog.
- [ ] All `k8s.io/*` modules in your own Go code have the same minor version.

## Try it yourself

These need only a browser. No cluster is required.

1. **Read one KEP backwards.** Pick a beta feature that you use. Start with the readiness questionnaire, then the graduation criteria, then the design. Write down one failure that you did not know, and one Non-Goal that surprised you.
2. **Judge a patch.** Take the newest patch of your minor version. Decide from its changelog alone whether it is urgent. Then read the announcements of the same week and compare.
3. **Find the owner.** Choose an error message from your logs. Find the file that produces it, the responsible SIG, and the pull request that last changed the line.
4. **Check a claim.** Find a feature whose KEP names a stable release. Verify it in the feature list of that release. How many sources did you need until you were sure?

## Sources

Official Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Kubernetes Release Cycle: /releases/release/
- Patch Releases, with the schedule data `data/releases/schedule.yaml` and `eol.yaml`: /releases/patch-releases/
- Releases: /releases/; Notes: /releases/notes/; Release Managers: /releases/release-managers/
- Version Skew Policy: /releases/version-skew-policy/
- Feature Gates: /docs/reference/command-line-tools-reference/feature-gates/
- Kubernetes Deprecation Policy: /docs/reference/using-api/deprecation-policy/
- Deprecated API Migration Guide: /docs/reference/using-api/deprecation-guide/
- API Overview, section "API versioning": /docs/reference/using-api/
- Kubernetes Security and Disclosure Information: /docs/reference/issues-security/security/
- Official CVE Feed: /docs/reference/issues-security/official-cve-feed/, JSON read 2026-12-28 (entries CVE-2026-126533 and CVE-2026-124275, issues 144790 and 144789)
- Blog: "Kubernetes v1.38: The Lotus of the Heart", 2026-12-16; "Kubernetes v1.38 Sneak Peek", 2026-11-23; "Reconciling the Past: Correcting Records for Unfixed Kubernetes CVEs", 2026-05-26

The GitHub repository `kubernetes/community` at commit `fe52063599dd` (2026-12-23):

- `governance.md`, `sigs.yaml`, `sig-list.md`, `sig-wg-lifecycle.md`, `community-membership.md`
- `committee-steering/governance/sig-governance.md` and `wg-governance.md`
- `sig-architecture/charter.md`, `production-readiness.md`, `api-review-process.md`; `sig-release/charter.md`
- `committee-code-of-conduct/charter.md`, `committee-security-response/README.md`, `communication/README.md`
- `contributors/guide/owners.md`, `release-notes.md`, `first-contribution.md`, `README.md`
- `contributors/devel/sig-architecture/api_changes.md`, `feature-gates.md`, `conformance-tests.md`, `staging.md`
- `contributors/devel/sig-release/release.md`, `cherry-picks.md`; `contributors/devel/sig-testing/testing-strategy.md`

Other project repositories:

- `kubernetes/steering` at commit `37a3a20` (2026-12-19): `charter.md`, `elections.md`, `README.md`
- `kubernetes/enhancements` at commit `f14d7a2` (2026-12-24): `README.md`, `keps/README.md`, `keps/NNNN-kep-template/`, `keps/prod-readiness/`; KEP-0000 (KEP process), KEP-1194 (Production readiness), KEP-1498 (Kubernetes Yearly Support Period), KEP-3136 (Beta APIs off by default), KEP-4858 (IP/CIDR Validation Improvements), KEP-5241 (Beta feature gate promotion requirements), KEP-5440 (Mutable Pod Resources for Suspended Jobs)
- `kubernetes/sig-release` at commit `63bdcf7` (2026-12-16): `releases/release-1.38/README.md` and `release-team.md`, `releases/release_phases.md`, `releases/EXCEPTIONS.md`, `release-team/README.md`, `release-blocking-jobs.md`
- `kubernetes/committee-security-response` at commit `537335d` (2026-12-16): `security-release-process.md`, `private-distributors-list.md`, `comms-templates/`
- `kubernetes/publishing-bot` at commit `8f867cd` (2026-12-10): `README.md`, `configs/kubernetes`
- `kubernetes/client-go` at tag v0.38.0: `go.mod`, and its list of tags

The GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `CHANGELOG/CHANGELOG-1.38.md` and `CHANGELOG-1.37.md`; the combined v1.38.0 section from the main branch, commit `f8bb337` (2026-12-16); publication dates from the GitHub releases page, read 2026-12-28
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`, compared with the same file at tag v1.37.0
- `pkg/features/kube_features.go`, `staging/src/k8s.io/component-base/featuregate/feature_gate.go`
- `staging/README.md`, `staging/publishing/rules.yaml`, `staging/src/k8s.io/client-go/README.md` and `go.mod`
- `test/conformance/testdata/`, `OWNERS`, `OWNERS_ALIASES`, `api/OWNERS`

## Self-check questions

1. A vendor says: "The Steering Committee will decide whether this scheduling feature goes in." What is wrong with that?
2. A KEP has `status: implementable`, `stage: stable` and `milestone.stable: "v1.38"`. Can you rely on the feature being stable in v1.38.0?
3. A gate is locked in v1.38. When can it disappear, and what does the user-facing promise say?
4. Why should you study the release in which a gate goes to beta more carefully than the one in which it becomes stable?
5. The section "Deprecation" of a changelog has two entries. Why is it wrong to conclude that only two things were deprecated or removed?
6. A stored DaemonSet contains an address that is no longer valid. Everything runs. When does the problem appear, and why only then?
7. Your cluster runs v1.38.0, and your Go program uses `k8s.io/client-go v0.37.4`. Is this a mismatch? What does the leading zero mean?
8. A patch changelog lists four harmless-looking bug fixes. What else do you check before you call the patch routine?

> [!success]- Answers
> 1. Its charter delegates all technical responsibilities to the SIGs. The approvers of the KEP in SIG Scheduling decide, together with a production readiness approver, and an API reviewer if the API changes.
> 2. No. These fields can describe a target. Look for the gate in the feature list at the tag v1.38.0, or in the release notes.
> 3. By the contributor guide, v1.41 at the earliest, after three releases in the locked state. The Deprecation Policy promises only 6 months or 2 releases, whichever is longer.
> 4. At beta the gate usually turns on, so behaviour can change without your action, and since KEP-5241 the feature must be complete at that point. The step to stable should bring no significant change.
> 5. Entries are sorted by the kind of the pull request. Most removals are under Urgent, API Change or Other, and some removed gates have no entry at all.
> 6. When a Pod is created again, for example during a rollout, on a new node, or after a pod was deleted. Ratcheting lets an unchanged value stay in an existing object. A new Pod is a new object and must pass the strict check.
> 7. It works. An older client can talk to a newer server and simply does not know the new features. The zero means that the Go functions and types may change between minor versions. It says nothing about the HTTP API.
> 8. The security announcements of the same days or the official CVE feed. The changelog may not mention that an entry fixes a vulnerability, as with v1.37.4.

**Next:** [[Kubernetes/11 Ecosystem/_landing]]
