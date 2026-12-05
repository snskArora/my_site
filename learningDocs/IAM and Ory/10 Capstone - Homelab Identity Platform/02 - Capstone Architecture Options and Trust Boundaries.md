#iam-ory #capstone

# Capstone architecture options and trust boundaries

> [!abstract] What you will learn
> - The four ways to put the homelab's tools behind Ory: OpenID Connect (OIDC) in Envoy Gateway itself, external authorization through Oathkeeper or a small service of your own, each app speaking OIDC to Hydra, and Cloudflare Access as an outside alternative.
> - Every trust boundary in the homelab once Ory is added, including the two that the inventory exposed: the Cloudflare tunnel that skips Envoy, and the static sites that share the registrable domain with every tool.
> - A captured verification, against Kratos and Hydra v26.2.0, of the assumptions each option rests on: which hosts receive the Kratos session cookie for each cookie-domain setting, whether forward-auth works on a sibling host, what a forged identity header does on each path, and what the admin APIs give anyone who reaches them.
> - How many sessions each option creates, and what that means for logout and offboarding later.
> - The architecture, public-path, hostname and cookie-domain, admin-isolation and internal-trust decisions, each as options with trade-offs and the open item it closes.

## The problem

[[01 - Capstone Requirements and Inventory]] ended with a platform of three kinds of tools and two ways in. Grafana and Airflow have their own logins and can be configured as OIDC clients. vmui and the VictoriaLogs UI have no login at all. Jellyfin and GoatCounter have their own users and unverified OIDC support. On the LAN, requests come through Envoy Gateway; from the internet, the Cloudflare tunnel delivers them straight to the Grafana and Airflow Services, past Envoy.

The capstone needs one design that puts all of that behind an Ory login (requirement R1), protects tools without a login at a gateway that cannot be bypassed (R9), and keeps the admin APIs private (N4). There is no single right answer: each option moves a different trust decision to a different component. This chapter lays the options side by side, draws the trust boundaries each one creates, checks the assumptions behind them on real Kratos and Hydra, and leaves the choice to you.

The generic version of this chapter is [[12 - Self-Hosted Platform SSO]], with a captured run of real Grafana 13.3.2 against Hydra and Kratos. This chapter applies it to the homelab's actual hostnames, gateway and tunnel.

## The building blocks

Three Ory pieces and two non-Ory pieces can enforce a login. Knowing exactly what each one checks is the basis for every option.

| Piece | What it checks per request | Session it keeps | Covered in |
|---|---|---|---|
| Kratos `whoami` | The `ory_kratos_session` cookie (or a session token) against its database | The Kratos session, server-side; revocation is effective on the next call | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| Hydra | Nothing per request to a tool; it issues ID, access and refresh tokens at login and refresh | A Hydra login session (`ory_hydra_session`) plus consent grants | [[09 - Hydra and Kratos Together]] |
| Oathkeeper (decision mode) | Whatever its rule's authenticator says: `cookie_session` asks Kratos, `oauth2_introspection` asks Hydra, `jwt` checks a signature | None of its own | [[01 - What Oathkeeper Is]], [[02 - Oathkeeper Rules]] |
| Envoy Gateway `SecurityPolicy` | `oidc`: its own encrypted token cookies. `jwt`: a bearer JWT. `extAuth`: whatever an external service answers | With `oidc`, a gateway session per host (cookies scoped to the request host unless `cookieDomain` is set); refresh on by default | [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] |
| Cloudflare Access | Its own login at Cloudflare's edge, then a signed application token sent to the origin "as a `Cf-Access-Jwt-Assertion` request header" ([Cloudflare, Validate JWTs](https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/), read 2026-11-29) | Cloudflare's session | The lab already uses it for `hooks.sanskararora.in` |

> [!info] Standard versus implementation
> Only the tool-to-Hydra leg is a standard (OpenID Connect Core with PKCE). Forward-auth, Kratos `whoami`, Oathkeeper rules, Envoy Gateway's `SecurityPolicy` and Cloudflare Access application tokens are product features. That is why every option below needs the verification section: there is no specification to fall back on when a product's behaviour surprises you.

## The four options

### Option 1: OIDC in Envoy Gateway

Each protected route gets a `SecurityPolicy` with an `oidc` block whose provider is Hydra; Hydra sends the browser to Kratos for the actual login ([[09 - Hydra and Kratos Together]]). Envoy runs the authorization code flow, keeps the tokens in encrypted cookies, and refreshes them.

```mermaid
flowchart LR
    B["Browser"] --> EG["Envoy Gateway: SecurityPolicy oidc per route"]
    EG -->|"no gateway cookie: 302 to Hydra"| H["Hydra"]
    H --> K["Kratos login UI"]
    EG -->|"valid gateway cookie"| T["vmui, VictoriaLogs UI, any tool"]
```

