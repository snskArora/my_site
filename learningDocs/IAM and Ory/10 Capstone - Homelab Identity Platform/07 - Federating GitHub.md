#iam-ory #capstone #kratos

# Federating GitHub

> [!abstract] What you will learn
> - How GitHub sign-in reaches the capstone Kratos: a GitHub OAuth App, Kratos's `github` provider type (OAuth 2.0 plus GitHub's REST API, no ID token), and the exact callback URL you register for each auth-host option of chapter 06.
> - The Flux changes, as two Kustomize components on top of chapter 06, that add GitHub without putting the client secret into Git or a ConfigMap, and the two scripts that create the Secret and pre-provision people.
> - Three ways to decide who may sign in through GitHub (pre-provisioned identities, an allowlist in the mapper, a registration web hook), each run end to end against Kratos v26.2.0 with the rendered configuration.
> - What the run showed about GitHub's side: scope normalisation and edited scopes fail the login, `pkce: force` changes the callback path, an unverified or non-primary email leaves the schema without an address, and the Kratos provider's "no primary email" fallback never runs.
> - Why removing someone from an allowlist does not stop them, and what does.
> - The registration, scope, PKCE, email and fallback-credential decisions that remain yours, mapped to the decision IDs of chapters 01 to 06.

## The problem

Requirement R2 of [[01 - Capstone Requirements and Inventory]] says "Sign-in with GitHub works", and R5 says "a stranger with a GitHub account gets nothing". Those two pull against each other. GitHub authenticates anyone who has a GitHub account, and Kratos turns a first social sign-in into a registration by default ([[07 - Social Sign-In and Account Linking]]). Without a gate, "Sign in with GitHub" means "anyone on the internet can create an identity on your platform".

Three more things make the homelab case concrete:

- GitHub is not an OpenID Connect (OIDC) provider for OAuth Apps: there is no ID token and no discovery document. Kratos's `github` provider gets the person's identity from GitHub's REST API instead, which changes how PKCE, scopes and email verification behave.
- The GitHub OAuth App needs an exact callback URL, which depends on the auth hostname you have not chosen yet (chapter 02 D3, implemented as the `auth-host-*` components of [[06 - Deploying Kratos and Hydra with Flux]]).
- The client secret has to reach Kratos without entering Git, a ConfigMap or the migration Job.

This chapter writes the Flux changes for every option, runs them against Kratos v26.2.0 with a stand-in for GitHub, and leaves the choices to you.

## What crosses the boundary

```mermaid
sequenceDiagram
    participant B as Browser (Asha)
    participant E as Envoy Gateway (TLS for auth.lab)
    participant K as Kratos public
    participant GH as github.com
    participant API as api.github.com
    B->>E: GET /self-service/login/browser
    E->>K: forwarded
    K-->>B: 303 to the login UI with a flow ID
    B->>K: POST the login form with provider=github and the CSRF token
    K-->>B: 303 to github.com/login/oauth/authorize (client_id, redirect_uri, scope, state)
    B->>GH: sign in at GitHub, approve the scopes
    GH-->>B: 302 to auth host /self-service/methods/oidc/callback/github?code&state
    B->>K: GET the callback
    K->>GH: back channel: POST /login/oauth/access_token with client_id, secret and code
    GH-->>K: access token and the granted scopes
    K->>API: back channel: GET /user, then GET /user/emails (only with user:email)
    Note over K: subject = numeric GitHub ID, mapper runs only when creating an identity, gate decides
    K-->>B: 303 to the UI, with ory_kratos_session (or back to login with a message)
```

| Party | What it trusts | What it must not trust |
|---|---|---|
| Kratos | GitHub's TLS certificate for `github.com` and `api.github.com`; the numeric user ID from `/user`; the `verified` flag of the primary address from `/user/emails` | The GitHub login name (renamable); any address GitHub has not verified; "has a GitHub account" as a reason to grant access |
| GitHub | That the `redirect_uri` is one of your registered callback URLs | Anything about your platform's membership |
| You (admin) | GitHub's public API for the numeric ID of a login when pre-provisioning | A login name typed by someone else, unless you check it |

This is trust boundary TB9 of [[02 - Capstone Architecture Options and Trust Boundaries]]: GitHub vouches that a person controls a GitHub account; your gate decides what that is worth.

> [!info] Standard versus implementation
> The browser legs are the OAuth 2.0 authorization code grant (RFC 6749 §4.1). Everything after the token response is GitHub's REST API and Kratos code, not a standard: the subject comes from `/user`, the email and its `verified` flag from `/user/emails` (`Claims` in `selfservice/strategy/oidc/provider_github.go` at v26.2.0). OIDC rules such as ID token validation do not apply, which is why [[09 - Threat Model - OIDC Federation]] says its vector T4 does not apply to GitHub.

## What GitHub's OAuth App does (read 2026-11-29)

From GitHub's documentation ([Creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app), [Authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps), [Scopes for OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps), [Troubleshooting authorization request errors](https://docs.github.com/en/apps/oauth-apps/maintaining-oauth-apps/troubleshooting-authorization-request-errors), all read 2026-11-29):

- **Callback URLs.** "You can enter up to 10 callback URLs." Without wildcard matching, "the redirect URL must exactly match the callback URL". With it, any subdomain or subdirectory matches, and GitHub warns that this "can expose your app to security risks, because it allows an attacker to send authorization codes to any subdomain or subdirectory of the callback URL". Apps "that had a single callback URL enabled prior to August 3, 2026 have wildcard matching enabled for that callback URL".
- **Mismatch.** "If you provide a `redirect_uri` that doesn't match what you've registered with your application, GitHub will redirect to the registered callback URL" with `error=redirect_uri_mismatch`.
- **PKCE.** The authorize endpoint takes `code_challenge` and `code_challenge_method`, which "Must be `S256` - the `plain` code challenge method is not supported."
- **Scopes.** `user:email` "Grants read access to a user's email addresses"; `read:org` gives "Read-only access to organization membership, organization projects, and team membership". Users "can edit their scopes, effectively granting your application less access than you originally requested", and scopes are normalised: "requesting `user,gist,user:email` will result in a token with `user` and `gist` scopes only".
- **Token lifetime.** "Expire user access tokens is enabled by default" for new apps; such access tokens expire "after eight hours, and the refresh token expires after six months without use".

