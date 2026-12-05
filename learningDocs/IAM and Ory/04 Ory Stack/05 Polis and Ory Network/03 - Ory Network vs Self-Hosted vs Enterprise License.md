#iam-ory #ory-stack #polis

# Ory Network vs self-hosted vs Enterprise License

> [!abstract] What you will learn
> - The three ways to run Ory: open-source self-hosted, the Ory Enterprise License (OEL, self-hosted with commercial builds), and Ory Network (Ory's hosted service), and what each one changes.
> - Which features in this book exist only in OEL or Ory Network, from Ory's own documentation (read 2026-11-29).
> - What Ory Network costs, from Ory's pricing page fetched on 2026-11-29, marked as dated.
> - Data residency, compliance and operational duties on each side.
> - How to move identities between deployments with the Kratos admin API, run live between two Kratos v26.2.0 instances: password hashes and social sign-in links carry over, sessions do not.
> - A decision framework, with the homelab's choice left to you.

## The problem

Every chapter so far ran open-source Ory: free, inspectable, yours to operate. Several chapters also hit features that open-source builds do not have, such as Kratos organizations, SCIM in Kratos, and the Resource Owner Password Credentials (ROPC) grant in Hydra. Others hit duties that open-source leaves to you: patching CVEs (Common Vulnerabilities and Exposures, published security flaws), zero-downtime upgrades, multi-region data placement. Ory sells two ways around those limits. Before choosing, you need to know exactly what each one adds, what it costs, and how hard it is to move later.

## The three editions

| | Open source (self-hosted) | Ory Enterprise License (self-hosted) | Ory Network (hosted) |
|---|---|---|---|
| Who runs it | You | You, with Ory's builds and support | Ory |
| Software | Kratos, Hydra, Keto, Oathkeeper, Polis under Apache 2.0 | "optimized builds of the same open source identity and access management (IAM) software, with enterprise features, guaranteed support, and timely security patching" | Ory's services, with its own console and APIs; the open-source APIs are the same |
| Price | Free | Custom quote | Free developer tier, paid plans (below) |
| Security patches | Community releases | "Frequent, tested releases … timely patches for known CVEs" | Ory patches |
| Upgrades | Downtime for database migrations | Zero-downtime upgrades; zero-downtime schema migrations with CockroachDB | Ory upgrades |
| Kratos organizations (B2B SSO per customer) | No (use Polis, [[01 - Ory Polis - Enterprise SSO as OAuth]]) | Yes | Growth (OIDC only, up to 3 organizations) and Enterprise |
| Hydra ROPC grant | No | Yes | Not covered in this chapter |
| Kratos SCIM | No (use Polis Directory Sync, [[02 - Polis Directory Sync]]) | Not covered in the pages read | Enterprise ("SCIM is available at the organization level") |
| Multi-region and data domiciling | You build it | With CockroachDB | EU or US per project; multi-region with data residency on Enterprise |
| Support and SLAs | Community | "24/7 access to Ory's core engineering team with guaranteed response times" | Enterprise: premium support, 99.99% uptime SLA |

Sources, all read 2026-11-29 from the Ory documentation repository (commit `4a8e1bb`):

- OEL: [Introduction to Ory Enterprise License](https://www.ory.com/docs/oel/getting-started) (`docs/oel/getting-started/index.mdx`) and the older introduction at `docs/self-hosted/oel/index.mdx`. Both list "B2B organizations and multi-tenancy in Ory Kratos and the OAuth 2.0 Resource Owner Password Credentials (ROPC) grant in Ory Hydra" as enterprise-only features, plus zero-downtime migrations, the CockroachDB integration and multi-region deployments. OEL covers "Ory Hydra, Ory Kratos, Ory Keto, Ory Oathkeeper, and Ory Polis".
- Kratos SCIM: `docs/kratos/manage-identities/50_scim.mdx`: "In Ory Network, SCIM is available at the organization level."
- Plans: Ory pricing page (below).

The OEL documentation also says when open source is enough. In that documentation source it lists "individuals and researchers exploring Ory's capabilities", "development and testing environments", and "deployments where occasional downtime for upgrades is acceptable and CVE patching is not required." Read again on 2026-12-04, the live [OEL page](https://www.ory.com/docs/self-hosted/oel) says open source "remains a good fit for evaluation, prototyping, development and testing" and "deployments where occasional upgrade downtime is acceptable", and offers guaranteed CVE patching for open source through a separately sold Ory Continuous Security License.

> [!question] Verify against current documentation
> Edition boundaries move: features have shifted between open source, OEL and Ory Network before. Check Ory's documentation and pricing page on the day you decide.

### Ory Network plans

> [!warning] Dated pricing
> The figures below were copied from [ory.com/pricing](https://www.ory.com/pricing) on **2026-11-29**. They change; treat them as an example of the pricing model, not a quote.

| Plan | Price (2026-11-29) | Highlights from the page |
|---|---|---|
| Developer | Free | "Try out the Ory Network and get your proof of concept up and running"; no custom domains |
| Production | $770 per year | "1 production environment and 3 staging environments", permissions and machine-to-machine tokens, 1 custom domain per project; usage: $0.14 per aDAU per month, $0.007 per M2M token per month, $0.000090 per permission check per month |
| Growth | $9,350 per year | "Everything from Production, plus" advanced analytics, "2 production environments and 5 staging environments", "B2B SSO (OIDC only)", B2B organizations (maximum 3); $0.12 per aDAU per month |
| Enterprise | Custom | "Multi-region deployments with data residency", multi-tenancy, "Premium support with SLAs", "99.99% uptime SLA", one-click SAML SSO, SCIM, Directory Sync, unlimited organizations, committed usage discounts |
| Ory Continuous Security License (self-hosted) | Custom quote | "SLA-backed CVE patching to protect your self-hosted open-source production deployments" |
| Ory Enterprise License (self-hosted) | Custom quote | "Full control of hosting", multi-region flexibility, "Premium support with SLAs" |

The page defines the billing unit: "Average Daily Active Users (aDAUs) measures the average number of unique users who use the Ory Identities APIs on a daily basis, for example to register, log in, recover their account, etc. It's calculated by dividing the total number of active users per day in a given month by the number of days in that month." M2M tokens are "the number of tokens issued through an OAuth2 client credentials flow"; a permission check is "a request to the Ory Permissions service's check API".

A worked example at those prices: an internal tool with 40 users of whom 25 sign in on an average day is 25 aDAU, so 25 × $0.14 × 12 = $42 of usage per year on top of the $770 Production base. Usage is small; the base price is what you pay for. That is the comparison to make against your own operating time, not against zero.

Note what the matrix puts where: SAML SSO, SCIM and Directory Sync are Enterprise-only on Ory Network, the same capabilities Polis gives open-source users for free, with the operating work that came with it in the last two chapters.

## Residency, compliance and operations

**Data residency on Ory Network** (`docs/security-compliance/personal-data-location.mdx`): "Personal data in Ory Network is always homed to a particular region and stored only there. For users from the EU, their personal data is stored on servers physically located in the EU. For users from the US, their personal data is stored in the US." Operational data is replicated globally. The region is chosen when the project is created, and "this choice is permanent for that project: moving personal data between regions is an administrative action, with which Ory Support is happy to assist enterprise customers."

**Compliance** (`docs/security-compliance/compliance-and-certifications.md`): Ory holds ISO 27001:2022 and SOC 2 Type 2, reports a PCI DSS v4.0.1 SAQ D assessment for Ory Network, and Hydra is OpenID certified as an OpenID Provider. Those certify Ory's service and organisation. Self-hosting the same code gives you none of them: your deployment is audited as part of your own systems.

**Operational duties** by edition:

| Duty | Open source | OEL | Ory Network |
|---|---|---|---|
| Database, backups, restores | You | You | Ory |
| Secrets (cookie, cipher, JWKS) and their rotation | You ([[07 - Hydra JWKS and Key Rotation]]) | You | Ory, for most keys |
| CVE patching | You, from community releases | Ory ships patched builds; you deploy them | Ory |
| Schema migrations | You, with downtime | You, zero-downtime | Ory |
| Admin API exposure | You must keep it internal; Kratos's and Hydra's admin APIs have no authentication | Same | Admin APIs authorized with project API keys (`docs/concepts/personal-access-token.mdx`) |
| Custom domain for cookies | Your DNS | Your DNS | CNAME on a paid plan ("This feature is only available on paid plans", `docs/guides/custom-domains.mdx`) |
| Local development | Run the services | Run the services | `ory tunnel` maps the project onto your app's domain (`docs/getting-started/local-development.mdx`) |

The admin API row matters. In open source, every security property this book found in Kratos's and Hydra's admin APIs, such as exporting password hashes and decrypted OIDC tokens, or minting sessions, depends on network isolation you provide ([[10 - Admin APIs and Identity Management]]).

## Seeing it: moving identities between two Kratos deployments

Whichever way you go, you may later move: open source to Ory Network, Ory Network to self-hosted, or one cluster to another. Ory documents the identity part: export with `include_credential` (`docs/kratos/manage-identities/26_export-user-accounts-identities.mdx`), import through `POST /admin/identities` with credentials (`25_import-user-accounts-identities.mdx`). The demo moves two users between two Kratos v26.2.0 instances whose settings differ the way a migration often does: the source hashes passwords with bcrypt, the target with Argon2, and they have different cipher secrets. Files: `demos/04-ory/05-03-identity-migration/` (`run.sh`, `migrate.py`, two `kratos-*.yml`). No containers; it uses the Kratos binary.

The source holds Asha (email and password, verified address, a live session) and Ravi (GitHub sign-in, imported with an OIDC credential for subject `1234567`). `migrate.py` uses only the two admin APIs (its `print` lines are left out here):

```python
exported = get(SRC + "/admin/identities?include_credential=password&include_credential=oidc&page_size=250")
for i in sorted(exported, key=lambda x: x["traits"]["email"]):
    creds = {}
    for ctype, c in i.get("credentials", {}).items():
        cfg = c.get("config") or {}
        if ctype == "password" and cfg.get("hashed_password"):
            creds["password"] = {"config": {"hashed_password": cfg["hashed_password"]}}
        elif ctype == "oidc" and cfg.get("providers"):
            creds["oidc"] = {"config": {"providers": [{"provider": p["provider"], "subject": p["subject"]} for p in cfg["providers"]]}}
    body = {"schema_id": i["schema_id"], "traits": i["traits"], "state": i["state"], "external_id": i["id"],
            "metadata_public": i.get("metadata_public"), "metadata_admin": i.get("metadata_admin"),
            "verifiable_addresses": i.get("verifiable_addresses", []), "recovery_addresses": i.get("recovery_addresses", []),
            "credentials": creds}
    r = post(DST + "/admin/identities", body)
```

The old identity ID goes into `external_id`, which Kratos keeps unique across identities, so references in other systems (Keto tuples, application tables) can be remapped.

Output (Kratos v26.2.0 for both, Python 3.13, captured 2026-11-29). Two runs were identical except for identity IDs and token values, which are random and shortened here:

```text
== 1. The old deployment (source, bcrypt) has Asha with a password, Ravi with GitHub sign-in, and Asha has a live session
Asha's stored hash on source: $2a$12$...   session token: ory_st_...

== 2. Export from source, import into target (Kratos admin API on both sides)
export asha@example.com: id=2d7a1da7... credential types=['password'] exportable=['password']
import asha@example.com: new id=7377e863... external_id=2d7a1da7...
export ravi@example.com: id=2467adb7... credential types=['oidc', 'password'] exportable=['oidc']
import ravi@example.com: new id=a775d4fb... external_id=2467adb7...

== 3. On the target
Asha signs in with her old password: session active=True, identity external_id=2d7a1da7...
Asha's stored hash on target after that login: $argon2...
Asha's verified address carried over: True
Ravi's OIDC identifier on target: ['github:1234567']
Asha's session token from the source, presented to the target: HTTP 401
The same token on the source: HTTP 200
```

### Reading the output

- **Passwords move as hashes.** The export contained Asha's bcrypt hash; the import stored it as is; her old password worked on the target. Kratos then re-hashed it with the target's configured algorithm, so the stored value changed from `$2a$12$` to `$argon2`. The import documentation describes this: Kratos "can compare stored BCrypt hash and migrate if configured hasher (`hashers.algorithm`) isn't BCrypt." Users never notice; hashes upgrade as people sign in.
- **Social sign-in moves as provider and subject.** Ravi's `github:1234567` link carried over, so his next GitHub login finds the same identity, provided the target has a provider with the same ID (`github`). His password credential held no hash, so the script skipped it.
- **New IDs, old IDs kept.** Each identity got a new ID; the old one is in `external_id`. Plan a remapping step for everything that stores identity IDs.
- **Sessions do not move.** Asha's source session token was unknown to the target (`401`) and still valid on the source (`200`). Every user signs in again after the cut-over; revoke source sessions when you switch, or they stay valid against the old system.
- **What the export includes is sensitive.** `include_credential=password` returns every password hash, and `include_credential=oidc` returns decrypted provider tokens ([[10 - Admin APIs and Identity Management]]). Treat the export like a database dump: encrypt it, keep it off laptops, delete it after the move.

What the open-source import accepts, from `IdentityWithCredentials` in `identity/handler.go` at `v26.2.0`: `password`, `oidc` and `saml` credentials only. The current import documentation also shows sections for importing TOTP, passkey and WebAuthn credentials and organization-specific connections; Kratos v26.2.0's open-source handler has no fields for them, so moving to an open-source target means users re-enrol second factors and passkeys. For hashes in formats Kratos cannot verify, or when you cannot export hashes at all (moving off a provider that will not release them), Kratos supports a password migration webhook: import with `use_password_migration_hook: true` and Kratos calls your hook with the identifier and password at the user's next login (`25_import-user-accounts-identities.mdx`, "Password migration using a web hook"; the field exists in `identity/handler.go` at `v26.2.0`).

Hydra clients, consents and signing keys, and Keto tuples, are separate migrations, each through their own admin APIs. Changing Hydra's signing keys invalidates every issued JWT; changing the issuer URL breaks every relying party's configuration ([[07 - Hydra JWKS and Key Rotation]]).

## What each party trusts

| Edition | You trust | Ory trusts you to |
|---|---|---|
| Open source | Your own operations and the community's releases | Nothing; there is no contract |
| OEL | Ory's builds and patch timelines, under contract | Deploy patched builds and run the infrastructure |
| Ory Network | Ory with your users' personal data, credentials and availability; Ory's certifications | Configure projects, protect API keys, choose the region correctly at creation |

## How it looks in Ory

- The APIs are shared: an app written against Kratos's and Hydra's public and admin APIs works against Ory Network, with API keys added to admin calls. That is what makes migration in either direction realistic.
- Ory Network adds things this book built by hand: the Ory Account Experience (a hosted login UI, `docs/kratos/bring-your-own-ui/20_configure-ory-to-use-your-ui.mdx`), organizations for B2B SSO, SCIM, custom domains, and a console.
- OEL adds builds, not new services: the documentation calls it a "drop-in replacement" for open source.
- Polis is in the OEL list and on Ory Network as Enterprise SSO and Directory Sync; the open-source Polis from the last two chapters stays Apache 2.0.

## In the homelab

The homelab runs open-source Ory on its own microk8s cluster, and this book assumes that throughout. The options, for you to decide, with no change made here:

| Option | Pros | Cons |
|---|---|---|
| Stay open source, self-hosted | Free; full control and inspection; matches every chapter and lab; learning value | You patch, back up, rotate secrets and keep admin APIs internal; upgrades may need downtime |
| Ory Network Developer (free) next to the homelab for comparison | Shows the hosted console, organizations and `ory tunnel` without cost | Personal data leaves the homelab; free tier has no custom domain, so cookies cannot sit on `*.lab.sanskararora.in` |
| Ory Network paid plan for the homelab | Ory operates everything; custom domain | $770 per year at 2026-11-29 prices for a lab; less to learn about operations |
| OEL | Patched builds and support | Custom quote; meant for production businesses, not a lab |

The capstone treats this choice explicitly ([[02 - Capstone Architecture Options and Trust Boundaries]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Migrated users cannot sign in with passwords | Hash format not supported by the target, or hashes not exported (`include_credential=password` missing) |
| Social login creates new accounts after migration | Target provider ID differs from the source's (`github` vs `gh`), or OIDC credentials not imported |
| References break after migration | New identity IDs; `external_id` not used for remapping |
| Old sessions still work against the old system | Source sessions not revoked at cut-over |
| Second factors missing after migration | TOTP, WebAuthn and passkeys not importable into open-source Kratos v26.2.0 |
| Ory Network project in the wrong region | Region chosen at creation; changing it needs Ory Support |
| Surprise bill | Usage priced per aDAU, M2M token and permission check; check-heavy authorization or token-per-request services multiply |

## Debugging

- Dry-run a migration on a copy: export, import into a scratch Kratos, sign in as a sample of users with each credential type.
- Compare counts per state and per credential type between source and target after import.
- For Ory Network, use the console's usage pages and estimate aDAU, M2M token and permission check counts from your own logs before choosing a plan.

## When to use which edition

| Situation | Edition |
|---|---|
| Learning, homelab, development | Open source |
| Production, team able to operate databases and patch quickly, downtime windows acceptable | Open source, optionally with the Continuous Security License for CVE patches |
| Production at scale, zero-downtime upgrades, multi-region, contractual SLAs, ROPC or Kratos organizations on your own infrastructure | OEL |
| Small team, no wish to operate identity infrastructure, EU or US residency enough | Ory Network Production or Growth |
| B2B SaaS needing SAML, SCIM and many organizations without running Polis | Ory Network Enterprise, or OEL |
| Regulated, air-gapped or sovereign environments | OEL or open source |

## Key takeaways

- The same APIs run in three editions: open source (free, you operate), OEL (you operate Ory's commercial builds with support), and Ory Network (Ory operates).
- Kratos organizations, Kratos SCIM and the Hydra ROPC grant are not in open-source builds; Polis covers enterprise SSO and directory sync for open source.
- Ory Network pricing (dated 2026-11-29) is a yearly base plus usage per aDAU, M2M token and permission check; SAML SSO and SCIM sit in Enterprise.
- Ory Network homes personal data in the EU or US per project, permanently.
- Identities move with the admin APIs: password hashes and social links carry over and hashes upgrade on login; sessions, IDs, and in open-source Kratos v26.2.0 second factors and passkeys do not.

## Common misconceptions

- **"Self-hosting is free."** The licence is; operating, patching and securing it is your time.
- **"Ory Network is a different product."** It exposes the same APIs; migration is an export and import, not a rewrite.
- **"OEL is Ory Network on my servers."** It is commercial builds of the open-source services with enterprise features and support; there is no hosted console implied.
- **"Migration logs nobody out."** Sessions never transfer; plan a sign-in for everyone.
- **"Ory's certifications cover my deployment."** Only Ory Network's; a self-hosted deployment is yours to certify.

## Self-check questions

1. Name three features this book needed that open-source builds lack, and the open-source workaround for two of them.
2. What are the two billing dimensions besides aDAU on Ory Network, and how is aDAU computed?
3. Why did Asha's stored hash change after her first login on the target?
4. Why did Asha's session token fail on the target, and what must you do with the source sessions at cut-over?
5. What does `external_id` give you in a migration?
6. What can an Ory Network customer not change after creating a project?

> [!success]- Answers
> 1. Kratos organizations (workaround: Polis connections plus Kratos generic OIDC providers), Kratos SCIM (workaround: Polis Directory Sync with a webhook into the Kratos admin API), and the Hydra ROPC grant (no workaround; RFC 9700 advises against ROPC anyway).
> 2. M2M tokens (client-credentials tokens issued) and permission checks (calls to the check API). aDAU is the sum of daily unique active users over a month divided by the number of days.
> 3. The target's `hashers.algorithm` is Argon2; Kratos verified her bcrypt hash and then re-hashed the password with Argon2.
> 4. Sessions live in the source's database; the target has no record of them. Revoke the source sessions (or shut the source down) so old tokens stop working, and expect every user to sign in again.
> 5. The old identity ID stored on the new identity, unique across identities, so other systems' references can be mapped to the new ID.
> 6. The personal data region; moving it is an administrative action through Ory Support.

## Exercises

1. Extend `migrate.py` to paginate with Kratos's `page_token`, and test it with 600 identities.
2. Add a TOTP credential to Asha on the source, migrate, and record what she sees on the target. Write the user communication you would send.
3. Import a user with `use_password_migration_hook: true`, write a 20-line webhook that checks the password against a legacy hash format, and confirm the stored hash after login.
4. Estimate a yearly Ory Network bill for an app with 2,000 aDAU, 50,000 M2M tokens and 3 million permission checks per month at the dated prices, then compare it with your estimate of operating time for self-hosting.
5. Write down, for the homelab, which edition you would choose and the two facts that would change your mind.

## What changed in your mental model?

Before: the edition question looked like a price question. After: it is a question of who does which duties, which features you need, and where personal data may live. Because the APIs are shared, the choice can be reversed: identities move with their password hashes and social links. Sessions, IDs and second factors are what make a move visible to users.

## Can you explain this to a teammate?

A teammate proposes moving from self-hosted Kratos to Ory Network "over a weekend, invisibly". Using the demo output, explain in two minutes what users will notice and what must be planned.

## Red-team this design

> A company migrates from self-hosted Kratos to Ory Network. A developer runs the export with `include_credential=password&include_credential=oidc` from a laptop, saves it to a shared drive "for the import team", imports with new provider IDs because the old ones were "messy", keeps the self-hosted Kratos running for a month as a fallback with its public API still exposed, and creates the Ory Network project in the US region because the default was selected, although most users are in the EU.

What can go wrong?

> [!success]- Discussion
> - **Export on a shared drive:** every password hash and decrypted social provider token is now in a document store; anyone with access can crack weak passwords offline and use provider tokens.
> - **New provider IDs:** social sign-in identifiers no longer match; returning users create duplicate accounts or are refused.
> - **Old Kratos still public:** existing sessions stay valid, and password logins against the old system keep working with old credentials, including for users who changed their password on the new system.
> - **Wrong region:** EU personal data is stored in the US, and the choice is permanent for that project; fixing it needs Ory Support.
> - **Better design:** run the export on a host inside the old network and stream it to the import; keep provider IDs identical; revoke all source sessions and disable the old public API at cut-over; choose the region deliberately; delete the export when done; communicate the re-login.

## Common interview and system-design question

*"Should we self-host our identity system or buy a managed one?"* A strong answer compares duties rather than licences: patching, upgrades, backups, key rotation, admin API isolation and on-call versus vendor dependence, residency and price model. It names the features that only commercial editions have, estimates usage costs with the vendor's billing units, and explains the exit path: what migrates through standard APIs (identities, password hashes, social links) and what does not (sessions, second factors in some targets). Strong candidates mention compliance scope: a vendor's certifications cover the vendor, not your self-hosted copy.

## What to build next

Do exercise 4 with numbers from a real or imagined app, then move on to architecture patterns, where the edition choice meets concrete designs, starting with the simplest: [[01 - Single Web App with Kratos Only]].

**Next:** [[01 - Single Web App with Kratos Only]]