What it means here: no new component, but every protected host becomes a Hydra client (or shares one through `cookieDomain`), and a third session system (the gateway's) joins Kratos's and Hydra's. The Envoy Gateway v1.9 documentation states the gateway's OIDC "requires the redirect URL to be HTTPS", so the plain-HTTP `metrics.sunny` hostname cannot use it. It protects only routes Envoy serves: the tunnel path is untouched.

### Option 2: external authorization through Oathkeeper

Each protected route gets a `SecurityPolicy` with `extAuth` pointing at Oathkeeper's decision API; an Oathkeeper rule with the `cookie_session` authenticator asks Kratos `whoami` and returns identity headers that Envoy copies to the tool.

What it means here: one Kratos session works for every gateway-protected tool, revocation is immediate, and Keto checks can be added per rule later. It adds a Deployment, a rules file and three header traps captured in [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]: forward `accept` or browsers get JSON `401`s, never forward `x-forwarded-*` or a client chooses which rule is evaluated, and set or strip identity headers on every route. It needs the Kratos cookie to reach the tool's host, which is a cookie-domain decision (D3), and it also protects only Envoy's routes.

### Option 3: external authorization through a small service of your own

The same `extAuth` wiring, but the authorizer is a few dozen lines of Go that call Kratos `whoami`, strip and set identity headers, and answer `200`, `303` to login, `403` or `503`. The verification below runs exactly such a gateway.

What it means here: no Oathkeeper, full control, and you own the security-critical code (header handling, fail-closed behaviour, redirect validation) that Oathkeeper already has. Same cookie-domain dependency and same Envoy-only reach as option 2.

### Option 4: every app speaks OIDC itself

Grafana and Airflow become Hydra clients with their own OIDC configuration; the tools without a login still need option 1, 2 or 3. This is shape A of [[12 - Self-Hosted Platform SSO]].

What it means here: it is the only option that protects the public hostnames without touching the tunnel, because the login is enforced by the app wherever the request comes from. Each app keeps its own session after login, so logout and offboarding reach it only through refresh or session expiry ([[12 - Self-Hosted Platform SSO]], sections 6 and 7 of its run). Grafana's `use_pkce` and `validate_id_token` default to off and must be turned on; Airflow's OIDC route depends on which auth manager 3.2.2 offers ([[09 - Grafana and Airflow via OIDC]]).

### The outside alternative: Cloudflare Access

Cloudflare Access puts a login at Cloudflare's edge in front of a public hostname, then forwards the request through the tunnel with a signed token. The lab's `decision.md` once chose this for public Grafana, with Grafana trusting the Access JWT (item R6), and the Cloudflare README lists it as a known gap that only `hooks` has it.

What it means here: it protects only hostnames proxied through Cloudflare. The lab's own decision log notes that "Cloudflare Access does not apply to DNS-only .lab names", so every LAN path needs one of the other options anyway. The origin must validate the token: Cloudflare's guide says to confirm that "`aud` contains your application's AUD tag" and that "`iss` matches your expected team domain", using the keys at `https://<your-team-name>.cloudflareaccess.com/cdn-cgi/access/certs`. Without that check, anything that reaches the origin some other way passes. And it makes Cloudflare an identity provider in your design, outside the open-source Ory stack the book is built on (N1).

### Side by side

| Property | 1. Envoy OIDC | 2. Envoy extAuth to Oathkeeper | 3. Envoy extAuth to own service | 4. App-native OIDC | Cloudflare Access |
|---|---|---|---|---|---|
| Tools without a login | Yes | Yes | Yes | No (needs 1, 2 or 3) | Public hostnames only |
| Covers the tunnel path as configured today | No | No | No | Yes | Yes |
| Covers the LAN path | Yes | Yes | Yes | Yes | No |
| New components | None | Oathkeeper | Your service | None | None in the cluster |
| Sessions after one login | Kratos, Hydra, gateway per host | Kratos only for gateway tools | Kratos only | Kratos, Hydra, one per app | Cloudflare's, plus the app's |
| Revocation reaches the tool | At the gateway's next refresh | Next request | Next request | At the app's refresh or session end | At Cloudflare's session end |
| Needs Kratos cookie on the tool's host | No | Yes | Yes | No | No |
| Works for `metrics.sunny` (plain HTTP) | No (HTTPS redirect URL required) | Only if the Kratos cookie reaches it (verification: it does not) | Same | n/a | No |
| Per-object permissions (Keto) | No | `remote_json` rule | Your code | In each app | No |
| Main risk | A third session system; JWT `exp` cannot be required in its `jwt` provider | Header-list mistakes | Your own bugs in security code | Each app's defaults (Grafana PKCE and ID-token validation off) | Bypass if the origin does not validate the token |

## Trust boundaries

A trust boundary is a line where data passes between components that trust each other differently; anything crossing it must be verified, not assumed ([[11 - Trust Boundaries and Threat Modeling Basics]]). The homelab with Ory added has these, whichever option you choose:

```mermaid
flowchart TB
    subgraph Internet["Internet: untrusted"]
        M["Mallory"]
        B1["Your browser away from home"]
        GH["GitHub (upstream identity provider)"]
    end
    subgraph CFE["Cloudflare: trusted for TLS and routing"]
        CF["Edge, optional Access"]
    end
    subgraph LAN["House and lab networks: semi-trusted"]
        B2["Your browser at home"]
        DEV["Other devices on the LAN"]
    end
    subgraph K8S["Cluster"]
        CFD["cloudflared"]
        EG["Envoy Gateway"]
        subgraph Tools["Tool zone"]
            T["Grafana, Airflow, vmui, VictoriaLogs UI, Jellyfin"]
        end
        subgraph Ident["Identity zone"]
            KP["Kratos and Hydra public APIs, login UI"]
            KA["Kratos, Hydra, Keto admin APIs"]
        end
        PG["Postgres pg-lan"]
    end
    STATIC["Static sites on sanskararora.in (built by CI)"]
    M --> CF
    B1 --> CF
    CF -->|"TB2: tunnel"| CFD
    CFD -->|"TB3: plain HTTP, skips Envoy"| T
    B2 -->|"TB4"| EG
    DEV -->|"TB4"| EG
    EG -->|"TB5: identity headers"| T
    EG --> KP
    T -->|"TB6: OIDC"| KP
    KP -->|"TB9: OIDC sign-in"| GH
    KP -.->|"TB7: must be network-isolated"| KA
    KA -->|"TB8"| PG
    DEV -.->|"TB8: pg-lan reachable from the LAN"| PG
    STATIC -.->|"TB10: same registrable domain"| B1
```

| Boundary | What crosses it | What the receiving side trusts | What must enforce it |
|---|---|---|---|
| TB1 Browser to edge (Cloudflare or Envoy) | Cookies for Kratos, Hydra and every tool | That the browser speaks HTTPS to the right host | HSTS and HTTP-to-HTTPS redirects on every login hostname (gaps G1, G2) |
| TB2 Cloudflare to cloudflared | Every public request, decrypted at Cloudflare | Cloudflare, completely: it terminates TLS and sees plaintext | Your choice to use Cloudflare; Access if you want a gate here |
| TB3 cloudflared to tool Services | Public requests as plain HTTP inside the cluster | Whatever cloudflared sends, including client-IP headers Cloudflare adds | Only app-native login (option 4) or routing the tunnel through the gateway (D2) |
| TB4 LAN to Envoy Gateway | LAN requests, including from devices you do not control | Nothing beyond TLS | The `SecurityPolicy` of options 1 to 3 |
| TB5 Gateway to tool | Identity headers (`X-Auth-User`) | That headers came from the gateway | NetworkPolicy, so that only the gateway reaches tools that believe headers (verification, step B) |
| TB6 Tool to Hydra | Authorization codes, tokens, client secrets | Hydra's TLS and signatures | Each tool validating ID tokens and using PKCE |
| TB7 Anything to Ory admin APIs | Identity export, session revocation, client creation | Nothing: the admin APIs have no authentication (verification, step C) | NetworkPolicy and binding admin ports to internal addresses (N4) |
| TB8 Ory to Postgres | Every identity, session, client and key | The Postgres role's password | Roles per component; pg_hba or not exposing those roles on `pg-lan` ([[03 - Capstone Identity Schema and Data Model]]) |
| TB9 Kratos to GitHub | That a person controls a GitHub account | GitHub's authentication, not your membership rules | Your registration policy ([[07 - Federating GitHub]]) |
| TB10 Static sites to browsers on the same registrable domain | Pages built by CI from the `my_site` repository | Nothing, but a parent-domain cookie reaches them, and they can set cookies for the parent domain | Keeping the Kratos cookie domain off `sanskararora.in` (verification, step A) |

> [!warning] Trap
> TB3 is the boundary most designs forget. Options 1, 2 and 3 enforce the login inside Envoy, and the tunnel's routes in `Pulumi.lab.yaml` point at `grafana.monitoring.svc.cluster.local` and `airflow-api-server.airflow.svc.cluster.local` directly. Until D2 is decided, a gateway-only design leaves both public hostnames exactly as they are today.

## Verifying the assumptions

Each option rests on assumptions about cookies, headers and admin APIs. The verification program checks them on real Kratos and Hydra v26.2.0 with the homelab's real hostnames, resolved to `127.0.0.1` inside the program so that nothing touches the real homelab.

`demos/10-capstone/02-trust-boundaries/` contains:

- `kratos.yml`: Kratos with its public base URL at `http://auth.lab.sanskararora.in:24620/`, password login, registration disabled. `run.sh` starts it three times, with `session.cookie.domain` unset, set to `lab.sanskararora.in` and set to `sanskararora.in` (through the `SESSION_COOKIE_DOMAIN` environment variable).
- `main.go` (Go 1.27.4, standard library plus `golang.org/x/net/publicsuffix`): a scripted browser with an RFC 6265 cookie jar that uses the public suffix list, a forward-auth gateway on `metrics.lab.sanskararora.in:24624` that does what option 3 (or option 2's Oathkeeper rule) does, and a stand-in for vmui on port 24625 that believes `X-Auth-User`.
- `hydra.yml`: Hydra, only for the admin API check.

The gateway, from `main.go`:

```go
func gateway(w http.ResponseWriter, r *http.Request) {
	r.Header.Del("X-Auth-User")
	req, _ := http.NewRequest("GET", kratosPublic+"/sessions/whoami", nil)
	req.Header.Set("Cookie", r.Header.Get("Cookie"))
	resp, err := (&http.Client{Transport: transport, Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		http.Error(w, "identity service unavailable", http.StatusServiceUnavailable)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		http.Redirect(w, r, kratosPublic+"/self-service/login/browser?return_to="+url.QueryEscape(gatewayURL+r.URL.Path), http.StatusSeeOther)
		return
	}
	var s struct {
		Identity struct {
			Traits struct{ Email string } `json:"traits"`
		} `json:"identity"`
	}
	json.NewDecoder(resp.Body).Decode(&s)
	out, _ := http.NewRequest(r.Method, toolDirect+r.URL.Path, nil)
	out.Header.Set("X-Auth-User", s.Identity.Traits.Email)
	up, err := http.DefaultClient.Do(out)
	if err != nil {
		http.Error(w, "upstream error", http.StatusBadGateway)
		return
	}
	defer up.Body.Close()
	io.Copy(w, up.Body)
}
```

For each cookie-domain setting, the program creates Asha through the admin API, logs her in through a browser login flow at `auth.lab.sanskararora.in`, prints the `Set-Cookie` header (value hidden), asks the cookie jar which of the homelab's hostnames would receive `ory_kratos_session`, and opens vmui through the gateway. A last pass checks the gateway-to-tool and admin-API boundaries.

> [!warning] Toy code
> Kratos and Hydra run with `--dev` over plain HTTP, which removes the `Secure` flag from Kratos's cookie; in production the jar would also refuse to send it over `http://`. The gateway is a few lines of Go without TLS, a login UI or redirect validation. It exists to test the boundaries, not to deploy.

Run it with `demos/10-capstone/02-trust-boundaries/run.sh` (set `ORY_BIN` if your Ory binaries are not in `demos/bin`). Output (Kratos and Hydra built from the v26.2.0 tag, Go 1.27.4, captured 2026-11-29; a second run differed only in the `Expires` timestamps):

```text
run on 2026-11-29 with kratos and hydra built from the v26.2.0 tag (hydra reports v26.2.0), go1.27.4

== session.cookie.domain = (unset: host-only)
  login HTTP 200, Set-Cookie: ory_kratos_session=<value>; Path=/; Expires=Mon, 30 Nov 2026 16:52:23 GMT; Max-Age=86399; HttpOnly; SameSite=Lax
  hosts the browser sends ory_kratos_session to: auth.lab.sanskararora.in
  forward-auth gateway on metrics.lab.sanskararora.in: HTTP 303 -> http://auth.lab.sanskararora.in:24620/self-service/login/browser

== session.cookie.domain = lab.sanskararora.in
  login HTTP 200, Set-Cookie: ory_kratos_session=<value>; Path=/; Domain=lab.sanskararora.in; Expires=Mon, 30 Nov 2026 16:52:23 GMT; Max-Age=86399; HttpOnly; SameSite=Lax
  hosts the browser sends ory_kratos_session to: auth.lab.sanskararora.in metrics.lab.sanskararora.in logs.lab.sanskararora.in grafana.lab.sanskararora.in
  forward-auth gateway on metrics.lab.sanskararora.in: HTTP 200 vmui: request seen as asha@example.com

== session.cookie.domain = sanskararora.in
  login HTTP 200, Set-Cookie: ory_kratos_session=<value>; Path=/; Domain=sanskararora.in; Expires=Mon, 30 Nov 2026 16:52:24 GMT; Max-Age=86399; HttpOnly; SameSite=Lax
  hosts the browser sends ory_kratos_session to: auth.lab.sanskararora.in metrics.lab.sanskararora.in logs.lab.sanskararora.in grafana.lab.sanskararora.in grafana.sanskararora.in airflow.sanskararora.in notes.sanskararora.in sanskararora.in
  forward-auth gateway on metrics.lab.sanskararora.in: HTTP 200 vmui: request seen as asha@example.com

== Boundary: gateway to tool (header trust)
  Mallory, forged X-Auth-User, through the gateway: HTTP 303 -> http://auth.lab.sanskararora.in:24620/self-service/login/browser
  Mallory, same header, straight to the tool's port (a path that skips the gateway): HTTP 200 vmui: request seen as you@sanskararora.in
== Boundary: Ory admin APIs (no credentials sent anywhere below)
  Kratos admin GET /admin/identities: HTTP 200, 1 identities listed
  Kratos admin GET /admin/identities/{id}?include_credential=password: HTTP 200, hashed_password $2a$12$...
  Kratos PUBLIC port GET /admin/identities: HTTP 307 Location: http://127.0.0.1:24621/admin/identities
  Hydra admin GET /admin/clients: HTTP 200
  Hydra admin POST /admin/clients: HTTP 201, client_id mallory-cli, client_secret returned: true
```

### Reading the output

- **Step A, host-only cookie.** With `session.cookie.domain` unset, Kratos sent no `Domain` attribute, and the jar returned the cookie only to `auth.lab.sanskararora.in`, as RFC 6265 §4.1.2.3 specifies: "If the server omits the Domain attribute, the user agent will return the cookie only to the origin server." Asha was logged in, yet the forward-auth gateway on `metrics.lab.sanskararora.in` received no cookie and sent her to the login page. **Options 2 and 3 cannot work with a host-only Kratos cookie** unless every tool is served on the auth hostname itself.
- **Step A, `lab.sanskararora.in`.** The cookie reached the four `*.lab` hosts and nothing else, and the gateway let Asha through. The public `grafana.sanskararora.in` and `airflow.sanskararora.in` did not get it, so a forward-auth design on the public hostnames would need a different domain or a second auth host. `metrics.sunny` never appears in any line: no cookie for `sanskararora.in` names can ever reach it, so a gateway login on that hostname cannot use the Kratos session at all.
- **Step A, `sanskararora.in`.** The cookie reached every host under the registrable domain, including the public main site and notes site, which are built by CI from another repository. The cookie is `HttpOnly`, so page scripts cannot read it, but every request to those sites carries the session, and those sites can set cookies for the parent domain that the auth host will receive (cookie tossing, [[02 - Threat Model - Session Cookies]]). This is TB10.
- **Every login.** `Max-Age=86399` and an `Expires` date: Kratos's default session is a persistent cookie for `session.lifespan` (24 hours), surviving browser restarts. `SameSite=Lax` and `HttpOnly` are set. Lifespan and persistence are decisions for [[03 - Capstone Identity Schema and Data Model]] and [[05 - Capstone Sequence Diagrams]].
- **Step B, the gateway-to-tool boundary.** Through the gateway, a forged `X-Auth-User` was stripped and Mallory was sent to log in. Straight to the tool's port, the same header was believed. In the homelab, "a path that skips the gateway" is any pod in the cluster today (no NetworkPolicy, gap G7), and it is exactly what the tunnel does for Grafana and Airflow.
- **Step C, the admin APIs.** With no credentials, Kratos's admin API listed identities and returned Asha's password hash (`$2a$12$...`, bcrypt cost 12); Hydra's admin API listed clients and created a new one, returning its secret, which can then mint tokens. Kratos's public port answered an admin path with a `307` naming the admin address. TB7 has no protection except the network.

### Assumptions verified elsewhere

| Assumption an option relies on | Verdict | Where it was captured |
|---|---|---|
| Envoy's `extAuth` forwards the headers Oathkeeper needs | Only those listed; `accept` and `cookie` must be added | [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] |
| Forwarding `x-forwarded-*` to Oathkeeper is harmless | No: a client chose the rule and bypassed the login | Same |
| Envoy Gateway's `jwt` provider rejects tokens without `exp` | No: accepted | Same |
| An Oathkeeper `jwt` rule rejects Hydra ID tokens used as access tokens | Only with `trusted_issuers` and `target_audience` configured | [[13 - JWT Validation and Attacks]] |
| Kratos records the real client address | No: it trusts client-IP headers without a proxy check, so the gateway (and cloudflared's path) must overwrite them | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| A Kratos session gives SSO into OIDC tools | Not for the first OIDC tool: Kratos re-authenticates when Hydra has no login session | [[12 - Self-Hosted Platform SSO]] |
| Platform logout ends app sessions | No: Grafana kept its session | Same |

## How it looks in Ory

- **Kratos** owns identities and the session in every option. Its `session.cookie.domain` decides which hosts can use that session directly (step A). Its public base URL is one hostname, so the auth hostname is part of the architecture (D3), and its `selfservice.allowed_return_urls` must list exactly the tool URLs that may be returned to, not a wildcard ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).
- **Hydra** appears in options 1 and 4: as the OIDC provider for Envoy (one client per protected host or per shared cookie domain) or for each app. Its configuration for this homelab carries the open items from Module 03 (`oauth2.pkce.enforced: true`, exact scopes, no dynamic registration), decided in [[03 - Capstone Identity Schema and Data Model]] and [[04 - Capstone API Contracts]].
- **Oathkeeper** appears only in option 2. If chosen, run it with `log.level: warn` (it logs every configuration value at startup at info level, [[06 - Reading Ory Logs and Errors]]), keep its API port 4456 reachable only from Envoy, and configure `trusted_issuers`, `target_audience` and required `exp` on every `jwt` authenticator.
- **Keto** is independent of the gateway choice: options 2 and 3 can ask it per request, option 4 apps ask it in their own code, option 1 cannot.

## In the homelab

What each option would change in the lab repository, as a preview for [[06 - Deploying Kratos and Hydra with Flux]] and [[08 - Login Wall for vmui and VictoriaLogs]]. Nothing here has been applied.

| Option | Files that change | Notes from the inventory |
|---|---|---|
| 1. Envoy OIDC | A `SecurityPolicy` per protected `HTTPRoute`; a Secret per Hydra client; Hydra clients | The vmui route is generated by the `victoria-metrics-single` chart and covers both `metrics.lab.sanskararora.in` and `metrics.sunny`; the policy attaches to the route, so both hostnames are affected |
| 2. Oathkeeper | Oathkeeper HelmRelease and rules; a `SecurityPolicy` with `extAuth` per route; a `ReferenceGrant` | Oathkeeper chart 0.65.0 ships v26.2.0 |
| 3. Own authorizer | A Deployment and Service in the identity namespace; the same `SecurityPolicy` and `ReferenceGrant` | Your code goes through the same review as Ory's |
| 4. App-native OIDC | `grafana.ini` `auth.generic_oauth` in `grafana.yaml`; Airflow auth manager settings in `helmrelease.yaml`; Hydra clients | Grafana's `root_url` is `https://grafana.lab.sanskararora.in`, so a public-hostname login needs its redirect URI story settled first |
| Cloudflare Access | `serviceTokenApps` is the only Access shape the Pulumi program supports today; an interactive Access application with an identity provider would be new code in `__main__.py` | Plus token validation in each origin |
| Routing the tunnel through Envoy (D2, option B) | `Pulumi.lab.yaml` service targets and `httpHostHeader`; a new listener or hostname on the Gateway | The Gateway's listeners accept only `*.lab.sanskararora.in` (HTTPS) and `*.sunny` (HTTP) today |

## Failure modes

| Symptom | Likely cause |
|---|---|
| Logged in, but every gateway-protected tool sends you back to login | Host-only Kratos cookie: it never reaches the tool's host (step A) |
| Gateway login works on the LAN, public hostname still shows the tool's own login | The tunnel skips Envoy (TB3) |
| A tool trusts a forged `X-Auth-User` | The request reached the tool without passing the gateway (step B); no NetworkPolicy |
| Anyone in the cluster can list identities or create OAuth clients | Admin APIs reachable (step C) |
| Session cookie sent to the public static sites | Cookie domain set to `sanskararora.in` (step A) |
| Browsers get JSON `401` instead of a login page through Oathkeeper | `accept` not in `headersToExtAuth` |
| Envoy OIDC login loops on `metrics.sunny` | Plain-HTTP hostname; the gateway's OIDC requires an HTTPS redirect URL |
| Logout seems to work, but a gateway OIDC route stays open | The gateway's own session (option 1) is not ended by Kratos logout |

## Debugging

- **Ask the jar, not your intuition.** Which hosts receive a cookie is decided by RFC 6265 domain matching and the public suffix list. The demo's `c.Jar.Cookies(url)` loop, or the browser's DevTools Application panel ([[01 - Browser DevTools for Identity]]), answers it for real hostnames.
- **Test every path to every tool.** For each tool, list its hostnames and entry paths from the inventory, and send an unauthenticated request and a forged-header request down each one.
- **Probe admin APIs from where an attacker would be.** From a throwaway pod in another namespace (in a test cluster, or later with a NetworkPolicy in place), `curl` the Kratos admin `/admin/identities` and Hydra admin `/admin/clients`; anything other than a connection failure is a finding.
- **Read the `Set-Cookie`, not the configuration.** The demo printed what Kratos actually sent; configuration typos (`session.cookie.domain` under the wrong key) show up there first.

## When to use which option

| Situation in this homelab | Options that fit | Why |
|---|---|---|
| A tool with no login, LAN only (vmui, VictoriaLogs UI) | 1, 2 or 3 | Something in front has to enforce the login |
| A tool with OIDC support that is also public (Grafana, Airflow) | 4, or 1 to 3 together with D2 option B | Only app-native login or a tunnel through the gateway covers the public path |
| A tool where you want per-object permissions | 2, 3 or 4 with Keto | Envoy's OIDC cannot ask Keto |
| You want the fewest new moving parts | 1 plus 4 | Envoy already runs; no Oathkeeper |
| You want instant revocation for gateway tools | 2 or 3 | They ask Kratos on every request |
| You want a gate at Cloudflare's edge as well | Cloudflare Access plus any of 1 to 4 | Access alone cannot cover the LAN names |

## Decisions for you

Each decision lists options with trade-offs and names the open item it closes. None has been made for you; later chapters show every option until you choose.

### D1. The architecture for tools without a login

Closes: "DECIDE vmui/VictoriaLogs login wall: A) Envoy Gateway OIDC with Hydra, B) extAuth to Oathkeeper, C) own whoami service" and "DECIDE Oathkeeper vs Envoy Gateway native features for the capstone" ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]); the lab's `todo.md` item "Login wall for vmui with an Envoy Gateway SecurityPolicy".