> [!question] Verify against current documentation
> GitHub changed callback matching on 2026-08-03 and may change the OAuth App settings page again. Check the current wording of the settings page and of "Redirect URLs" before you register the app.

## The Flux changes

Two Kustomize components in `demos/10-capstone/07-github-federation/components/` sit on top of the chapter 06 overlay. You list them after the chapter 06 components.

| Component | Changes | Gate |
|---|---|---|
| `github-oauth-app` | Kratos `oidc` method with one provider `github`; a ConfigMap `kratos-github-mapper` mounted at `/etc/kratos-mappers`; the client secret from Secret `kratos-github` through an environment variable | Alone: D1 A, because the chapter 06 base keeps `registration.enabled: false` |
| `github-allowlist-registration` | Turns registration on with a `session` hook after `oidc`, and replaces the mapper with one that refuses every numeric GitHub ID not on a list | D1 B (must be listed after `github-oauth-app`) |

The provider block from `github-oauth-app/kratos-values.yaml`:

```yaml
deployment:
  extraEnv:
    - name: SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS_0_CLIENT_SECRET
      valueFrom:
        secretKeyRef: { name: kratos-github, key: clientSecret }
  automigration:
    extraEnv:
      - { name: SQA_OPT_OUT, value: "true" }
  extraVolumes:
    - name: github-mapper
      configMap: { name: kratos-github-mapper }
  extraVolumeMounts:
    - { name: github-mapper, mountPath: /etc/kratos-mappers, readOnly: true }
job:
  extraEnv:
    - { name: SQA_OPT_OUT, value: "true" }
kratos:
  config:
    selfservice:
      methods:
        oidc:
          enabled: true
          config:
            providers:
              - id: github # part of every stored identifier (github:<numeric id>); never rename it
                provider: github
                label: GitHub
                client_id: Ov23li-REPLACE-ME
                mapper_url: file:///etc/kratos-mappers/github.jsonnet
                scope: [user:email] # DECISION D3
                pkce: auto # DECISION D4
```

Line by line:

- **The secret by index.** Kratos reads configuration overrides from environment variables, and its loader maps a numeric path segment onto the array element ("Crazy hack to get arrays working" in `oryx/configx/koanf_env.go`, `extract`). The run below confirms that `..._PROVIDERS_0_CLIENT_SECRET` adds the secret to provider 0 and keeps its other fields: GitHub received the secret from the Secret, and `client_secret` appears nowhere in the rendered `kratos.yaml`. The provider must stay at index 0, which the comment in the file says.
- **`job.extraEnv` and `automigration.extraEnv`.** The chart gives `deployment.extraEnv` to the migration Job (`templates/job-migration.yaml` uses `job.extraEnv` if set, otherwise `deployment.extraEnv`) and to the init container (`deployment.automigration.extraEnv`). The first dry run showed the GitHub secret in the `kratos-automigrate` Job; setting both lists to a harmless variable keeps the secret out of the migrator, which never needs it.
- **The mapper as a mounted ConfigMap.** Kratos accepts `file://`, `https://` and `base64://` mapper URLs (`oryx/fetcher/fetcher.go`). A ConfigMap generated from `github.mapper.jsonnet` keeps the mapper readable and reviewable in Git.
- **`id: github`.** Kratos stores the link as `github:<subject>`, built from the provider's configuration ID (`identity.OIDCUniqueID` in `strategy_login.go`). Renaming the ID orphans every link.

The default mapper (`github-oauth-app/github.mapper.jsonnet`):

```jsonnet
local claims = std.extVar('claims');
local verified = std.get(claims, 'email_verified', false) && std.get(claims, 'email', '') != '';
{
  identity: {
    traits: {
      [if verified then 'email']: claims.email,
      [if std.get(claims, 'name', '') != '' then 'name']: std.substr(claims.name, 0, 100),
    },
    verified_addresses: if verified then [{ via: 'email', value: claims.email }] else [],
    metadata_public: {
      github_id: claims.sub, // public at GitHub anyway; a registration web hook can read it here
    },
    metadata_admin: {
      github_login_at_registration: std.get(claims, 'nickname', ''),
    },
  },
}
```

The allowlist mapper is the same with one guard in front:

```jsonnet
local allowed = ['1001', '1002', '1003'];
if !std.member(allowed, claims.sub) then
  error 'This GitHub account is not on the homelab allowlist.'
else { ... }
```

Two scripts in the lab's style complete it:

- `scripts/17-github-oauth-secret.sh` reads the client secret from stdin (never from the command line), stores it as `.ory.github.client_secret` in `passwords.json` under the same "only my own key changes" guard as chapter 06's `16-ory-secrets.sh`, and applies Secret `identity/kratos-github`. `--reapply` recreates the Secret from the file after a cluster rebuild.
- `scripts/github-user-add.sh <login> <email> [name]` looks up the numeric ID with GitHub's public `GET https://api.github.com/users/<login>`, then creates a Kratos identity through the admin API whose only credential is `github:<id>`, with the email marked verified because you vouch for it. You start the port-forward to `kratos-admin` yourself, with an explicitly chosen kubeconfig.

## Seeing it: the components rendered, then signed in through a GitHub stand-in

`demos/10-capstone/07-github-federation/run.sh` does three things, none of which touches github.com, Cloudflare or the homelab:

1. Builds the chapter 06 base with chapter 06's `auth-host-*`, `schema-s2-github-passkeys`, `migration-job` and `db-shared-pg` components plus this chapter's components, and server-side dry-runs the Flux objects and the rendered Kratos chart against a throwaway k3s v1.35 API server, exactly as chapter 06 did.
2. Runs `17-github-oauth-secret.sh` twice against that API server with a scratch `passwords.json`.
3. Boots Kratos v26.2.0 with the rendered `kratos.yaml` (no `--dev`) and signs people in. A Go program (`fed/main.go`, standard library only) plays everything else: a TLS front for `auth.lab.sanskararora.in` (Envoy's role), a scripted browser, and a stand-in for `github.com` and `api.github.com` that follows the GitHub documentation quoted above: exact callback matching, `redirect_uri_mismatch`, S256 PKCE checks, scope normalisation, `/user` and `/user/emails`. Kratos reaches the stand-in through `HTTPS_PROXY`; the proxy answers only `CONNECT` to the two GitHub hosts and counts every request, so the output shows Kratos's real outbound traffic. Kratos trusts the stand-in's certificate through `SSL_CERT_FILE`, a CA created at run time.

> [!warning] Toy code
> The GitHub stand-in implements only what this chapter tests, from GitHub's documentation, not from GitHub's code. GitHub IDs `1001` to `1004` and `6666` are made up. The real GitHub round trip needs the OAuth App you register (action items below).

People: Ravi (ID 1001, the admin), Asha (1002, household), Kabir (1003, primary address not verified at GitHub), Neel (1004, one verified address that is not marked primary) and Mallory (6666).

Run it with `demos/10-capstone/07-github-federation/run.sh` (Podman users set `DOCKER_HOST` to the Podman socket; it needs `kratos` from `demos/build-ory.sh` or `ORY_BIN`, plus `helm`, `kubectl`, `flux`, `jq`, `go` and `python3`). Output (Kratos built from the v26.2.0 tag, chart 0.65.0, k3s v1.35.10, captured 2026-12-03; a second run differed only in the identity IDs, which are random UUIDs):

```text
tools: helm v4.2.3+g43e8b7f, kratos built from the v26.2.0 tag, go1.27.4, flux: v2.9.4
throwaway API server https://127.0.0.1:24820 (v1.35.10+k3s1, no nodes)

== 1. Server-side dry run: chapter 06 overlay plus the GitHub components
  chapter 06 components used throughout: migration-job schema-s2-github-passkeys db-shared-pg (any schema works; s2-github is the GitHub-only candidate)
  [pre] server dry run OK: Flux objects 13, chart objects 13
    base_url https://auth.lab.sanskararora.in/, provider id=github type=github client_id=Ov23li-REPLACE-ME scope=['user:email'] pkce=auto, client_secret in kratos.yaml: False, registration enabled: false
    ConfigMap kratos-github-mapper: no allowlist
    Deployment kratos: GitHub secret env ['SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS_0_CLIENT_SECRET<-kratos-github/clientSecret'], mapper mount ['/etc/kratos-mappers']
    Job kratos-automigrate: GitHub secret env none, mapper mount ['/etc/kratos-mappers']
  [allow] server dry run OK: Flux objects 13, chart objects 13
    base_url https://auth.lab.sanskararora.in/, provider id=github type=github client_id=Ov23li-REPLACE-ME scope=['user:email'] pkce=auto, client_secret in kratos.yaml: False, registration enabled: true
    ConfigMap kratos-github-mapper: allowlist ['1001', '1002', '1003']
    Deployment kratos: GitHub secret env ['SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS_0_CLIENT_SECRET<-kratos-github/clientSecret'], mapper mount ['/etc/kratos-mappers']
    Job kratos-automigrate: GitHub secret env none, mapper mount ['/etc/kratos-mappers']
  [host-a] server dry run OK: Flux objects 13, chart objects 13
    base_url https://auth.lab.sanskararora.in/, provider id=github type=github client_id=Ov23li-REPLACE-ME scope=['user:email'] pkce=auto, client_secret in kratos.yaml: False, registration enabled: false
    ConfigMap kratos-github-mapper: no allowlist
    Deployment kratos: GitHub secret env ['SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS_0_CLIENT_SECRET<-kratos-github/clientSecret'], mapper mount ['/etc/kratos-mappers']
    Job kratos-automigrate: GitHub secret env none, mapper mount ['/etc/kratos-mappers']
  [host-c] server dry run OK: Flux objects 13, chart objects 13
    base_url https://auth.sanskararora.in/, provider id=github type=github client_id=Ov23li-REPLACE-ME scope=['user:email'] pkce=auto, client_secret in kratos.yaml: False, registration enabled: false
    ConfigMap kratos-github-mapper: no allowlist
    Deployment kratos: GitHub secret env ['SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS_0_CLIENT_SECRET<-kratos-github/clientSecret'], mapper mount ['/etc/kratos-mappers']
    Job kratos-automigrate: GitHub secret env none, mapper mount ['/etc/kratos-mappers']
  a mistake, for contrast (allowlist component listed before github-oauth-app):
    kratos-github-mapper\", Namespace:\"identity\"} does not exist; cannot merge or replace

== 2. scripts/17-github-oauth-secret.sh against the throwaway API server, with a scratch repository
  run 1 (secret on stdin):
      stored .ory.github.client_secret
      identity/kratos-github
  run 2 (--reapply, nothing on stdin):
      identity/kratos-github
    other sections untouched: {"ory":{"kratos":{"secrets_cookie":"unchanged"}},"postgres":{"users":{"grafana":"unchanged"}}}, mode 600
    Secret identity/kratos-github keys: ["clientSecret"], value matches stdin: yes
  a mistake, for contrast (a 9-character paste):
    ERROR: that does not look like a GitHub client secret (too short); nothing was changed

== 3. Sign-ins against Kratos v26.2.0 running the rendered kratos.yaml, through the GitHub stand-in
-- 3.1 the callback URL each auth-host component makes Kratos send (register exactly this at GitHub)
  host-a:client_id=Ov23li-REPLACE-ME redirect_uri=https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github scope="user:email", state 172 chars, no code_challenge (no PKCE)
  pre:   client_id=Ov23li-REPLACE-ME redirect_uri=https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github scope="user:email", state 172 chars, no code_challenge (no PKCE)
  host-c:client_id=Ov23li-REPLACE-ME redirect_uri=https://auth.sanskararora.in/self-service/methods/oidc/callback/github scope="user:email", state 172 chars, no code_challenge (no PKCE)
-- 3.2 gate D1 A: registration disabled, identities pre-provisioned by an admin
  admin pre-provisions Ravi with scripts/github-user-add.sh (GitHub login ravi-dev):
      GitHub login ravi-dev has the numeric ID 1001 (this ID, not the login, is what Kratos stores)
      identity 56c1b192-e34f-463f-bccb-172e87657839 created, credential identifiers: ["github:1001"]
  Ravi: first GitHub sign-in
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/(200)
    signed in: whoami 200, identity 56c1b192..., methods [oidc/github] aal aal1
    authorize: client_id=Ov23li-REPLACE-ME redirect_uri=https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github scope="user:email", state 172 chars, no code_challenge (no PKCE)
    token request: client authentication client_secret_basic, client_id ok true, client secret is the one from the Secret: true; no code_challenge was sent, none checked
    identity: traits {"email":"ravi@example.com","name":"Ravi"}, identifiers [github:1001], addresses [ravi@example.com verified=true], metadata_admin {"github_login_at_onboarding":"ravi-dev"}, stored GitHub token -
  Ravi: after renaming his GitHub account to ravi-renamed
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/(200)
    signed in: whoami 200, identity 56c1b192..., methods [oidc/github] aal aal1
    same identity as before: true
  Mallory: a GitHub account nobody provisioned
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/login(200)
    back on the login page: 4000001 Registration is not allowed because it was disabled.
  identities in Kratos afterwards: 1
  Kratos log lines "Failed to autodiscover PKCE support": 3
  Kratos's outbound requests through the proxy: CONNECT api.github.com:443 x2, CONNECT github.com:443 x1
-- 3.3 PKCE: pkce: force on the same Kratos (Ravi exists)
  Ravi: pkce: force, OAuth App lists https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/login(200)
    back on the login page: 4000001 Unable to complete OpenID Connect flow because the OpenID Provider returned error "redirect_uri_mismatch": The redirect_uri MUST match the registered callback URL for this application.
    authorize: client_id=Ov23li-REPLACE-ME redirect_uri=https://auth.lab.sanskararora.in/self-service/methods/oidc/callback scope="user:email", state 262 chars, code_challenge_method=S256
  Kratos's outbound requests through the proxy: 
  Ravi: pkce: force, OAuth App lists https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github and https://auth.lab.sanskararora.in/self-service/methods/oidc/callback
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback(303) -> ui/ui/(200)
    signed in: whoami 200, identity 56c1b192..., methods [oidc/github] aal aal1
    authorize: client_id=Ov23li-REPLACE-ME redirect_uri=https://auth.lab.sanskararora.in/self-service/methods/oidc/callback scope="user:email", state 262 chars, code_challenge_method=S256
    token request: code_verifier matches the S256 challenge: true
  Kratos's outbound requests through the proxy: CONNECT api.github.com:443 x1, CONNECT github.com:443 x1
-- 3.4 scope normalisation: scope [user, user:email] on the same Kratos
  Ravi: scope: [user, user:email] in the provider configuration
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/login(200)
    back on the login page: 4000001 Unable to finish because one or more permissions were not granted. Please retry and accept all permissions.
    authorize: client_id=Ov23li-REPLACE-ME redirect_uri=https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github scope="user user:email", state 172 chars, no code_challenge (no PKCE)
  Kratos's outbound requests through the proxy: CONNECT github.com:443 x1
-- 3.5 gate D1 B: registration on, allowlist of numeric GitHub IDs in the mapper (1004 added for this run)
  Asha: GitHub ID 1002, on the allowlist, verified primary email
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/(200)
    signed in: whoami 200, identity 88643606..., methods [oidc/github] aal aal1
    identity: traits {"email":"asha@example.com","name":"Asha"}, identifiers [github:1002], addresses [asha@example.com verified=true], metadata_admin {"github_login_at_registration":"asha-k"}, stored GitHub token gho_... (40 chars, decrypted by the admin API)
  Mallory: GitHub ID 6666, not on the allowlist
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/error(200)
    error page: 500 Internal Server Error: jsonnetsecure: ERROR: RUNTIME ERROR: This GitHub account is not on the homelab allowlist.
	file://./github.jsonnet:9:3-63	$
	During evaluation	

  Kabir: GitHub ID 1003, on the allowlist, primary email not verified at GitHub
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(302) -> ui/ui/registration(200)
    on the registration page: traits.email: 4000002 Property email is missing.
  Neel: GitHub ID 1004 (added to the list for this run), one verified email, none marked primary
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(302) -> ui/ui/registration(200)
    on the registration page: traits.email: 4000002 Property email is missing.
  Ravi: GitHub ID 1001, unticks user:email on GitHub's consent page
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/login(200)
    back on the login page: 4000001 Unable to finish because one or more permissions were not granted. Please retry and accept all permissions.
  identities in Kratos afterwards: 1
  Kratos's outbound requests through the proxy: CONNECT api.github.com:443 x1, CONNECT github.com:443 x1
-- 3.6 the same Kratos after 1002 is removed from the allowlist (mapper redeployed, database kept)
  Asha: removed from the allowlist (mapper redeployed), signs in again
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/(200)
    signed in: whoami 200, identity 88643606..., methods [oidc/github] aal aal1
  Ravi: still listed, never registered before
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/(200)
    signed in: whoami 200, identity 197f4c16..., methods [oidc/github] aal aal1
  identities in Kratos afterwards: 2
  Kratos's outbound requests through the proxy: CONNECT api.github.com:443 x1, CONNECT github.com:443 x1
-- 3.7 gate D1 C: registration on, a parsing web hook decides (hook in fed/main.go, plain mapper)
  Asha: GitHub ID 1002, allowed by the hook
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(303) -> ui/ui/(200)
    signed in: whoami 200, identity 69670418..., methods [oidc/github] aal aal1
  Mallory: GitHub ID 6666
    hops: kratos/self-service/login(303) -> github/login/oauth/authorize(302) -> kratos/self-service/methods/oidc/callback/github(302) -> ui/ui/registration(200)
    on the registration page: 4000001 This GitHub account is not allowed to register here.
    hook received github_id="1002" email="asha@example.com", ctx keys [flow identity request_cookies request_headers request_method request_url], ctx.identity keys [created_at id metadata_public organization_id schema_id schema_url state state_changed_at traits updated_at verifiable_addresses], api key header ok true
    hook received github_id="6666" email="mallory@evil.example", ctx keys [flow identity request_cookies request_headers request_method request_url], ctx.identity keys [created_at id metadata_public organization_id schema_id schema_url state state_changed_at traits updated_at verifiable_addresses], api key header ok true
  identities in Kratos afterwards: 1
  Kratos's outbound requests through the proxy: CONNECT api.github.com:443 x1, CONNECT github.com:443 x1
  Kratos logs at info contain the GitHub client secret: 0 lines
```

### Reading the output

- **Section 1, the manifests.** All four overlays passed the API server's validation. The rendered `kratos.yaml` has the provider with `client_secret in kratos.yaml: False`; the secret reaches only the Kratos container, through `SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS_0_CLIENT_SECRET`, and the migration Job no longer gets it. The allowlist overlay turned registration on and swapped the mapper. Listing the allowlist component before `github-oauth-app` fails at build time, because a `replace` needs the ConfigMap to exist already.
- **Section 2, the Secret.** The script stored the value once, reapplied it from the file, left every other section of `passwords.json` alone, kept mode 600, and refused a value too short to be a GitHub secret without writing anything.
- **Section 3.1, the callback URL.** Kratos built the `redirect_uri` from `serve.public.base_url`: `https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github` for auth-host components A and B, `https://auth.sanskararora.in/self-service/methods/oidc/callback/github` for C. That is the exact string to register. No `code_challenge` was sent with `pkce: auto`.
- **Section 3.2, gate D1 A.** The script looked up Ravi's numeric ID and created an identity with the single identifier `github:1001`. His sign-in took four hops, the token request authenticated with HTTP Basic and the secret from the Secret, and Kratos called `api.github.com` twice (`/user`, `/user/emails`) and `github.com` once (the token). After he renamed his GitHub account, he landed in the same identity: the numeric ID is the key. His identity shows no stored GitHub token (`-`): Kratos stores provider tokens when it creates or links a credential, and a sign-in to a pre-provisioned identity does neither. Mallory reached GitHub, came back, and got "Registration is not allowed because it was disabled." on the login page, with no identity created. Kratos logged "Failed to autodiscover PKCE support" once per login: the `github` provider has no issuer URL to discover.
- **Section 3.3, PKCE.** With `pkce: force` Kratos sent `code_challenge_method=S256`, but changed the callback to the provider-independent `/self-service/methods/oidc/callback` (`Configuration.Redir` in `provider_config.go`). With only the `/callback/github` URL registered, GitHub's documented `redirect_uri_mismatch` came back and Kratos showed it. With both URLs registered, the sign-in worked and the verifier matched the challenge.
- **Section 3.4, scope normalisation.** `scope: [user, user:email]` was granted as `user` alone, exactly as GitHub's documentation describes, and Kratos refused the login because `user:email` was not in the granted list (`ErrScopeMissing`). Kratos checks the configured scopes literally.
- **Section 3.5, gate D1 B.** Asha registered on first sign-in, with her verified address and the GitHub token stored; the admin API returned that token decrypted (`gho_...`), which is one more reason the admin API stays private. Mallory's sign-in hit the mapper's `error` and ended on a `500` error page whose reason includes the Jsonnet error text and line: it works as a gate but is not a friendly message. Kabir's primary address is unverified, so the mapper dropped it and Kratos stopped on the registration page with "Property email is missing". Neel has a verified address that is not marked primary, and got the same result: `provider_github.go` intends to fall back to "the last email (no primary email set?)", but its condition `k == len(emails)` can never be true inside the loop. The `github-app` provider has `k == len(emails)-1`. GitHub accounts normally have a primary address, so this edge case is rare. Ravi unticked `user:email` on GitHub's consent page and got "one or more permissions were not granted".
- **Section 3.6, removing someone.** After `1002` was taken off the allowlist and the mapper redeployed, Asha still signed in: the mapper runs only when Kratos creates an identity (`ProcessLogin` finds the existing `github:1002` credential and goes straight to the login hooks). Taking someone out means deactivating or deleting their identity and revoking their sessions ([[10 - Admin APIs and Identity Management]], [[05 - Capstone Sequence Diagrams]] D2).
- **Section 3.7, gate D1 C.** A parsing web hook before the identity is saved received only what its Jsonnet body picked. The printed key lists show what `ctx` holds at that moment: `flow`, `identity`, `request_cookies`, `request_headers`, `request_method`, `request_url`, and an `identity` without `credentials` and without `metadata_admin`. The GitHub ID reaches the hook only because the mapper copied `claims.sub` into `metadata_public.github_id`; a first version of this demo that read it from `metadata_admin` got an empty value and refused everyone. The hook allowed Asha and refused Mallory with its own message on the registration page, a friendlier result than the mapper's `500`.
- **Last line.** Kratos at `info` logged the GitHub client secret nowhere.

## How it looks in Ory

- **Provider type `github`.** OAuth 2.0 with `golang.org/x/oauth2/github` endpoints, then `GET /user` and, only when `user:email` is among the granted scopes, `GET /user/emails`. Subject = numeric ID; issuer = GitHub's token URL; every configured scope must appear in the granted list or the login fails (`provider_github.go`). PKCE needs `pkce: force`; `auto` cannot discover support.
- **Provider type `github-app`.** For a GitHub App instead of an OAuth App; it always reads `/user/emails` and has the correct last-address fallback. GitHub's documentation calls GitHub Apps "preferred to OAuth apps" in general. Which you use is decision D5.
- **Registration from login.** An unknown subject turns into a registration flow; with registration disabled that ends with message 4000001 "Registration is not allowed because it was disabled." (`NewRegistrationFlow`, captured in section 3.2).
- **Mapper.** Runs at registration only. Its output may set traits, `verified_addresses`, `metadata_public` and `metadata_admin`. An `error` aborts the flow with a `500` whose reason contains the Jsonnet error.
- **Web hook with `response.parse: true`.** Runs before the identity is saved and can refuse with messages ([[09 - Hooks, Webhooks and Customization]]). Its `ctx` also carries `request_cookies`, so the Jsonnet body must pick fields, never send `ctx` whole.
- **Stored tokens.** Kratos keeps GitHub's tokens from registration in the `oidc` credential, encrypted with `secrets.cipher` because chapter 06 set `ciphers.algorithm: xchacha20-poly1305`; the admin API decrypts them for any caller ([[10 - Admin APIs and Identity Management]]).

## In the homelab

Nothing has been applied. These are your steps, in order; each is also an action item.

1. **Decide** D1 to D7 below, and chapter 02 D3 (auth host), because the callback URL follows from it.
2. **Register the OAuth App** (GitHub → Settings → Developer settings → OAuth Apps → New OAuth App):
   - Application name: something you recognise, for example "homelab sign-in". Homepage URL: `https://sanskararora.in/`.
   - Authorization callback URL, exactly one of: `https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github` (auth-host A or B) or `https://auth.sanskararora.in/self-service/methods/oidc/callback/github` (auth-host C). If you choose `pkce: force` (D4), register `.../self-service/methods/oidc/callback` instead or in addition.
   - Leave wildcard matching off. Leave "Enable Device Flow" off. "Expire user access tokens" can stay on: Kratos uses the token only once, at sign-in.
   - Copy the client ID into `client_id` in `github-oauth-app/kratos-values.yaml`; generate a client secret and paste it into `scripts/17-github-oauth-secret.sh` on sunny.
   - With auth-host A or B the callback host is LAN-only. That works: GitHub never calls the callback, your browser does.
3. **Copy** `components/github-oauth-app` (and `github-allowlist-registration` for D1 B) next to the chapter 06 components and add them to your overlay after the chapter 06 components.
4. **Create the Secret** with `17-github-oauth-secret.sh` before pushing: the Kratos Deployment references `kratos-github`, and its pods do not start without it.
5. **Pre-provision** (D1 A) each person with `github-user-add.sh` over a port-forward you start and stop yourself.
6. **Test** from a browser: you sign in; a second GitHub account you control is refused; `GET /sessions/whoami` shows `oidc` with provider `github`.
7. **Record** the OAuth App in your inventory: owner account, client ID, callback URL, when the secret was created. Rotate the secret by generating a new one at GitHub, running the script, restarting Kratos, then deleting the old one at GitHub.

> [!warning] Trap
> Kratos must reach `github.com` and `api.github.com` from inside the cluster. Chapter 06 adds ingress NetworkPolicies only, so egress is open today. If you later add egress policies to the `identity` namespace, allow HTTPS to GitHub, or every GitHub login fails at the token step.

## Failure modes

| Symptom | Likely cause |
|---|---|
| GitHub shows an error about the redirect URI, or Kratos reports `redirect_uri_mismatch` | Callback URL registered for another auth host, or `pkce: force` changed the path to `/callback` (section 3.3) |
| "Registration is not allowed because it was disabled." for a person you meant to let in | D1 A without pre-provisioning, or provisioned with the wrong numeric ID |
| "one or more permissions were not granted" | The person unticked a scope, or the configuration lists a scope GitHub normalises away (`user` with `user:email`, section 3.4) |
| Registration page asking for an email after GitHub | No verified primary address at GitHub, or no address marked primary (section 3.5) |
| `500` page with a Jsonnet error | Mapper `error` (the allowlist working) or a mapper bug |
| Removed from the allowlist, still signs in | Mapper runs only at registration (section 3.6) |
| Kratos pods stuck in `CreateContainerConfigError` | Secret `kratos-github` missing |
| Every GitHub login fails after a NetworkPolicy change | Egress to GitHub blocked |
| All GitHub links "lost" after a config change | Provider `id` renamed |

## Debugging

- **Read the authorize URL.** In the browser's network panel, the 303 from Kratos to `github.com/login/oauth/authorize` shows `client_id`, `redirect_uri` and `scope`; compare the `redirect_uri` with the app's settings character by character.
- **Check what Kratos stored.** `GET /admin/identities/{id}?include_credential=oidc` shows `github:<id>`; an identity without it was created some other way.
- **Kratos logs.** The callback error and the provider name are logged at `info`; "Failed to autodiscover PKCE support" is expected with `pkce: auto`.
- **Find a numeric ID.** `curl -s https://api.github.com/users/<login> | jq .id` (public, rate-limited for anonymous callers).
- **Run the demo with your values.** Change `client_id`, the auth host or the mapper in the components and rerun `run.sh`; it never touches the real cluster.

## When to use which gate

| Situation | Gate | Why |
|---|---|---|
| Only you, or a few people you know by name | D1 A, pre-provisioned | Nobody gets an identity without an admin action; no code runs on the login path |
| A few people, and you want them to onboard themselves | D1 B, mapper allowlist | One file to edit; no extra service |
| Membership changes often or comes from GitHub organisations | D1 C, web hook | Decisions from data outside Kratos, but a service on the registration path |
| Anyone may hold an identity, access comes from groups | Registration open, groups decide (chapter 01 D2 C) | Strangers accumulate identities; every tool and gateway must check groups |

## Decisions for you

None of these has been made for you. Each lists its options, the trade-offs, and the earlier decisions it depends on or closes.

### D1. Who may sign in with GitHub (the gate)

Closes: chapter 01 D2 at the mechanism level; "DECIDE registration gating: after-registration parse hook with GitHub allowlist, or registration disabled + admin-API-created identities" ([[06 - Recovery and Verification]]); "DECIDE GitHub federation rules: allowlist of users/orgs vs open registration" ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]); decision 1 of [[12 - Self-Hosted Platform SSO]].

