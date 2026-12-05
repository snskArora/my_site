#iam-ory #threat-models

# 08 Security Threat Models

This module applies the threat-modeling method from Module 01 to fifteen kinds of identity system: password login, session cookies, OAuth clients, single-page apps, mobile apps, backends for frontends, machine-to-machine services, SAML and OIDC federation, LDAP-connected enterprises, multi-tenant SaaS, privileged users, API keys and service accounts, token storage, and CLI tools and CI pipelines. Every model uses the same layout (the system and its data flow diagram, then assets, actors, trust boundaries, attack vectors, impact, controls, detection signals and residual risks), and every model ends with a captured run that checks its claims about Ory v26.2.0 against the real components.

> [!abstract] What you will learn
> - Read a threat model quickly: start from the diagram, follow each attack vector to its controls and detection signals, and judge the residual risks for your own system.
> - Know the concrete attacks on each kind of identity system and the controls that stop them, with where each control must run.
> - Know which Ory v26.2.0 defaults and gaps each model depends on, and which controls you have to add around open-source Ory.
> - Write a threat model in this format for a system you own, verify its product claims with a script, and lint it for missing parts.

> [!tip] Time
> About 8 hours of reading and 2 hours of hands-on work. You need Python 3, the Kratos and Hydra binaries built by `demos/build-ory.sh`, and for some models Docker or a browser. Read this module after Module 05; it assumes the protocols of Module 03 and the Ory components of Module 04.

## Reading order

Start with the guide, then read the models that match what you build. Models 01 and 02 apply to almost every system and are worth reading first; the rest can be read in any order.

1. [[00 - How These Threat Models Work]]: the layout, conventions, rating scale, the Ory v26.2.0 baseline, and a linter for threat models.
2. [[01 - Threat Model - Password Authentication]]
3. [[02 - Threat Model - Session Cookies]]
4. [[03 - Threat Model - OAuth Clients]]
5. [[04 - Threat Model - Public Single-Page Apps]]
6. [[05 - Threat Model - Mobile Apps]]
7. [[06 - Threat Model - Backend for Frontend]]
8. [[07 - Threat Model - Machine-to-Machine Services]]
9. [[08 - Threat Model - Enterprise SAML Federation]]
10. [[09 - Threat Model - OIDC Federation]]
11. [[10 - Threat Model - LDAP-Connected Enterprises]]
12. [[11 - Threat Model - Multi-Tenant SaaS]]
13. [[12 - Threat Model - Privileged and Admin Users]]
14. [[13 - Threat Model - API Keys and Service Accounts]]
15. [[14 - Threat Model - Token Storage in Browsers and Mobile]]
16. [[15 - Threat Model - CLI Tools and CI Pipelines]]

[[00 - How These Threat Models Work#Which model to read]] maps systems to models. The homelab capstone draws on 01, 02, 09, 12 and 15, and its own model is [[11 - Capstone Security Review and Threat Model]].

## Labs for this module

| Lab | Goes with |
|---|---|
| [[Lab 16 - Attack Lab]]: eight attacks against a local Kratos, Hydra and Oathkeeper (open redirect through `return_to`, session cookie in CSRF-failure logs, login timing oracle, JWT algorithm confusion, ID token as access token, refresh-token reuse, `X-Forwarded-Uri` gateway bypass, `remote_json` payload injection), each followed by its fix | Models 01, 02, 03, 04 and 07 |
| The verification script at the end of each model | That model; rerun it after every Ory upgrade |

## You are ready to move on when…

- You can write a threat model in this format for a system you own, with a data flow diagram, numbered boundaries and flows, and every vector traced to a control, a detection signal and a residual risk.
- Given an identity design, you can name its trust boundaries and the most likely route around each control.
- You can list the Ory v26.2.0 behaviours that most models depend on (unauthenticated admin APIs, no rate limiting in Kratos, no idle timeout, Hydra's PKCE and logout gaps, Oathkeeper's opt-in checks) and the control for each.
- You can turn a control into a test and a detection signal into a log query.
- You can say which residual risks in a model you would accept for the homelab, and why.

## Module wrap-up

### What changed in your mental model?

Before: security is a checklist of good practices applied to each component. After: each kind of identity system has its own small set of boundaries where trust changes, a known list of ways to cross them, and controls that only work if they sit on the right side of the right boundary. The product's defaults decide which controls you must add, and they can be measured rather than assumed. Detection is the part most often missing, and residual risk never reaches zero.

### Can you explain this to a teammate?

In five minutes, take one system your team runs, pick the two or three models that apply, and walk through the three vectors you think are most likely for it: the boundary each one crosses, the control that stops it and where that control runs, and the signal that would show it happening. Finish with one residual risk you would accept and one you would not.

### Red-team this design

> A small company runs Kratos and Hydra v26.2.0 for its customer app, a single-page app that stores Hydra access and refresh tokens in `localStorage`, an internal admin console on `admin.example.com` that shares the Kratos session cookie scoped to `example.com`, and a GitHub Actions pipeline that deploys with a long-lived cloud key stored as a repository secret. Login is by password only, with Kratos's default settings and no proxy in front. Partners call the API with static API keys sent in a query parameter. Kratos and Hydra admin ports are reachable inside the cluster from every namespace. The threat model is a one-page list of OWASP Top 10 categories.

Find at least eight problems, say which model in this module covers each, and rank them by impact.

### Common interview and system-design question

*"Threat model the identity layer of a SaaS product."* A strong answer draws the data flow diagram first (browser, edge, identity service, session store, OAuth server, APIs, admin tools, upstream IdPs, CI) and marks the boundaries, then works through the models that apply: password and session theft, OAuth client and token handling, federation and account linking, tenant isolation, admin access and the delivery pipeline. For each it names concrete vectors, controls with enforcement points and tests, detection signals and owned residual risks. It notes product-specific defaults that need compensating controls (for open-source Ory: unauthenticated admin APIs, no rate limiting, no idle timeout) and says how the model stays current: verification scripts rerun on upgrades, and an update with every change that adds a boundary-crossing flow.

### What to build next

Write a threat model for one homelab app in this format before the capstone, run `demos/08-threat-models/00-how-threat-models-work/tmlint.py` on it, and keep it: it becomes part of [[11 - Capstone Security Review and Threat Model]]. Module 09 collects the reference material the models cite.

Runnable code for this module: `demos/08-threat-models/` (see `demos/README.md`). Each model's verification script lives in its own subfolder.

**Next:** [[01 - OAuth and OIDC Parameter Cheatsheet]] (Module 09, Reference and Cheatsheets)