| Option | Pros | Cons | Trade-off |
|---|---|---|---|
| A. Envoy `oidc` with Hydra (option 1) | No new component; Kubernetes-validated configuration | A third session per host; revocation only at refresh; no Keto; no plain-HTTP hostnames | Simplicity now against slower revocation and more sessions |
| B. Envoy `extAuth` to Oathkeeper (option 2) | One Kratos session; instant revocation; Keto rules later | One more Deployment; header traps; needs a shared cookie domain | Ory-native features against one more component to run |
| C. Envoy `extAuth` to your own service (option 3) | Smallest runtime; you understand every line | You own security-critical code; needs a shared cookie domain | Control against maintenance and review burden |

### D2. How the public path is covered

Closes: "Public hostnames go Cloudflare tunnel -> plain HTTP to services, bypassing Envoy, contradicting the HSTS comment in envoy-gateway-setup.yaml" ([[08 - Session Loss After Deployment and Other Production Surprises]]); where HSTS and the HTTP redirect are added (gaps G1 and G2 of [[01 - Capstone Requirements and Inventory]]); the lab's open `decision.md` item E ("login style") for public Grafana.

| Option | Pros | Cons |
|---|---|---|
| A. Leave the tunnel direct; public tools use app-native OIDC (option 4) | No routing change; login enforced wherever requests come from | Gateway-only tools can never be public; HSTS and the redirect must come from Cloudflare's settings or each app |
| B. Route the tunnel through Envoy Gateway | One enforcement point for both paths; HSTS and header hygiene added once at Envoy | Needs a new listener or hostnames for the public names and `httpHostHeader` in `Pulumi.lab.yaml`; Envoy becomes a dependency of the public path |
| C. Cloudflare Access in front of the public hostnames, plus any option on the LAN | A second, independent gate on the internet path | Cloudflare joins your identity path; two logins unless apps trust the Access token, which they must then validate |
| D. Remove the public hostnames for tools (from D3 of chapter 01, option B) | No public login surface at all | No access away from home without a VPN |

