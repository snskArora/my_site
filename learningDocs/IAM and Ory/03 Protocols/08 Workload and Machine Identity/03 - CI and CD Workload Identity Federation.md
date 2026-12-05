#iam-ory #protocols #hydra

# CI and CD workload identity federation

> [!abstract] What you will learn
> - Why CI/CD (continuous integration and delivery) pipelines are high-value machine identities, and why long-lived deploy secrets stored in the CI system are the problem federation solves.
> - How GitHub Actions' OpenID Connect (OIDC) provider issues a short-lived signed token per job, and what is in it: `iss`, `aud`, `sub` and claims such as `repository_id`, `environment`, `ref`, `event_name` and `job_workflow_ref`.
> - The `sub` formats (branch, tag, environment, pull request), and GitHub's immutable subject format for repositories created after July 15, 2026.
> - How a relying party should validate the token and write its trust policy, shown with a stand-in issuer and deploy API in Go: replay, wrong audience, forged key, `alg: none`, a pull request, a feature branch and a re-created repository.
> - Why a policy that only matches a name prefix in `sub` lets a sandbox repository deploy to production.
> - How Ory Hydra can accept workflow tokens through the JWT bearer grant (RFC 7523), and why Hydra's subject-only matching is too coarse for environment-based subjects.

## The problem

A deploy job needs to push images to a registry, apply manifests to a cluster, or call an internal deploy API. The traditional answer is a long-lived credential (a cloud access key, a kubeconfig, an API token) pasted into the CI system's secret store. Every repository admin can use it in any workflow, it is exposed to every step of every job that references it, it ends up in logs and forks more often than anyone admits, and it never expires ([[01 - Machine Identity Basics]], [[15 - Threat Model - CLI Tools and CI Pipelines]]).

GitHub's documentation describes the alternative: "OpenID Connect allows your workflows to exchange short-lived tokens directly from your cloud provider", so you "won't need to duplicate your cloud credentials as long-lived GitHub secrets" ([GitHub Docs: OpenID Connect](https://docs.github.com/en/actions/concepts/security/openid-connect)). The CI platform becomes an identity provider for its jobs, and the receiving side trusts that provider, with conditions.

## How it works

```mermaid
sequenceDiagram
    participant J as "Deploy job (GitHub-hosted runner)"
    participant G as "GitHub OIDC provider (token.actions.githubusercontent.com)"
    participant RP as "Relying party: cloud security token service (STS), Vault, Hydra or your deploy API"
    J->>G: Request ID token (needs permissions id-token write), audience https://api.example.com
    G-->>J: Signed JWT: iss, aud, sub, repository_id, environment, ref, event_name, jti, exp
    J->>RP: Present the JWT
    RP->>G: Fetch discovery and JWKS (cached)
    RP->>RP: Verify signature, iss, aud, exp, then match the trust policy on claims
    RP-->>J: Short-lived credential or the requested action
```