| Option | Pros | Cons |
|---|---|---|
| A. Registration disabled, identities pre-provisioned with `github-user-add.sh` (captured 3.2) | No code on the login path; a stranger never gets an identity; the link is the numeric ID | Each person needs an admin step; you need their GitHub login |
| B. Registration on, allowlist of numeric IDs in the mapper (captured 3.5, 3.6) | Self-service onboarding for listed people; one reviewed file | Refusals are a `500` page with Jsonnet text; removal from the list changes nothing for existing identities; `registration.enabled` opens registration for every enabled method, so with a password schema (S1, S3) anyone can register with a password, which the mapper never sees |
| C. Registration on, a parsing web hook decides (captured 3.7) | Friendly messages; can consult GitHub organisation membership or another list | A service you write, run and secure on the registration path; needs the ID copied into `metadata_public` by the mapper; `ctx` also carries `request_cookies`; with a password schema (S1, S3) the hook must also run after `password` registrations, or registration is open there |
| D. Registration open, access by group only (chapter 01 D2 C) | Smoothest onboarding | Identities of strangers accumulate; R5 depends on every path checking groups |

### D2. Which email to accept from GitHub

Closes, with chapter 03 D3: "Kratos trusts the Jsonnet mapper for email verified" ([[09 - Threat Model - OIDC Federation]]).