> [!question] Verify against current documentation
> Whether HSTS and an HTTP-to-HTTPS redirect for proxied hostnames are best set in Cloudflare's zone settings, a Cloudflare rule or at the origin was not verified in this book. The lab's Pulumi program already manages one redirect ruleset, so the mechanism exists in its code base; check Cloudflare's current documentation before choosing.

### D3. The auth hostname and the Kratos cookie domain

Closes: "DECIDE capstone cookie domain (host-only or lab.sanskararora.in, not sanskararora.in), lifespan, persistence" ([[02 - Threat Model - Session Cookies]]); "DECIDE: one auth hostname for LAN and tunnel paths, or separate deployments" ([[08 - Session Loss After Deployment and Other Production Surprises]]); "cookie/hostname layout (one auth host vs two subdomains)" ([[09 - Hydra and Kratos Together]]); "Keep all relying parties under sanskararora.in" (Module 02). Lifespan and persistence are left to [[03 - Capstone Identity Schema and Data Model]].

| Option | Cookie reaches (step A) | Pros | Cons |
|---|---|---|---|
| A. `auth.lab.sanskararora.in`, host-only cookie | The auth host only | Smallest cookie scope | Forward-auth (D1 B or C) cannot work; only OIDC-based options remain |
| B. `auth.lab.sanskararora.in`, cookie domain `lab.sanskararora.in` | Every `*.lab` host | Forward-auth works for all LAN tools; static sites and public names never see the cookie | The auth host is LAN-only, so public tools cannot log in unless D2 changes that; every `*.lab` app receives the session cookie |
| C. A public auth host (for example `auth.sanskararora.in`), cookie domain `sanskararora.in` | Every host under the domain, including the static sites | One login for LAN and public names | The session reaches CI-built public sites and can be tossed from them (TB10) |
| D. Two Kratos deployments (LAN and public), each host-only or `lab.`-scoped | Per deployment | Clean separation of LAN and internet paths | Two databases or one shared with two base URLs to reason about; two sets of sessions; twice the operations |