The job must be allowed to request a token: "The job or workflow must grant the `id-token: write` permission", which "only enables fetching and setting the OIDC token; it does not grant write access to other resources" ([GitHub Docs: OIDC reference](https://docs.github.com/en/actions/reference/security/oidc#required-permission)).

### The claims that matter

From GitHub's OIDC reference:

| Claim | Meaning | Use in a policy |
|---|---|---|
| `iss` | `https://token.actions.githubusercontent.com` | Pin exactly |
| `aud` | "By default, this is the URL of the repository owner"; a custom value can be requested | Require *your* value; never accept the default |
| `sub` | Built from the repository and the context (branch, tag, environment or pull request) | Match exactly, with care about which context applies |
| `repository_id`, `repository_owner_id` | Numeric IDs | Pin these; names can be reused |
| `environment` | The deployment environment, if the job uses one | Require for production |
| `ref`, `ref_type`, `event_name` | Branch or tag, and what triggered the run | Require the branch and allowed events |
| `job_workflow_ref` | The reusable workflow's path and ref | Require a central deploy workflow |
| `runner_environment` | `github-hosted` or `self-hosted` | Decide whether self-hosted runners may deploy |
| `jti`, `exp`, `iat`, `nbf` | Token ID and time window | Reject replays and long-lived tokens |

The `sub` formats ([GitHub Docs: OIDC reference](https://docs.github.com/en/actions/reference/security/oidc)):

| Context | Format |
|---|---|
| Environment | `repo:ORG-NAME/REPO-NAME:environment:ENVIRONMENT-NAME` |
| Pull request | `repo:ORG-NAME/REPO-NAME:pull_request` ("only if the job doesn't reference an environment") |
| Branch | `repo:ORG-NAME/REPO-NAME:ref:refs/heads/BRANCH-NAME` |
| Tag | `repo:ORG-NAME/REPO-NAME:ref:refs/tags/TAG-NAME` |

Note what the environment format leaves out: the branch. Any branch whose job uses the `prod` environment produces the same `sub`.

### Immutable subject claims

Names are not stable identifiers ([[05 - Identity Resolution]]). GitHub's documentation explains: "If a namespace was recycled, a different owner could create the same subject value. To help prevent this scenario, repositories created after July 15, 2026 now use an immutable default subject format that includes both the owner ID and repository ID", with the syntax `repo:OWNER@OWNER-ID/REPO@REPO-ID:ref:refs/heads/BRANCH`. "Repositories created before July 15, 2026 keep the previous format unless you opt in" ([GitHub Docs: Immutable subject claims](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims)). Trust policies must use the format the repository actually emits, and should pin `repository_id` and `repository_owner_id` regardless.

## Seeing it: a stand-in issuer, a deploy API and Hydra

Real GitHub tokens can only be minted inside a workflow run, so the demo does two things. It reads GitHub's real discovery document and JWKS (JSON Web Key Set; both public, read-only). It then runs a local stand-in issuer that signs tokens shaped like GitHub's documented examples, and a deploy API that validates them the way a careful relying party should. Finally it starts Hydra and lets it accept the same tokens through the JWT bearer grant.

`main.go` (Go 1.27, standard library only) contains the issuer on 127.0.0.1:20880 (discovery and JWKS), the deploy API on 127.0.0.1:20881, and the test cases. The deploy API's validation and policy (condensed: the two `//` comment lines summarise code that is elided here):

```go
var policy = []rule{{name: "octo-repo prod deploys", ownerID: "65", repoID: "74", envt: "prod",
	refs: []string{"refs/heads/main"}, events: []string{"push", "workflow_dispatch"}}}

// verify: RS256 only; kid looked up in the issuer's JWKS (refreshed once on an unknown kid); then
switch {
case c["iss"] != issuerURL:
	return nil, fmt.Errorf("iss %v", c["iss"])
case c["aud"] != audience:
	return nil, fmt.Errorf("aud %v is not %s", c["aud"], audience)
case num(c["exp"]) < now-skew:
	return nil, errors.New("expired")
case num(c["nbf"]) > now+skew:
	return nil, errors.New("not yet valid")
case num(c["exp"])-num(c["iat"]) > 3600:
	return nil, errors.New("lifetime longer than 1 hour")
}
// handler: require a policy rule matching repository_owner_id, repository_id,
// environment, ref and event_name (403), then reject a jti seen before (401).
```

A second endpoint, `/deploy-loose`, uses the policy many first attempts use: accept any `sub` starting with `repo:octo-org`.

> [!warning] Toy code
> The deploy API keeps seen `jti` values in memory and uses hand-written JWT checks to show each step. Use a maintained JWT library and a shared replay store in real services.

`run.sh` builds the Go program into a temporary directory, fetches GitHub's discovery document and JWKS with `curl`, runs the scenarios, then starts Hydra v26.2.0 on 127.0.0.1:20882 and 20883, registers the stand-in issuer's key as a trusted jwt-bearer issuer for the subject `repo:octo-org@65/octo-repo@74:environment:prod`, and presents three tokens. It deletes the binary and temporary files on exit.

Output (Go 1.27.4, Hydra built from the v26.2.0 tag, GitHub's live discovery document, captured 2026-11-29; a second run was identical after masking token values and timestamps):

```text
== 0. GitHub's real issuer
  issuer: https://token.actions.githubusercontent.com
  jwks_uri: https://token.actions.githubusercontent.com/.well-known/jwks
  algs: ['RS256']
  claims_supported (36): sub aud exp iat iss jti nbf ref sha repository repository_id repository_owner repository_owner_id enterprise enterprise_id run_id run_number run_attempt actor actor_id workflow workflow_ref workflow_sha head_ref base_ref event_name ref_type ref_protected environment environment_node_id job_workflow_ref job_workflow_sha repository_visibility runner_environment issuer_scope check_run_id
  keys: [('cc413527-173f-5a05-976e-9c52b1d7b431', 'RS256', False), ('38826b17-6a30-5f9b-b169-8beb8202f723', 'RS256', True), ('38E9B30B3A023A1B72309921A69A42FCC496C42C', 'RS256', True), ('4F3E9AD8C9A6F5EB3173006F4FA630E28F43DCE9', 'RS256', True)]

== 1. The legitimate deploy job
    sub=repo:octo-org@65/octo-repo@74:environment:prod
  push to main, environment prod                             200 deploying octo-org/octo-repo@refs/heads/main for asha (octo-repo prod deploys)
  the same token presented a second time                     401 jti already used

== 2. Tokens that must fail validation (401)
  default audience (https://github.com/octo-org)             401 aud https://github.com/octo-org is not https://api.example.com
  expired 2 minutes ago                                      401 expired
  Mallory's key, same kid and claims                         401 bad signature
  alg none                                                   401 alg "none" not allowed

== 3. Valid tokens that must fail authorization (403)
    sub=repo:octo-org@65/octo-repo@74:pull_request
  pull request from a fork                                   403 no rule for repo_id=74 env=<nil> ref=refs/pull/42/merge event=pull_request
  feature branch that also uses environment prod             403 no rule for repo_id=74 env=prod ref=refs/heads/feature-x event=push
    sub=repo:octo-org/octo-repo:environment:prod
  octo-repo deleted and re-created (new repository_id)       403 no rule for repo_id=9999 env=prod ref=refs/heads/main event=push

== 4. The same attacks against the loose rule (sub starts with repo:octo-org)
    sub=repo:octo-org@65/sandbox@4242:ref:refs/heads/main
  any repo in the org, e.g. a sandbox Mallory can push to    200 deploying octo-org/sandbox@refs/heads/main for mallory (sub starts with repo:octo-org)
  pull request from a fork                                   200 deploying octo-org/octo-repo@refs/pull/42/merge for mallory (sub starts with repo:octo-org)

== 5. Ory Hydra: exchange a workflow token for a Hydra access token (RFC 7523 JWT bearer grant)
  trust: {"issuer": "http://127.0.0.1:20880", "subject": "repo:octo-org@65/octo-repo@74:environment:prod", "scope": ["deploy"]}
  prod environment, main branch:     access_token ory_at_cUnUMK6vg... scope=deploy
  prod environment, feature branch:  access_token ory_at__5p5bvwFk... scope=deploy
  pull request:                      invalid_grant: No public JWK was registered for issuer 'http://127.0.0.1:20880' and subject 'repo:octo-org@65/octo-repo@74:pull_request', and public key is required to check signature of JWT in 'assertion' request parameter.
```

### Reading the output

**GitHub's real issuer.** The live discovery document lists 36 supported claims and RS256 only; the JWKS had four keys, three with an `x5c` certificate chain. A relying party should fetch keys from `jwks_uri` and refresh on an unknown `kid`, because the set changes over time.

**The legitimate job** was allowed, and the identical token presented again was refused. GitHub tokens carry a `jti`, so a relying party can and should refuse replays within the token's lifetime.

**Validation failures (401).** The default audience (the organisation URL) is refused: a token minted for some other service, or by a workflow that forgot to request your audience, must not work at your API. An expired token, a token signed by Mallory's key with the same `kid` and claims, and an unsigned `alg: none` token are all refused. Each check matters; dropping any one of them reopens the door ([[13 - JWT Validation and Attacks]]).

**Authorization failures (403).** These tokens are genuine and valid, and must still be refused:

- A pull-request token has a different `sub` and no environment. The demo labels it as coming from a fork; whether GitHub will issue OIDC tokens to such runs depends on workflow permissions and repository settings, so the relying party must refuse them on its own.
- The feature-branch token has **the same `sub`** as the legitimate one (`...:environment:prod`), because the environment format omits the branch. Only the `ref` check stopped it.
- The re-created repository has the old name-based `sub`, but a new `repository_id`. Pinning the ID stopped it.

**The loose rule.** "`sub` starts with `repo:octo-org`" admitted Mallory's sandbox repository and the pull request. Any repository anyone in the organisation can push to becomes a production deployer.

**Hydra.** Hydra matched the trust record by issuer and exact subject. The main-branch job got a token, the pull request did not (different subject), and **the feature-branch job also got a token with scope `deploy`**, because its `sub` was identical. Hydra's jwt-bearer grant cannot express a condition on `ref` or `environment`.

> [!danger] Production-critical: an environment-based subject does not name the branch
> If the trust condition is only `sub == repo:...:environment:prod`, any branch that can run a job in the `prod` environment can obtain production credentials. Add claim conditions on `ref` (or `job_workflow_ref`) at the relying party, and restrict which branches may deploy to the environment in GitHub's environment settings.

## How it looks in Ory

| Aspect | Hydra v26.2.0 jwt-bearer grant |
|---|---|
| Trusting GitHub | `POST /admin/trust/grants/jwt-bearer/issuers` with `issuer: https://token.actions.githubusercontent.com`, a subject, scopes and **one static JWK**. Hydra does not fetch GitHub's JWKS, and GitHub's keys change, so this needs automation to keep the trust records in step with the published keys |
| Conditions | Issuer plus exact `subject` (or `allow_any_subject`). No conditions on other claims |
| Audience | The token's `aud` must be Hydra's token URL, so the workflow requests that audience |
| Replay and age | `jti` required and remembered by default; assertion age capped by `oauth2.grant.jwt.max_ttl` (default 720h) |
| Result | A Hydra access token whose `sub` is the workflow's `sub`, with the trust record's scopes |

That makes Hydra a workable federation point only when the subject alone is a sufficient condition, for example with a `sub` customised to include `job_workflow_ref` and the ref (GitHub's OIDC customisation API supports adding claims to `sub`), or when an API behind Hydra re-checks claims it cannot see in Hydra's token. For most CI deploy cases, validating GitHub's token directly at the deploy API (as `main.go` does), or using the cloud provider's federation, gives richer conditions. Hydra has no token exchange grant (RFC 8693) to do this with claim mapping ([[08 - Token Exchange]]).

> [!info] Standard versus implementation
> RFC 7523 lets the authorization server decide how to validate the assertion beyond the required claims; it does not mandate claim-based policy. Hydra's choice of "issuer plus subject plus one key" is conformant, and coarse for CI tokens whose `sub` deliberately omits context.

## In the homelab

The homelab is deployed by Flux pulling from git, so CI does not push to the cluster. If a GitHub Actions workflow ever needs to reach a homelab service (for example to trigger a deploy or publish a site), federation with a policy like `main.go`'s, pinning `repository_id`, `environment`, `ref` and `event_name`, is the way to avoid a stored token. That design and any change to the real setup are decisions for you.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Any repository in the organisation can deploy | Trust condition is a prefix or wildcard on `sub`, or only checks `repository_owner` |
| A feature branch deployed to production | Environment-based `sub` without a `ref` condition; environment not restricted to protected branches |
| A token for another service works at yours | Default or shared `aud` accepted |
| Deploys break after a repository rename or transfer | Policy uses the old name-based `sub`; the repository moved to the immutable format |
| A re-created repository inherited production access | Policy uses names, not `repository_id` |
| Intermittent "unknown kid" failures | Keys cached forever; no refresh on an unknown `kid` |
| Hydra rejects all GitHub tokens one day | GitHub rotated keys; the static JWK in the trust record is stale |

## Debugging

- **Decode a real token** in a test workflow (print only the claims, never the token) to see the exact `sub` format your repository emits.
- **Compare the policy field by field** with the claims: issuer, audience, `sub`, IDs, environment, ref, event.
- **Check key freshness**: compare the `kid` in the token with the JWKS your verifier holds.
- **Read the relying party's error**: most systems say which condition failed; the deploy API above returns it in the 403.

## When to use which federation target

| Target | Use when |
|---|---|
| Cloud provider workload identity federation (AWS, Azure, Google Cloud) | The job needs cloud APIs; rich claim conditions are built in |
| HashiCorp Vault or another secret broker with JWT auth | The job needs secrets from many systems; claim-bound roles |
| Your own API validating GitHub tokens directly | One internal API; you need conditions on any claim |
| Ory Hydra jwt-bearer | Your APIs already accept Hydra tokens and the subject alone is a sufficient condition (or is customised to be) |
| A stored long-lived secret | Only when the target cannot federate; scope it narrowly and rotate it |

## Key takeaways

- CI OIDC replaces stored deploy secrets with a short-lived, signed token per job, issued by the CI platform.
- Validate `iss`, a dedicated `aud`, signature with a fresh JWKS, time window and `jti`, and refuse `alg: none` and unknown keys.
- Authorize on immutable IDs (`repository_id`, `repository_owner_id`) plus environment, `ref`, event and, ideally, `job_workflow_ref`.
- The environment `sub` format omits the branch; the pull-request format appears only without an environment; repositories created after July 15, 2026 use the immutable `OWNER@ID/REPO@ID` format.
- Prefix matching on `sub` turns every repository in the organisation into a deployer.
- Hydra's jwt-bearer grant matches only issuer and exact subject with a static key, so it cannot stop a feature branch that shares an environment subject.

## Common misconceptions

- **"OIDC tokens are safe because they are short-lived."** A five-minute production deploy credential in the wrong job is still a production deploy.
- **"Matching the organisation is enough."** Every repository and every member with push access is then trusted.
- **"`sub` always includes the branch."** Not for environments or pull requests.
- **"The default audience is fine."** It is shared by everything that accepts GitHub tokens for your organisation.
- **"`id-token: write` lets the job write things."** It only lets the job request a token; what the token can do is decided by the relying party.

## Self-check questions

1. What does `id-token: write` grant, and what does it not grant?
2. Why did the feature-branch token pass Hydra but fail the deploy API?
3. Why was the re-created repository refused, and what would have happened with a name-only policy?
4. Which checks stopped the four tokens in section 2, and why is each needed?
5. What is the immutable subject format, and which repositories use it by default?
6. Name two limitations of Hydra's jwt-bearer grant as a federation point for GitHub Actions.

> [!success]- Answers
> 1. It lets the job request an OIDC token from GitHub. It does not grant write access to any resource; the relying party decides what the token allows.
> 2. Its `sub` was identical (`...:environment:prod`), and Hydra only matches issuer and subject. The deploy API also checks `ref`, which was `refs/heads/feature-x`.
> 3. Its `repository_id` (9999) did not match the pinned 74. A policy using only the name-based `sub` (`repo:octo-org/octo-repo:...`) would have accepted it, giving the new repository's owner production access.
> 4. Audience (a token for another audience must not work here), expiry (old tokens must not be replayed later), signature with the issuer's key (anyone can create a token with the right claims and `kid`), and algorithm allow-list (`alg: none` would skip signature checks in a naive verifier).
> 5. `repo:OWNER@OWNER-ID/REPO@REPO-ID:...`; repositories created after July 15, 2026, plus older ones that opt in, and repositories renamed or transferred after that date. Not on GitHub Enterprise Server.
> 6. Any two of: conditions only on issuer and exact subject, not on `ref`, `environment` or other claims; a static JWK per trust record with no JWKS fetching, so GitHub key rotation needs manual or automated updates; the audience must be Hydra's token URL; no claim mapping into the issued token.

## Exercises

1. Run a real GitHub Actions workflow in a test repository with `permissions: id-token: write`, request a token for a custom audience, and print its decoded claims (not the token). Compare them with the stand-in's claims and record the `sub` format your repository uses.
2. Add a `job_workflow_ref` condition to the deploy API's policy, and a scenario where a different workflow file in the same repository tries to deploy.
3. Write a small job that reads GitHub's JWKS daily and updates Hydra's jwt-bearer trust records (one per key), removing records for keys that disappeared.
4. Customise the `sub` claim (with GitHub's OIDC customisation API, in a test organisation) to include `ref`, and show that Hydra's subject match now distinguishes branches.

## What changed in your mental model?

Before: CI needs a deploy secret. After: the CI platform is an OIDC issuer for its jobs, and the security of federation lives entirely in the relying party's validation and trust policy. Audience, immutable IDs, environment, branch, event and workflow must be checked, because the `sub` alone often leaves out the context that matters. Hydra can participate, but only with subject-level granularity.

## Can you explain this to a teammate?

A teammate configured production cloud access with the condition `sub` like `repo:octo-org/*`. Using sections 3 and 4 of the output, explain in two minutes what that allows and what conditions you would use instead.

## Red-team this design

> A deploy API accepts GitHub OIDC tokens. It checks the signature against GitHub's JWKS (fetched once at startup) and that `repository_owner == "octo-org"`. It accepts any audience. It uses a 24-hour replay window keyed on the token's signature. Self-hosted runners are allowed. Production uses the `prod` environment, which has no branch restrictions.

What can go wrong?

> [!success]- Discussion
> - **Owner name only**: any repository in the organisation, including forks of public repositories inside it and sandboxes, can deploy. Names can also be recycled if the organisation is renamed.
> - **Any audience**: a token minted for another service (or leaked from one) works here.
> - **JWKS fetched once**: after GitHub rotates keys, legitimate deploys fail; the team "fixes" it by disabling the check.
> - **Self-hosted runners**: a compromised runner can request tokens for whatever jobs it runs, and persists between jobs.
> - **Unrestricted environment**: any branch can run a `prod` job and get a matching token.
> - **Fix**: dedicated `aud`, pinned `repository_id` and `repository_owner_id`, `environment` plus `ref` (or `job_workflow_ref`) and `event_name` conditions, JWKS refresh on unknown `kid`, `jti` replay checks, environment branch protection, and a decision on `runner_environment`.

## Common interview and system-design question

*"Remove the long-lived cloud credentials from your CI pipelines."* A strong answer uses the CI platform's OIDC tokens with a dedicated audience, federates them to short-lived credentials at the cloud provider or secret broker, and writes trust policies on immutable repository and owner IDs, environment, branch and workflow, not name prefixes. It covers key rotation, replay, self-hosted runner risk, pull-request and fork behaviour, and branch protection on deployment environments. Strong candidates mention the environment `sub` format omitting the branch and the immutable subject format change.

## What to build next

Continue with [[04 - mTLS and SPIFFE]] for workload identity that is not tied to one platform, using certificates. [[Lab 18 - Workload Identity]] combines Kubernetes and CI federation.

**Next:** [[04 - mTLS and SPIFFE]]