| Option | Pros | Cons |
|---|---|---|
| A. Only a verified primary address, copied as verified (the components) | Kratos never stores an address GitHub has not verified | People without one stop at the registration form (Kabir, Neel) |
| B. Any primary address, marked verified only if GitHub verified it | More people get through | Unverified addresses in your identity data; with schema S1 an unverified address becomes a login identifier |
| C. Never take the email from GitHub; the person proves it with Kratos's own verification flow | Kratos's own proof | Needs a mail sender (chapter 01 G10) |

### D3. Which scopes

Closes: "which GitHub scopes" ([[09 - Threat Model - OIDC Federation]], T8: Kratos stores the token it gets).

| Option | Pros | Cons |
|---|---|---|
| A. `user:email` only (the components) | Smallest token; enough for identity and email | No organisation data for a D1 C hook |
| B. `user:email` and `read:org` | A hook can check organisation membership | The stored token can read organisation membership; more consent text |
| C. No scope | Nothing stored can read private data | No email: every schema here requires one |

Never list `user` together with `user:email`: GitHub normalises it away and every login fails (3.4).

### D4. PKCE towards GitHub

| Option | Pros | Cons |
|---|---|---|
| A. `pkce: auto` (no PKCE, the components) | Callback path `/callback/github`; works with one callback URL | The code is protected by `state` and the client secret only |
| B. `pkce: force` | A stolen code cannot be redeemed without the verifier (3.3) | Callback path changes to `/self-service/methods/oidc/callback`, shared by all providers; register that URL |