### D4. How OIDC-capable tools integrate

Closes: the part of "DECIDE how the Grafana client is registered" ([[02 - Clients, Redirect URIs, Scopes and Lifetimes]]) that concerns the integration shape; the client details are in [[03 - Capstone Identity Schema and Data Model]]. The lab's R6 ("Grafana trusts Cloudflare Access's signed identity") is option C.

| Option | Pros | Cons |
|---|---|---|
| A. App-native OIDC to Hydra (shape A) | Works on both paths; groups claim maps to roles | Per-app session after login; Grafana's PKCE and ID-token validation must be turned on; Airflow's auth manager to be checked |
| B. Forward-auth plus trusted header (Grafana `auth.proxy`, shape C) | One Kratos session, instant revocation | The tool believes anyone who reaches it (step B): needs NetworkPolicy and the gateway on every path |
| C. Trust Cloudflare Access's token | One login on the public path | Public path only; Cloudflare becomes the identity source for that tool; LAN path still needs A or B |

### D5. How the admin APIs are isolated

Closes: "mTLS or NetworkPolicy for Ory admin APIs" (workload identity sub-module, [[05 - Service-to-Service Authentication Patterns]]); "Kratos admin API on ClusterIP + NetworkPolicy only" ([[10 - Admin APIs and Identity Management]]); "set serve.admin.host explicitly" ([[06 - Ory CLI, API and Config Cheatsheet]]). The isolation itself is required (N4 and step C); only the mechanism is your choice.