### D5. OAuth App or GitHub App

| Option | Pros | Cons |
|---|---|---|
| A. OAuth App with provider `github` (the components, captured) | Simple; scopes are what this chapter tested | Kratos's no-primary fallback is broken (rare) |
| B. GitHub App with provider `github-app` | GitHub's general recommendation; correct fallback in Kratos | Not run here; permissions model differs; check GitHub's docs for user-to-server sign-in |

### D6. Who owns the OAuth App

| Option | Pros | Cons |
|---|---|---|
| A. Your personal GitHub account | Nothing else to set up | Tied to one account; if it is lost, so is the app |
| B. A GitHub organisation you own | Survives a personal account problem; other admins possible | An organisation to keep |

### D7. A second way in when GitHub is unavailable

Closes: "a second credential for when GitHub is down" ([[09 - Threat Model - OIDC Federation]], T11); depends on chapter 01 D4 and chapter 03 D1, D4.

| Option | Pros | Cons |
|---|---|---|
| A. A passkey on each identity (schema S2) | Phishing-resistant; independent of GitHub | Passkey enrollment flow and RP ID decision (chapter 03 D4) first |
| B. Password plus TOTP for admins only | Familiar | Passwords to protect (edge rate limits, chapter 01 D4 B) |
| C. None; admin recovery link from the admin API | No second credential to manage | Needs admin API access, which needs the cluster, which may be the thing that is broken |