| Option | Pros | Cons |
|---|---|---|
| A. NetworkPolicy allowing named callers only, admin ports on ClusterIP Services | Native to Kubernetes; no new component | Your CNI must enforce NetworkPolicy (the lab's scripts reference Calico, which does; confirm on the cluster); a compromised allowed caller still has full admin access |
| B. NetworkPolicy plus mutual TLS (a sidecar or a service mesh) | Caller identity is cryptographic, not just an address | A mesh or certificate tooling the homelab does not run today |
| C. NetworkPolicy plus an authenticating proxy in front of the admin ports | Admin calls get an identity you can log | A proxy you configure and keep secure |

### D6. How internal service-to-service calls are trusted

Closes: "DECIDE capstone internal calls: gateway-minted user context, mTLS, or only NetworkPolicy" ([[06 - Internal Microservices and Service-to-Service Auth]]).

| Option | Pros | Cons |
|---|---|---|
| A. Only NetworkPolicy | Simple; enough while there are few internal callers | A stolen bearer token replays from anywhere inside the allowed set |
| B. Gateway-minted user context (a signed token the gateway or Oathkeeper's `id_token` mutator adds) | Services verify who the user is, not just which pod called | Key management; every service must validate |
| C. Mutual TLS between services | Strong caller identity | Certificate tooling or a mesh |

### D7. The plain-HTTP `metrics.sunny` hostname

Closes: "whether metrics.sunny (plain HTTP) keeps serving vmui" ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]).

| Option | Pros | Cons |
|---|---|---|
| A. Remove `metrics.sunny` from the vmui route | No unauthenticated plain-HTTP path to metrics | Devices that use `.sunny` names switch to `metrics.lab.sanskararora.in` |
| B. Keep it, open | Nothing breaks | A permanent unauthenticated path that bypasses whatever D1 adds (step A: the Kratos cookie can never reach it) |
| C. Keep it with a different gate (for example a static credential) | Keeps the name | A second credential system over plain HTTP, readable on the LAN |

### Summary list

- [ ] D1: tools without a login (A Envoy OIDC, B Oathkeeper, C own authorizer).
- [ ] D2: public path (A app-native OIDC with a direct tunnel, B tunnel through Envoy, C Cloudflare Access, D no public tools).
- [ ] D3: auth hostname and cookie domain (A host-only, B `lab.sanskararora.in`, C `sanskararora.in`, D two deployments).
- [ ] D4: OIDC-capable tools (A app-native OIDC, B trusted header, C Cloudflare Access token).
- [ ] D5: admin API isolation (A NetworkPolicy, B plus mTLS, C plus authenticating proxy).
- [ ] D6: internal calls (A NetworkPolicy only, B gateway-minted context, C mTLS).
- [ ] D7: `metrics.sunny` (A remove, B keep open, C other gate).

## Key takeaways

- Four options enforce the login in different places: Envoy's own OIDC, Envoy external authorization to Oathkeeper or to your own service, and each app's OIDC. Cloudflare Access is an outside gate for public hostnames only.
- In this homelab the tunnel skips Envoy, so gateway-based options do not protect the public hostnames until the tunnel is routed through the gateway or the apps enforce the login themselves.
- Forward-auth needs the Kratos cookie on the tool's host. Host-only cookies break it; `lab.sanskararora.in` covers the LAN tools; `sanskararora.in` also hands the session to the CI-built public sites.
- A tool that believes identity headers believes whoever reaches it; network policy, not the gateway, enforces that boundary.
- The Kratos and Hydra admin APIs gave out a password hash and a new OAuth client to an unauthenticated caller. Their isolation is required; only the mechanism is a choice.
- Each option creates a different set of sessions, which decides what logout and offboarding can reach.

## Common misconceptions

- **"A gateway login protects the tool."** Only on the paths through that gateway, and only if nothing else can reach the tool (step B).
- **"Setting the cookie domain to the parent domain is harmless because the cookie is `HttpOnly`."** Scripts cannot read it, but every request to every sibling host carries it, and sibling hosts can set cookies for the parent domain.
- **"Cloudflare Access can protect the LAN names too."** DNS-only names never pass through Cloudflare.
- **"Oathkeeper is required to use Ory at a gateway."** Envoy Gateway can do OIDC itself, and a small `whoami` authorizer does what a `cookie_session` rule does; Oathkeeper earns its place with richer rules.
- **"Admin APIs are internal, so they are safe."** Internal is every pod in a cluster with no NetworkPolicy.

## Self-check questions