### Summary list

- [ ] D1: gate (A pre-provisioned, B mapper allowlist, C web hook, D open with groups).
- [ ] D2: email (A verified primary only, B any primary, C Kratos verifies).
- [ ] D3: scopes (A `user:email`, B plus `read:org`, C none).
- [ ] D4: PKCE (A auto, B force with the generic callback).
- [ ] D5: OAuth App or GitHub App.
- [ ] D6: app owner (A personal, B organisation).
- [ ] D7: second way in (A passkey, B password plus TOTP for admins, C admin recovery only).

## Key takeaways

- GitHub OAuth Apps are not OIDC: Kratos's `github` provider takes the numeric user ID from `/user` and the email from `/user/emails`; the numeric ID survives renames and is the only safe key.
- Register exactly `<base_url>self-service/methods/oidc/callback/github` for your auth host, with wildcard matching off; `pkce: force` changes the path.
- The client secret can stay out of Git and ConfigMaps: Kratos merges `SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS_0_CLIENT_SECRET` into provider 0, and the chart's migrator must be given its own env list so it does not inherit it.
- "Who may sign in" is a gate you choose; the mapper and registration hooks gate only identity creation, so offboarding means deactivating the identity.
- Kratos checks configured GitHub scopes literally; GitHub may grant fewer (user edits, normalisation), and the login then fails.
- Without a verified, primary address from GitHub, a schema that requires `email` stops at the registration form.

## Common misconceptions

- **"GitHub sign-in is OpenID Connect."** No ID token, no discovery; it is OAuth 2.0 plus a REST API.
- **"Removing someone from the allowlist locks them out."** It stops new registrations only (3.6).
- **"Asking for more scopes is harmless."** Kratos stores the token, the admin API decrypts it, and a normalised scope list breaks every login.
- **"A LAN-only callback URL cannot work with GitHub."** The browser follows the redirect; GitHub never connects to it.
- **"The GitHub login name identifies the person."** Logins can be renamed and re-registered; the ID cannot.

## Self-check questions

1. Which exact callback URL do you register for auth-host component B, and what changes if you set `pkce: force`?
2. How does the client secret reach Kratos in the components, and why are `job.extraEnv` and `automigration.extraEnv` set?
3. Why could Asha still sign in after her ID was removed from the allowlist?
4. Why did `scope: [user, user:email]` break every login?
5. Why did Neel, who has a verified address, end on the registration page?
6. Why did the web hook need the mapper to copy `claims.sub` into `metadata_public`?

> [!success]- Answers
> 1. `https://auth.lab.sanskararora.in/self-service/methods/oidc/callback/github`. With `pkce: force`, Kratos uses `https://auth.lab.sanskararora.in/self-service/methods/oidc/callback`, which must be registered too, or GitHub answers `redirect_uri_mismatch` (3.3).
> 2. From Secret `kratos-github` through the environment variable `SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS_0_CLIENT_SECRET`, which Kratos merges into provider 0. The chart otherwise copies `deployment.extraEnv` into the migration Job or init container, which would receive the secret without needing it.
> 3. The mapper, and the allowlist in it, run only when Kratos creates an identity. Her identity with `github:1002` already existed, so Kratos went straight to the login hooks.
> 4. GitHub normalises `user,user:email` to `user`, and Kratos requires every configured scope to appear in the granted list, so `user:email` was "missing".
> 5. Kratos's `github` provider copies only an address marked primary; its intended fallback to the last address uses `k == len(emails)`, which is never true, so no email reached the mapper and the schema's required `email` was missing.
> 6. Before the identity is saved, `ctx.identity` has neither `credentials` nor `metadata_admin` (the printed key list), so the GitHub subject is visible to the hook only if the mapper puts it into a field the hook receives, here `metadata_public`.

## Exercises

1. Rerun the demo with auth-host component C and confirm the callback URL and that the session cookie gets `Domain=sanskararora.in` (chapter 02, step A).
2. Change the allowlist mapper to return a `metadata_public.groups` value for listed IDs and check it in `whoami`.
3. Write the D1 C hook as a small Go service with the contract `fed/main.go` uses (API key header, `204` to allow, `403` with `messages` to refuse) and a NetworkPolicy so only Kratos reaches it.
4. Add a fourth stand-in user whose primary address is verified but whose GitHub `name` is longer than 100 characters, and check that the mapper truncates it.
5. After you register the real OAuth App, sign in once and compare the hops and the `whoami` output with section 3.2.

## What changed in your mental model?

Before: "add GitHub as a social provider" is a client ID, a secret and a button. After: GitHub sign-in is a contract with three parties. GitHub defines the callback rules, scopes and email data; Kratos turns them into an identity keyed by the numeric ID and checks scopes literally; and you decide, in a mapper, a hook or by pre-provisioning, which GitHub accounts become people on your platform, knowing that the decision is taken once, at creation, and must be undone by hand.

## Can you explain this to a teammate?

A teammate says: "Turn on registration with GitHub and put the four of us in an allowlist in the mapper; if someone leaves we take them off the list." Using sections 3.5 and 3.6 of the run, explain in two minutes what happens to a person taken off the list, what they see if they were never on it, and what offboarding must do instead.

## Red-team this design

> GitHub sign-in uses an OAuth App created in 2025 with the callback `https://auth.sanskararora.in/`. Kratos's provider has `scope: [user, user:email, read:org]`, the client secret is written into the HelmRelease values, and the mapper copies `claims.email` as verified. Registration is open; a group in `metadata_public` decides access, and people are matched to their Grafana accounts by GitHub login name.

What can go wrong?

> [!success]- Discussion
> - **Old app, short callback:** apps with a single callback before 2026-08-03 have wildcard matching on, so any path or subdomain under `auth.sanskararora.in` can receive codes. Register the full callback path and turn wildcard matching off.
> - **`user` with `user:email`:** normalised to `user`; every login fails with a missing-permission error (3.4).
> - **Secret in values:** it lands in Git and in the rendered ConfigMap. Use the Secret and the indexed environment variable.
> - **Email copied as verified:** an address GitHub did not verify becomes a verified address in Kratos (T5 of the OIDC threat model).
> - **Open registration:** strangers accumulate identities; R5 rests entirely on every path checking groups.
> - **Matching by login name:** GitHub logins are renamable and reusable; match by numeric ID, or by Kratos identity ID.
> - **Better design:** the exact callback URL, `scope: [user:email]` (plus `read:org` only for an organisation hook), the secret from a Secret, verified-only email, a gate (D1 A, B or C), and identities keyed by the numeric GitHub ID.

## Common interview and system-design question

*"Add 'Sign in with GitHub' to an internal platform that must not let strangers in."* A strong answer starts from the fact that GitHub authenticates anyone, so the platform needs its own gate: pre-provisioned accounts linked by GitHub's immutable numeric user ID, an allowlist checked at account creation, or an organisation-membership check, each with a clear offboarding path because creation-time checks do not run again. It covers the OAuth details: exact redirect URIs, PKCE where supported, minimal scopes and the risk that users grant fewer, how the email is obtained and when it counts as verified, and storing provider tokens encrypted or not at all. It keeps the client secret out of source control and treats GitHub outages with a second credential for administrators.

## What to build next

Register the OAuth App and run step 6 of "In the homelab" once you have chosen D1 and the auth host. Then [[08 - Login Wall for vmui and VictoriaLogs]] puts the first tools without a login of their own behind the identity you can now sign in with.

**Next:** [[08 - Login Wall for vmui and VictoriaLogs]]