1. Why did the forward-auth gateway redirect Asha to login with a host-only cookie even though she had just logged in?
2. Which hosts received the session cookie with domain `lab.sanskararora.in`, and why did `metrics.sunny` never receive it under any setting?
3. Which option protects the public Grafana hostname without changing the tunnel, and why?
4. What does Cloudflare's guide say an origin must check in the `Cf-Access-Jwt-Assertion` token, and what goes wrong if it does not?
5. In step C, what could Mallory do with the Hydra admin API response, and what is the only control against it?
6. Why does option 1 add a session that Kratos logout does not end?

> [!success]- Answers
> 1. Without a `Domain` attribute the browser returns the cookie only to the origin server (RFC 6265 §4.1.2.3), `auth.lab.sanskararora.in`. The gateway on `metrics.lab.sanskararora.in` received no cookie, so `whoami` failed and it redirected.
> 2. `auth.lab`, `metrics.lab`, `logs.lab` and `grafana.lab` under `lab.sanskararora.in`. `metrics.sunny` is a different domain entirely, so no cookie scoped to any `sanskararora.in` name can be sent to it.
> 3. App-native OIDC (option 4): Grafana itself redirects to Hydra and keeps its own session, so the login is enforced whichever path delivered the request.
> 4. That `aud` contains the application's AUD tag and `iss` matches the team domain, with keys from the team's `certs` endpoint. Without the check, any request that reaches the origin without passing Access (another path, another pod) is accepted.
> 5. She created an OAuth client and received its secret, so she can request tokens from Hydra as that client; with the same API she can list clients and change them. Only network isolation stops it, because the admin API has no authentication.
> 6. Envoy's OIDC filter keeps its own encrypted token cookies per host and refreshes them; Kratos logout ends the Kratos session but does not clear the gateway's cookies, which stay valid until the gateway's next refresh against Hydra fails or its `logoutPath` is called.

## Exercises

1. Add `https://jellyfin.lab.sanskararora.in/` and a hypothetical `https://auth.sanskararora.in/` to the `reach` list in `main.go` and rerun. Which setting gives a public auth host and the LAN tools one shared session, and at what cost?
2. Change the gateway so that a Kratos outage returns `503` and test it by stopping Kratos mid-run. What would `failOpen: true` have done?
3. Extend the boundaries pass with Keto: start `oryd/keto:v26.2.0` and show that its write API also accepts unauthenticated relation writes ([[08 - Keto APIs, Deployment and Testing]]).
4. Draw the trust-boundary diagram for the combination of options you lean towards, and mark which boundaries your choice removes and which it adds.

## What changed in your mental model?

Before: putting tools behind a login means picking an identity provider and configuring a gateway. After: the choice is about where each check happens and which boundaries it relies on. A gateway check depends on every path passing the gateway and on the session cookie reaching the tool's host; an app check depends on each app's defaults and keeps its own session; an edge service like Cloudflare Access covers only what it proxies. The cookie domain is an architectural decision, and the admin APIs are a boundary only the network can hold.

## Can you explain this to a teammate?

A teammate proposes: "Kratos on `auth.sanskararora.in` with the cookie on `sanskararora.in`, an Envoy `extAuth` policy on every route, done." Using steps A and B of the run and the two-entry-path fact, explain in two minutes what reaches the static sites, what the public Grafana still accepts, and which two decisions they skipped.

## Red-team this design

> Kratos runs at `auth.sanskararora.in` with `session.cookie.domain: sanskararora.in`. Every HTTPRoute gets an Envoy `extAuth` policy to a small authorizer that calls `whoami` and sets `X-Auth-User`; Grafana uses `auth.proxy` to trust that header. The tunnel keeps pointing at the Grafana and Airflow Services. The Kratos and Hydra admin APIs are ClusterIP Services "so they are internal". `metrics.sunny` stays as it is for convenience.

What can go wrong?

> [!success]- Discussion
> - **Cookie on `sanskararora.in`:** the session goes to the main and notes sites on every request, and those CI-built sites can toss cookies onto the parent domain (TB10).
> - **Tunnel still direct:** public Grafana requests skip Envoy; with `auth.proxy` trusting `X-Auth-User`, anyone on the internet can send `X-Auth-User: you@...` through `grafana.sanskararora.in` and be you (step B, on the public path).
> - **ClusterIP is not isolation:** any pod can list identities with password hashes and create OAuth clients (step C) without NetworkPolicy.
> - **`metrics.sunny`:** an unauthenticated plain-HTTP path to the same vmui; the Kratos cookie can never reach it, so it cannot be put behind this login at all.
> - **Better design:** decide D2 first (tunnel through Envoy, or app-native OIDC for public tools), keep the cookie on `lab.sanskararora.in` or host-only, use NetworkPolicy so that only the gateway reaches header-trusting tools and only named callers reach admin ports, and drop `metrics.sunny`.

## Common interview and system-design question

*"Your company runs internal tools behind an API gateway and exposes some of them through a tunnel provider. How do you add SSO?"* A strong answer first maps every path to every tool and notices any path that skips the gateway. It compares enforcement points (gateway OIDC, external authorization to a session service, app-native OIDC, an edge access product), states what each one checks and which sessions it creates, and chooses per tool. It treats the session cookie's domain as a design decision (forward-auth needs the cookie on the tool's host; a parent domain hands it to every sibling), insists on network policy for header-trusting tools and unauthenticated admin APIs, and requires origins to validate any edge-issued token. Strong candidates point out that logout and revocation reach differ per option and verify their assumptions with a test rather than a diagram.

## What to build next

Run the verification with your preferred auth hostname added to the `reach` list (exercise 1), then decide D2 and D3: they determine the cookie scope and which identity data the schema must carry, which is where [[03 - Capstone Identity Schema and Data Model]] begins.

**Next:** [[03 - Capstone Identity Schema and Data Model]]
