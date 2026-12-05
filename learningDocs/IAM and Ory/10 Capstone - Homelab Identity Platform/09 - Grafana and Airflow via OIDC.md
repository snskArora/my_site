#iam-ory #capstone #hydra

# Grafana and Airflow via OIDC

> [!abstract] What you will learn
> - How Grafana 13.3.2 and Airflow 3.2.2, the two homelab tools with logins of their own, become OpenID Connect (OIDC) clients of Hydra, written as patches to the lab's existing HelmReleases.
> - Where each tool's settings live: Grafana's `[auth.generic_oauth]` in `grafana.ini`, and Airflow's FAB auth manager (Flask-AppBuilder, the chart's default) configured through `webserver_config.py`, checked against the provider's documentation and the code in the image.
> - How the client secrets stay out of Git and out of rendered configuration, and what the Grafana chart does when you get that wrong.
> - What the run showed with the real Grafana and Airflow images, Kratos and Hydra v26.2.0: PKCE and ID token checks on the wire, group-to-role mapping, a person with no group, and what logout does and does not end.
> - The account, role, break-glass, logout, hostname and client-authentication decisions that remain yours, mapped to chapters 01 to 06.

## The problem

Today Grafana and Airflow each have their own password login. Grafana's admin password comes from `scripts/09-grafana-secrets.sh`, and Airflow's `createUserJob` creates one `admin` user. Both are reachable from the internet through the Cloudflare tunnel (chapter 01, gaps G4 and G5). Chapter 02 D4 offers three ways to integrate tools that already speak OIDC, and option A, app-native OIDC to Hydra, is the one both tools support without anything in front of them.

Three things make this harder than "turn on OAuth":

- **Each tool has its own knobs, and the safe ones are off by default.** Grafana's PKCE and ID token signature check must be turned on. Airflow's OIDC support comes from its auth manager, which in Airflow 3 is a separate provider package with its own configuration file.
- **Roles have to come from somewhere.** Chapter 03 D2 puts groups in Kratos's `metadata_public.groups`. Each tool must turn that claim into its own roles and decide what to do with someone in no group.
- **Logging out of one tool is not logging out.** Each tool keeps its own session after login (chapter 05 D1).

## How both tools log in

```mermaid
sequenceDiagram
    participant B as Browser
    participant T as Grafana or Airflow
    participant H as Hydra (auth.lab)
    participant K as Kratos and the login UI
    participant C as Consent app
    B->>T: Sign in with "Homelab"
    T-->>B: 302 to /oauth2/auth (client_id, redirect_uri, state, code_challenge S256, nonce for Airflow)
    B->>H: authorize
    H-->>B: 302 to the login UI with login_challenge
    B->>K: Kratos login (password, passkey or GitHub)
    K->>H: accept login (subject = Kratos identity ID)
    H-->>B: 302 to the consent app
    B->>C: consent_challenge
    C->>K: admin API: traits and metadata_public.groups of the subject
    C->>H: accept consent, ID token claims email, email_verified, name, groups
    H-->>B: 302 to the tool's callback with code
    B->>T: callback
    T->>H: POST /oauth2/token (client_secret_basic, code_verifier)
    T->>H: GET /.well-known/jwks.json (validate the ID token)
    T-->>B: the tool's own session cookie
```

The tools call Hydra by its public name, `https://auth.lab.sanskararora.in`, from inside the cluster. The consent app is the one from Module 04 (chapter 13 options there). This chapter assumes it copies `email`, `email_verified`, `name` and `groups` into the ID token, as the stand-in in the run does ([[03 - The Login and Consent Challenge Flow]], [[09 - Hydra and Kratos Together]]).

## The Flux changes

The files are in `demos/10-capstone/09-grafana-airflow-oidc/manifests/`. Each is a patch to a HelmRelease that already exists in the lab repo, applied through that folder's `kustomization.yaml` (`patches: - path: ...`). The patch only merges keys, so the lab's own values stay. Every value you still have to decide carries a `DECISION` comment.

### Grafana: `grafana-oidc/grafana-oidc-patch.yaml`

```yaml
spec:
  values:
    envValueFrom:
      GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET:
        secretKeyRef: { name: grafana-oidc, key: client-secret }
    grafana.ini:
      auth:
        disable_login_form: false            # DECISION D3
        signout_redirect_url: https://auth.lab.sanskararora.in/oauth2/sessions/logout   # DECISION D4
      auth.generic_oauth:
        enabled: true
        name: Homelab
        client_id: grafana
        scopes: openid email profile offline_access
        auth_url: https://auth.lab.sanskararora.in/oauth2/auth
        token_url: https://auth.lab.sanskararora.in/oauth2/token
        api_url: https://auth.lab.sanskararora.in/userinfo
        use_pkce: true
        validate_id_token: true
        jwk_set_url: https://auth.lab.sanskararora.in/.well-known/jwks.json
        use_refresh_token: true
        login_attribute_path: email          # DECISION D1
        groups_attribute_path: groups
        allowed_groups: platform-users       # DECISION D2
        role_attribute_path: "contains(groups[*], 'platform-admins') && 'Admin' || 'Viewer'"
        role_attribute_strict: true
        allow_assign_grafana_admin: false
        allow_sign_up: true                  # DECISION D1
```

Grafana's generic OAuth documentation (read 2026-11-29, section "Configuration options") defines each key. `use_pkce` uses "the SHA256 based `S256` challenge method". With `validate_id_token`, "you must configure `jwk_set_url`. Authentication will fail if the JWK Set URL is not provided or if the ID token signature cannot be verified". `role_attribute_strict` "denies user access if no role or an invalid role is returned". `allowed_groups` requires `groups_attribute_path`.

The client secret is never in `grafana.ini`. The lab's chart (grafana-community `grafana` 14.6.1) has `assertNoLeakedSecrets: true` and refuses to render a `grafana.ini` that contains it. The patch adds an environment variable from Secret `monitoring/grafana-oidc` through the chart's `envValueFrom` map, which is a map and therefore merges with the lab's values instead of replacing a list.

### Airflow: `airflow-oidc/airflow-oidc-patch.yaml`

The lab runs chart 1.22.0, whose default `[core] auth_manager` is `airflow.providers.fab.auth_manager.fab_auth_manager.FabAuthManager`. The image contains `apache-airflow-providers-fab` 3.6.4, Flask-AppBuilder 5.2.1 and Authlib 1.7.2. The provider's documentation ("FAB auth manager authentication", "Other Methods", read 2026-11-29; the page shows provider version 3.11.1) configures OAuth in `webserver_config.py` with `AUTH_TYPE = AUTH_OAUTH` and an `OAUTH_PROVIDERS` list. The chart mounts `apiServer.apiServerConfig` as that file.

```yaml
spec:
  values:
    config:
      api: { base_url: https://airflow.lab.sanskararora.in/ }
      fab: { enable_proxy_fix: "True" }
    apiServer:
      env:
        - name: AIRFLOW_OIDC_CLIENT_SECRET
          valueFrom: { secretKeyRef: { name: airflow-oidc, key: client-secret } }
      apiServerConfig: |
        AUTH_TYPE = AUTH_OAUTH
        AUTH_USER_REGISTRATION = True                 # DECISION D1
        AUTH_USER_REGISTRATION_ROLE = "Public"        # DECISION D2
        AUTH_ROLES_SYNC_AT_LOGIN = True
        AUTH_ROLES_MAPPING = {"platform-admins": ["Admin"], "platform-users": ["Viewer"]}
        OAUTH_PROVIDERS = [{ "name": "homelab", "token_key": "access_token", "remote_app": {
            "client_id": "airflow",
            "client_secret": os.environ.get("AIRFLOW_OIDC_CLIENT_SECRET", ""),
            "server_metadata_url": "https://auth.lab.sanskararora.in/.well-known/openid-configuration",
            "client_kwargs": {"scope": "openid email profile", "code_challenge_method": "S256"} } }]
        class HomelabSecurityManager(FabAirflowSecurityManagerOverride):
            def get_oauth_user_info(self, provider, resp):
                claims = resp.get("userinfo") or {}   # the ID token claims Authlib validated
                return {"username": claims.get("sub", ""), "email": claims.get("email", ""), ...,
                        "role_keys": claims.get("groups", [])}
        SECURITY_MANAGER_CLASS = HomelabSecurityManager
```

(Shortened; the file has the imports and the full dictionary.) Three details come from the code in the image, not from the documentation:

- **ID token validation and PKCE are Authlib's.** With `server_metadata_url` and `openid` in the scope, Authlib adds a `nonce` to the authorization request, and after the token exchange it calls `parse_id_token`, which checks the signature against the provider's JWKS and the nonce, then stores the claims in `token["userinfo"]` (`authlib/integrations/flask_client/apps.py`, `authorize_access_token`). `code_challenge_method` in `client_kwargs` turns PKCE on (`base_client/sync_app.py`, `_create_oauth2_authorization_url`).
- **The default user mapping is not enough.** For a provider name FAB does not know, `get_oauth_user_info` calls the userinfo endpoint and uses `preferred_username` as the username (`security_manager/override.py`). Hydra has no such claim unless the consent app adds one, so the custom class uses `sub`, the Kratos identity ID that never changes.
- **The callback URL.** FAB registers `/auth/oauth-authorized/<provider>` (the docs' Azure example shows `.../auth/oauth-authorized/azure`), so the Hydra client's redirect URI is `https://airflow.lab.sanskararora.in/auth/oauth-authorized/homelab`.

The chart passes `apiServerConfig` through Helm's `tpl`, so the file must not contain `{{`. The secret's environment variable is set on the API server only, which is the only component that mounts the file.

### Hydra clients: `scripts/19-tool-oidc-clients.sh`

It registers `grafana` (scopes `openid email profile offline_access`, callback `https://grafana.lab.sanskararora.in/login/generic_oauth`) and `airflow` (`openid email profile`, callback `https://airflow.lab.sanskararora.in/auth/oauth-authorized/homelab`). Both are confidential clients with `client_secret_basic` (chapter 03 D7 A) and `skip_consent: true` (chapter 05 D3 A). It writes each secret to its Secret over a port-forward to `hydra-admin`, and requires `KUBE_CONTEXT` to be set explicitly. It does not use `passwords.json`: a rerun rotates the secret.

## Seeing it: both tools signed in through Hydra

`demos/10-capstone/09-grafana-airflow-oidc/run.sh` does not touch the homelab:

1. **Manifests.** It applies each patch to a copy of the lab's HelmRelease (`inputs/`, from lab commit `f5cfc71`), server-side dry-runs the result against a throwaway k3s v1.35 API server, renders the Grafana chart 14.6.1 and Airflow chart 1.22.0 with the values Flux would compute, and dry-runs the rendered objects. As a contrast, it renders Grafana once more with the client secret pasted into the values.
2. **Sign-ins.** It runs Grafana 13.3.2 with the rendered `grafana.ini` and Airflow 3.2.2 with the rendered `webserver_config.py` and the `airflow.cfg` settings above, both pinned to the lab's image digests. Kratos runs the `kratos.yaml` rendered from chapter 06 (`auth-host-b-lab-cookie`), and Hydra runs with issuer `https://auth.lab.sanskararora.in/`. A Go program (`e2e/main.go`) plays the gateway's TLS front for the three hosts, a minimal login, consent and logout app, an HTTPS proxy that the tools' outbound calls to `auth.lab` go through (so their token and JWKS requests are visible), and a scripted browser.

Only storage, listen addresses, the admin password and the secrets are local: SQLite instead of the lab's Postgres, and a temporary directory for Grafana's search index, which the chart mounts as a volume.

People: Ravi (`platform-users`, `platform-admins`), Asha (`platform-users`) and Kabir (an identity with no group).

> [!warning] Toy code
> The login, consent and logout app in `e2e/main.go` is a test stand-in: it accepts every consent and copies claims from Kratos without the checks of chapter 05 D3. The TLS certificate is a self-signed `*.lab.sanskararora.in` that the tools trust through `SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE`.

Run it with `demos/10-capstone/09-grafana-airflow-oidc/run.sh` (Podman users set `DOCKER_HOST` to the Podman socket; it needs `kratos` and `hydra` from `demos/build-ory.sh` or `ORY_BIN`, plus `helm`, `kubectl`, `flux`, `jq`, `go`, `python3` and `openssl`; `CACHE=<dir>` reuses downloads, checked against the same SHA-256 sums). Output, captured on the date in its first line, with Kratos and Hydra built from the v26.2.0 tag. A second run differed only in the Airflow usernames, which are random Kratos identity IDs (shortened in the output); secrets, codes and tokens are random and are never printed:

```text
run on 2026-12-03
tools: helm v4.2.3+g43e8b7f, kratos and hydra built from the v26.2.0 tag, go1.27.4
throwaway API server https://127.0.0.1:24880 (v1.35.10+k3s1, no nodes)

== 1. The patches: server-side dry run, chart render, dry run of the rendered objects
  chapter 06 identity overlay (auth-host-b-lab-cookie): accepted; kratos.yaml rendered
  grafana: patched HelmRelease accepted by the API server
    chart grafana-14.6.1.tgz rendered with the merged values; 8 objects accepted by the API server
    rendered grafana.ini, section [auth.generic_oauth]:
      [auth.generic_oauth]
      allow_assign_grafana_admin = false
      allow_sign_up = true
      allowed_groups = platform-users
      api_url = https://auth.lab.sanskararora.in/userinfo
      auth_url = https://auth.lab.sanskararora.in/oauth2/auth
      auto_login = false
      client_id = grafana
      email_attribute_path = email
      enabled = true
      groups_attribute_path = groups
      jwk_set_url = https://auth.lab.sanskararora.in/.well-known/jwks.json
      login_attribute_path = email
      name = Homelab
      name_attribute_path = name
      role_attribute_path = contains(groups[*], 'platform-admins') && 'Admin' || 'Viewer'
      role_attribute_strict = true
      scopes = openid email profile offline_access
      skip_org_role_sync = false
      token_url = https://auth.lab.sanskararora.in/oauth2/token
      use_pkce = true
      use_refresh_token = true
      validate_id_token = true
      [dashboards]
    client_secret in grafana.ini: 0; Grafana container env: [{"name":"GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET","from":{"key":"client-secret","name":"grafana-oidc"}}]
  a mistake, for contrast: client_secret written into grafana.ini values
    helm template: Sensitive key 'auth.generic_oauth.client_secret' should not be defined explicitly in values. Use variable expansion instead. You can disable this client-side validation by changing the value of assert
  airflow: patched HelmRelease accepted by the API server
    airflow: valuesFrom Secret/airflow-extra-values skipped (not part of this render)
    chart airflow-1.22.0.tgz rendered with the merged values; 23 objects accepted by the API server
    airflow.cfg: [core] auth_manager = airflow.providers.fab.auth_manager.fab_auth_manager.FabAuthManager; [api] base_url = https://airflow.lab.sanskararora.in/; [fab] enable_proxy_fix = True
    webserver_config.py: 45 lines, mounted into: airflow-api-server
    AIRFLOW_OIDC_CLIENT_SECRET from Secret airflow-oidc in: airflow-api-server

== 2. Sign-ins: Grafana 13.3.2 and Airflow 3.2.2 against Kratos and Hydra v26.2.0
  versions: Grafana 13.3.2, Airflow 3.2.2, apache-airflow-providers-fab 3.6.4
  identity ravi@example.com   groups [platform-users platform-admins]       HTTP 201
  identity asha@example.com   groups [platform-users]                       HTTP 201
  identity kabir@example.com  groups []                                     HTTP 201
  Hydra client grafana  redirect_uri https://grafana.lab.sanskararora.in/login/generic_oauth: HTTP 201
  Hydra client airflow  redirect_uri https://airflow.lab.sanskararora.in/auth/oauth-authorized/homelab: HTTP 201
-- Grafana
  asha ([platform-users]) signs in with "Homelab":
     hops: grafana/login/generic_oauth(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> auth/oauth2/auth(302) -> auth/ui/consent(302) -> auth/oauth2/auth(303) -> grafana/login/generic_oauth(302) -> grafana/(200)
     Grafana user: login asha@example.com, email asha@example.com, name Asha, org role [{Main Org. Viewer}], server admin false
     front saw: authorize grafana: response_type=code scope="openid email profile offline_access" code_challenge_method=S256 nonce=false redirect_uri=https://grafana.lab.sanskararora.in/login/generic_oauth
     front saw: consent grafana: scopes [openid email profile offline_access], ID token claims added: email,email_verified,groups,name
     front saw: token grafana: grant_type=authorization_code client authentication=client_secret_basic code_verifier=true (from the tool, through the proxy)
     front saw: GET /.well-known/jwks.json (Go-http-client/2.0)
     front saw: GET /userinfo (Go-http-client/1.1)
     Asha clicks Sign out: HTTP 302 -> https://auth.lab.sanskararora.in/oauth2/sessions/logout
     logout hops: auth/oauth2/sessions/logout(302) -> auth/ui/logout(302) -> auth/oauth2/sessions/logout(302) -> auth/oauth2/fallbacks/logout/callbac...(200)
     /api/user after logout: HTTP 401
     Kratos /sessions/whoami after logout: HTTP 200
     signs in again, no password typed: grafana/login/generic_oauth(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/ui/login(200)
     /api/user: HTTP 401
     front saw: logout at Hydra accepted (Kratos session left alone)
     front saw: authorize grafana: response_type=code scope="openid email profile offline_access" code_challenge_method=S256 nonce=false redirect_uri=https://grafana.lab.sanskararora.in/login/generic_oauth
  ravi ([platform-users platform-admins]) signs in with "Homelab":
     hops: grafana/login/generic_oauth(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> auth/oauth2/auth(302) -> auth/ui/consent(302) -> auth/oauth2/auth(303) -> grafana/login/generic_oauth(302) -> grafana/(200)
     Grafana user: login ravi@example.com, email ravi@example.com, name Ravi, org role [{Main Org. Admin}], server admin false
     front saw: authorize grafana: response_type=code scope="openid email profile offline_access" code_challenge_method=S256 nonce=false redirect_uri=https://grafana.lab.sanskararora.in/login/generic_oauth
     front saw: consent grafana: scopes [openid email profile offline_access], ID token claims added: email,email_verified,groups,name
     front saw: token grafana: grant_type=authorization_code client authentication=client_secret_basic code_verifier=true (from the tool, through the proxy)
     front saw: GET /userinfo (Go-http-client/1.1)
  kabir ([]) signs in with "Homelab":
     hops: grafana/login/generic_oauth(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> auth/oauth2/auth(302) -> auth/ui/consent(302) -> auth/oauth2/auth(303) -> grafana/login/generic_oauth(302) -> grafana/login(200)
     result: HTTP 200, /api/user 401 user not a member of one of the required groups (no grafana_session cookie)
     front saw: authorize grafana: response_type=code scope="openid email profile offline_access" code_challenge_method=S256 nonce=false redirect_uri=https://grafana.lab.sanskararora.in/login/generic_oauth
     front saw: consent grafana: scopes [openid email profile offline_access], ID token claims added: email,email_verified,name
     front saw: token grafana: grant_type=authorization_code client authentication=client_secret_basic code_verifier=true (from the tool, through the proxy)
     front saw: GET /userinfo (Go-http-client/1.1)
-- Airflow
  asha ([platform-users]) signs in with "homelab":
     hops: airflow/auth/login/homelab(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> auth/oauth2/auth(302) -> auth/ui/consent(302) -> auth/oauth2/auth(303) -> airflow/auth/oauth-authorized/homelab(302) -> airflow/auth/(302) -> airflow/(200) -> final HTTP 200
     _token cookie: an Airflow JWT for sub 1 (the FAB user id)
     GET /api/v2/dags         with that token: HTTP 200
     GET /auth/fab/v1/users   with that token: HTTP 403
     front saw: authorize airflow: response_type=code scope="openid email profile" code_challenge_method=S256 nonce=true redirect_uri=https://airflow.lab.sanskararora.in/auth/oauth-authorized/homelab
     front saw: consent airflow: scopes [openid email profile], ID token claims added: email,email_verified,groups,name
     front saw: token airflow: grant_type=authorization_code client authentication=client_secret_basic code_verifier=true (from the tool, through the proxy)
     front saw: GET /.well-known/jwks.json (Authlib/1.7.2 (+ht)
  ravi ([platform-users platform-admins]) signs in with "homelab":
     hops: airflow/auth/login/homelab(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> auth/oauth2/auth(302) -> auth/ui/consent(302) -> auth/oauth2/auth(303) -> airflow/auth/oauth-authorized/homelab(302) -> airflow/auth/(302) -> airflow/(200) -> final HTTP 200
     _token cookie: an Airflow JWT for sub 2 (the FAB user id)
     GET /api/v2/dags         with that token: HTTP 200
     GET /auth/fab/v1/users   with that token: HTTP 200 users: 490f1872.../asha@example.com [Public Viewer]; ed673ccd.../ravi@example.com [Admin Public Viewer]
     front saw: authorize airflow: response_type=code scope="openid email profile" code_challenge_method=S256 nonce=true redirect_uri=https://airflow.lab.sanskararora.in/auth/oauth-authorized/homelab
     front saw: consent airflow: scopes [openid email profile], ID token claims added: email,email_verified,groups,name
     front saw: token airflow: grant_type=authorization_code client authentication=client_secret_basic code_verifier=true (from the tool, through the proxy)
  kabir ([]) signs in with "homelab":
     hops: airflow/auth/login/homelab(302) -> auth/oauth2/auth(302) -> auth/ui/login(303) -> auth/self-service/login/browser(303) -> auth/ui/login(password typed) -> auth/self-service/login(303) -> auth/oauth2/auth(302) -> auth/ui/consent(302) -> auth/oauth2/auth(303) -> airflow/auth/oauth-authorized/homelab(302) -> airflow/auth/(302) -> airflow/(200) -> final HTTP 200
     _token cookie: an Airflow JWT for sub 3 (the FAB user id)
     GET /api/v2/dags         with that token: HTTP 403
     GET /auth/fab/v1/users   with that token: HTTP 403
     front saw: authorize airflow: response_type=code scope="openid email profile" code_challenge_method=S256 nonce=true redirect_uri=https://airflow.lab.sanskararora.in/auth/oauth-authorized/homelab
     front saw: consent airflow: scopes [openid email profile], ID token claims added: email,email_verified,name
     front saw: token airflow: grant_type=authorization_code client authentication=client_secret_basic code_verifier=true (from the tool, through the proxy)
-- logs
  Grafana log lines containing its client secret: 0
  Airflow log lines containing its client secret: 0
```

### Reading the output

- **Section 1.** The API server accepted both patched HelmReleases and every rendered object. The rendered `grafana.ini` has the whole `[auth.generic_oauth]` section with `use_pkce = true` and `validate_id_token = true`, and no `client_secret`. The secret reaches the container only as `GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET` from Secret `grafana-oidc`. With the secret pasted into the values, `helm template` stopped with "Sensitive key 'auth.generic_oauth.client_secret' should not be defined explicitly in values". For Airflow, the rendered `airflow.cfg` has the FAB auth manager, `base_url` and `enable_proxy_fix`, and the `webserver_config.py` and the secret's environment variable reach only `airflow-api-server`. The lab's `airflow-extra-values` Secret (the admin password) was not part of this render.
- **Grafana, Asha.** Eleven hops from "Sign in with Homelab" back to Grafana. The front saw Grafana's authorization request with `code_challenge_method=S256` and no `nonce`, and its token request with HTTP Basic client authentication and a `code_verifier`. Grafana fetched Hydra's JWKS once (it caches the keys, so later logins in the same process do not fetch them) and called `/userinfo`. Asha became a Grafana user with login `asha@example.com` and role `Viewer`. Ravi got `Admin`, but not Grafana server admin, because `allow_assign_grafana_admin` is false.
- **Grafana, Kabir.** Kratos and Hydra let him through, and the consent app added no `groups` claim. Grafana refused him with "user not a member of one of the required groups" (`allowed_groups`) and set no session cookie.
- **Grafana logout.** "Sign out" ended Grafana's session and sent the browser to Hydra's logout endpoint. The logout app accepted, and Hydra finished on its fallback page because Grafana sent no `post_logout_redirect_uri`. Kratos's session was still valid (`whoami` 200). The next line is labelled "no password typed" because the scripted browser types nothing there, and it stopped at the Kratos login form (`auth/ui/login(200)`): signing in to Grafana again asked for the password. Hydra had forgotten the login, so its login request said `skip: false`, and in that case Kratos sets `refresh=true` and asks again even though its session is valid (`selfservice/flow/login/handler.go`, `createBrowserLoginFlow`). The gateway walls of chapter 08 (B and C) would still let Asha in with that Kratos session.
- **Airflow, Asha and Ravi.** FAB's callback is `/auth/oauth-authorized/homelab`. The front saw Authlib's authorization request with `code_challenge_method=S256` and `nonce=true`, a token request with HTTP Basic and a `code_verifier`, and one JWKS fetch for the ID token check. After the callback, Airflow 3 set its own `_token` cookie, a JSON Web Token (JWT) for its API whose `sub` is the FAB user's numeric ID. Asha's token could list DAGs (the workflows Airflow runs) but not FAB's user list, and Ravi's could do both. The user list shows usernames that are Kratos identity IDs and the roles `[Public Viewer]` and `[Admin Public Viewer]`: the registration role `Public` was added next to the mapped roles.
- **Airflow, Kabir.** Airflow created a user for him with only `Public`, and his token got `403` on everything. FAB has no setting like Grafana's `allowed_groups` here, so his login succeeds, but he can do nothing (D2).
- **Logs.** Neither tool logged its client secret.

## How it looks in Ory

- **Hydra clients.** One per tool, `authorization_code` plus `refresh_token`, a single exact `redirect_uris` entry, `client_secret_basic`, `skip_consent: true`. Grafana asks for `offline_access`, so it gets a refresh token and `use_refresh_token` can work. Airflow's FAB keeps the access token in its session but does not refresh it.
- **ID token claims.** Hydra puts whatever the consent app passes as `session.id_token` into the ID token and the userinfo response. `groups` is not a standard claim, and both tools read it because their configuration names it ([[02 - ID Tokens and Their Validation]]).
- **Kratos and Hydra login sessions.** Kratos skips the password only when Hydra says `skip: true`, that is, when Hydra remembers an earlier login for this browser. Hydra's logout clears that memory, so the next OIDC login asks again, while the Kratos session stays and keeps working for anything that checks Kratos directly ([[08 - Logout in Hydra]], [[06 - Logout and Why It Is Hard]]).
- **Subject.** `sub` is the Kratos identity ID. Airflow uses it as the username. Grafana uses the email as login (D1), and links later logins by its own `auth_module` record.

## In the homelab

Nothing has been applied. These are your steps, each also an action item.

1. **Decide** D1 to D6 below. These patches assume chapter 06's Hydra is running at `auth.lab.sanskararora.in` with a consent app that puts `email`, `email_verified`, `name` and `groups` into the ID token.
2. **Register the clients:** `KUBE_CONTEXT=<your context> scripts/19-tool-oidc-clients.sh`.
3. **Check reachability:** from a pod in `monitoring` and one in `airflow`, `curl -sI https://auth.lab.sanskararora.in/.well-known/openid-configuration` must answer. Both tools call Hydra by that name, and whether the name resolves and routes from inside the cluster was not verifiable here. If it does not, point `token_url`, `api_url`, `jwk_set_url` and Airflow's `server_metadata_url` at `http://hydra-public.identity.svc.cluster.local:4444` and keep `auth_url` public. The issuer in the discovery document is still `https://auth.lab...`, which Authlib compares with the ID token's `iss`.
4. **Grafana:** copy `grafana-oidc-patch.yaml` next to `apps/homelab/monitoring/grafana/kustomization.yaml` and add it under `patches:`.
5. **Airflow:** copy `airflow-oidc-patch.yaml` next to the Airflow manifests, add a `kustomization.yaml` or a `patches:` entry there, and check after the rollout that the local `admin` user from `createUserJob` can still be used the way you decided in D3.
6. **Test** with three accounts as in the run: an admin, a user, and someone in no group.
7. **Update** the lab's `decision.md` rows on how these tools log in: item E ("Open: login style") and R6 ("Public Grafana login") for Grafana, and the Airflow "Login and secrets" row.

> [!warning] Trap
> Both tools are reachable through the Cloudflare tunnel on their public hostnames, while the Hydra clients above have only the `*.lab` callbacks and `root_url` is `https://grafana.lab.sanskararora.in`. A login started on a public hostname ends on the `*.lab` callback, which works only on the LAN. D5 decides which hostnames keep a login.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Hydra error `redirect_uri` mismatch | Grafana's `root_url`, or Airflow's `base_url` and proxy settings, produce a callback different from the registered one |
| Grafana: "user not a member of one of the required groups" | No `groups` claim in the ID token, or the person lacks `platform-users` |
| Grafana: login fails after enabling `validate_id_token` | `jwk_set_url` unreachable from the pod, or wrong |
| Airflow: everyone lands with no permissions | The `groups` claim is missing, or the names in `AUTH_ROLES_MAPPING` differ from the group names |
| Airflow: "OAUTH userinfo does not have username or email" | Default mapping looking for `preferred_username`; use the custom `get_oauth_user_info` |
| `helm template` / Flux: "Sensitive key ... should not be defined explicitly" | Client secret put into `grafana.ini` values |
| Airflow API server fails to start after the patch | Python error in `webserver_config.py`, or `{{` in it (Helm `tpl`) |
| Still logged into Grafana elsewhere after logout | Expected: Grafana's logout ends only that browser's Grafana session and Hydra's login memory (D4) |
| Asked for the password again after Grafana logout, though other tools still work | Kratos forces `refresh` when Hydra does not skip the login |

## Debugging

- **Read the authorize URL** in the browser's network panel: `code_challenge_method=S256` must be there for both tools, and `nonce` for Airflow.
- **Grafana's log** at `debug` (`[log] filters = oauth:debug`) shows the claims it received and the role it computed.
- **Airflow's log**: set `AIRFLOW__LOGGING__FAB_LOGGING_LEVEL=DEBUG` on the API server to see FAB's OAuth steps.
- **Decode the ID token** Hydra issued (Hydra's admin API lists consent sessions per subject) and check `groups`, `email` and `aud`.
- **Run the demo with your change.** Edit a patch and rerun `run.sh`; it renders the real charts and signs the three people in with the real tools.

## When to use which integration

| Situation | Integration | Why |
|---|---|---|
| The tool supports OIDC with PKCE and signature checks (Grafana, Airflow) | App-native OIDC (chapter 02 D4 A) | Works on any path to the tool; roles from claims |
| The tool has OIDC but no group-to-role mapping | OIDC plus roles managed in the tool | Login is central, authorization stays local |
| The tool has no login at all | A gateway wall ([[08 - Login Wall for vmui and VictoriaLogs]]) | Nothing to configure in the tool |
| The tool trusts a header from a proxy (Grafana `auth.proxy`) | Only when the gateway is the only path (chapter 02 D4 B) | Anyone who reaches the tool directly is believed |

## Decisions for you

None of these has been made for you. Each lists its options, the trade-offs, and the earlier decisions it depends on or closes.

### D1. How tool accounts are created and matched (closes chapter 01 D6 for these two tools)

| Option | Pros | Cons |
|---|---|---|
| A. Create on first login, keyed by `sub` (Airflow as written; Grafana would need `login_attribute_path: sub`) | Stable key; never linked to a stranger's account | Existing accounts and their dashboards or DAG ownership are not reused |
| B. Create on first login, keyed by email (Grafana as written) | Readable usernames; Grafana's existing `admin@...` user could be matched | An email change in Kratos means a new tool account; linking by email is the takeover pattern of [[05 - Identity Resolution]] unless only verified addresses you control are used |
| C. No sign-up (`allow_sign_up: false`, `AUTH_USER_REGISTRATION = False`); accounts created by an admin | Nobody gets an account by accident | Manual work per person and tool |

### D2. Who may log in, and which role each group gets (depends on chapter 03 D2, chapter 01 D2)

| Option | Pros | Cons |
|---|---|---|
| A. As written: `platform-users` → Viewer, `platform-admins` → Admin; Grafana refuses people in neither group, Airflow lets them in as `Public` | Matches the groups of chapter 03 | Airflow creates accounts for people with no access; FAB also adds `Public` to everyone |
| B. Refuse at the consent app: no `platform-users`, no consent for these clients | One place decides for every tool; Airflow never sees Kabir | Consent-app code to write and test (chapter 05 D3) |
| C. Per-tool groups (`grafana-editors`, `airflow-admins`) | Fine-grained | More groups to manage in `metadata_public` or Keto |

### D3. Break-glass access when Ory is down (chapter 01 D6 C)

| Option | Pros | Cons |
|---|---|---|
| A. Grafana keeps its login form and the admin from `grafana-admin`; Airflow's `createUserJob` admin stays in the database | A way in without Ory | Two passwords on internet-reachable tools; Airflow's login page under `AUTH_OAUTH` was not checked for a password option in this run |
| B. Grafana `disable_login_form: true`, `auto_login: true`; break-glass through `kubectl` (Grafana CLI password reset, `airflow users` in the pod) | No password login on the internet | Needs cluster access, which may be what is broken |
| C. A only on the LAN path (public path behind Cloudflare Access) | Smaller exposure | Depends on chapter 02 D2 |

### D4. Logout (depends on chapter 05 D1)

| Option | Pros | Cons |
|---|---|---|
| A. As written: Grafana's sign-out goes to Hydra's logout; Airflow's logout is local | Grafana logout also forces a fresh login for the next OIDC tool | Kratos's session survives; Airflow's other sessions survive |
| B. A, plus the logout app also ends the Kratos session (`DELETE` the session through Kratos's API, or redirect to Kratos's logout) | One sign-out really signs out of the platform | Logout-app code; every tool's own session still lasts until it expires |
| C. Back-channel logout to each tool | Tools end their sessions when told | Neither tool's support was checked here; Hydra's logout tokens lack `exp` ([[07 - Session Management and Logout in OIDC]]) |

### D5. Which hostnames keep a login (depends on chapter 01 D3, chapter 02 D2 and D3, chapter 05 D5)

| Option | Pros | Cons |
|---|---|---|
| A. Only `*.lab`: Hydra clients and `root_url` as written; public hostnames removed or LAN-only | Ory never on the internet | No access away from home |
| B. Public hostnames too: a second redirect URI per client and a public auth host | Works everywhere | Grafana has one `root_url`; two hostnames need care; Ory faces the internet |
| C. Public hostnames behind Cloudflare Access, OIDC as written behind it | Two gates on the internet path | Two logins |

### D6. Client authentication at Hydra (closes chapter 03 D7 for these clients)

| Option | Pros | Cons |
|---|---|---|
| A. `client_secret_basic` (as written and run) | Works in both tools today | Shared secrets in two Secrets |
| B. `private_key_jwt` | No shared secret | Support in Grafana 13.3.2 and in FAB/Authlib was not checked in this chapter |

### Summary list

- [ ] D1: accounts (A create by `sub`, B create by email, C no sign-up).
- [ ] D2: groups and roles (A as written, B refuse at consent, C per-tool groups).
- [ ] D3: break-glass (A keep local admins, B disable forms and use `kubectl`, C LAN only).
- [ ] D4: logout (A as written, B also end the Kratos session, C back-channel).
- [ ] D5: hostnames with a login (A `*.lab` only, B public too, C behind Cloudflare Access).
- [ ] D6: client authentication (A `client_secret_basic`, B `private_key_jwt`).

## Key takeaways

- Both tools can be Hydra clients with PKCE and ID token signature checks; Grafana needs `use_pkce` and `validate_id_token` with `jwk_set_url`, and Airflow's FAB gets both from Authlib once `server_metadata_url`, `openid` and `code_challenge_method` are set.
- The Grafana chart refuses a `grafana.ini` containing the client secret; use `envValueFrom` from a Secret.
- Airflow 3's OIDC lives in `webserver_config.py` (chart value `apiServer.apiServerConfig`), and the user mapping should use the validated ID token's `sub`, not a `preferred_username` Hydra does not send.
- Grafana can refuse people in no group (`allowed_groups`); Airflow's FAB lets them in with the registration role, so set that role to one without permissions or refuse at consent.
- Logging out of a tool and of Hydra does not end the Kratos session; the next OIDC login still asks for the password because Kratos refreshes when Hydra does not skip.

## Common misconceptions

- **"`validate_id_token` is on by default."** In Grafana it is a setting you turn on, and it needs `jwk_set_url`.
- **"Airflow 3 dropped FAB."** The chart's default auth manager is still FAB, now as a provider package with its own configuration.
- **"No group means no account."** In Grafana with `allowed_groups`, yes; in Airflow's FAB, an account with the registration role is created.
- **"Grafana sends a nonce."** It did not in this run; it relies on `state` and PKCE. Airflow's Authlib does send one.
- **"Signing out of Grafana signs me out of the platform."** It ended Grafana and Hydra's memory of the login, not the Kratos session.

## Self-check questions

1. Where does Grafana's client secret come from in the patch, and what stops it from being written into `grafana.ini`?
2. Which two settings make Grafana validate the ID token's signature?
3. Why does the Airflow patch replace `get_oauth_user_info`?
4. What happened to Kabir in Grafana and in Airflow, and why the difference?
5. After Asha signed out of Grafana, why was she asked for her password again while `whoami` still returned 200?
6. Which callback URL does the Airflow client need, and where does its path come from?

> [!success]- Answers
> 1. From Secret `monitoring/grafana-oidc` as `GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET` through the chart's `envValueFrom`. The chart's `assertNoLeakedSecrets` fails the render if `client_secret` appears in the `grafana.ini` values.
> 2. `validate_id_token = true` and `jwk_set_url` pointing at Hydra's `/.well-known/jwks.json`.
> 3. For an unknown provider name, FAB's default calls userinfo and uses `preferred_username` as the username, which Hydra does not send unless the consent app adds it. The replacement uses the ID token claims Authlib has just validated, with `sub` as the username and `groups` as `role_keys`.
> 4. Grafana refused him ("user not a member of one of the required groups") because of `allowed_groups`. Airflow created a user with only the registration role `Public` and every API call got `403`, because FAB has no equivalent of `allowed_groups` in this configuration.
> 5. The logout cleared Hydra's remembered login, so Hydra's next login request had `skip: false`, and Kratos then sets `refresh=true` and asks for the password even though its session is valid.
> 6. `https://airflow.lab.sanskararora.in/auth/oauth-authorized/homelab`: FAB's OAuth view registers `/oauth-authorized/<provider>` under Airflow 3's `/auth` mount, and the provider is named `homelab` in `OAUTH_PROVIDERS`.

## Exercises

1. Change Grafana's `login_attribute_path` to `sub` and rerun; compare the Grafana login names with Airflow's usernames.
2. Implement D2 B: make the consent stand-in reject clients `grafana` and `airflow` for people without `platform-users`, and check that Kabir never reaches either tool.
3. Add `post_logout_redirect_uri` handling so Grafana's sign-out returns to Grafana instead of Hydra's fallback page, and make the logout stand-in also end the Kratos session (D4 B).
4. Set `AUTH_USER_REGISTRATION_ROLE` to a role you create with no permissions, and check whether FAB still adds it next to `Viewer`.
5. Rerun with Airflow's `base_url` and `enable_proxy_fix` removed, and see what callback URL Airflow sends to Hydra.

## What changed in your mental model?

Before: "enable OAuth in the tool" is a client ID, a secret and three URLs. After: each tool is its own OIDC client with its own defaults. You have to turn on PKCE and signature checks, map claims to the tool's own users and roles, decide what happens to someone the platform knows but the tool should not, and accept that the tool's session, Hydra's memory of the login and Kratos's session end at different times.

## Can you explain this to a teammate?

A teammate says: "Airflow is on SSO now, so people outside `platform-users` can't get in." Using the Kabir lines of the run, explain in two minutes what Airflow actually does with such a person, why Grafana behaves differently, and the two places where you could close the gap.

## Red-team this design

> Grafana: `generic_oauth` with `use_pkce = false`, `validate_id_token = false`, `client_secret` in `grafana.ini` (`assertNoLeakedSecrets: false`), `role_attribute_path: groups[0]`, `allow_assign_grafana_admin = true`, `login_attribute_path: email`, sign-up on. Airflow: `AUTH_USER_REGISTRATION_ROLE = "Viewer"`, username from `email`. One Hydra client `tools` shared by both, with redirect URIs for both and for `https://*.sanskararora.in/`.

What can go wrong?

> [!success]- Discussion
> - **No PKCE, no signature check:** an intercepted code can be redeemed (Grafana is a confidential client, so less critical, but PKCE is free), and an ID token is trusted without verification if Grafana uses it for claims.
> - **Secret in `grafana.ini`:** it lands in a ConfigMap readable by anyone with ConfigMap access in `monitoring`, and in Git.
> - **`groups[0]` with server admin assignment:** the first group in the claim decides the role, and if a group is ever called `GrafanaAdmin`, its members get server admin. Use an explicit expression and `role_attribute_strict`.
> - **Email as the key:** an email change, or an unverified address, gives or takes the wrong account (D1).
> - **Registration role `Viewer`:** everyone with a Kratos identity can read every DAG.
> - **Shared client:** a token issued for one tool works at the other, consent and audit cannot tell them apart, and a wildcard-like redirect URI widens where codes can go. Hydra matches redirect URIs exactly, so the wildcard entry is useless, but listing it shows the intent is wrong.
> - **Better design:** the patches of this chapter: one client per tool with one exact callback, PKCE and ID token validation on, secrets from Secrets, explicit role mapping with strict mode, `Public` with no permissions or a refusal at consent, and `sub` or verified email as the key.

## Common interview and system-design question

*"Move a dashboard tool and a workflow tool from local passwords to company SSO."* A strong answer registers one OIDC client per tool with exact redirect URIs, PKCE and ID token validation. It maps a groups claim to each tool's roles, with a strict default for people in no group. It keeps secrets out of configuration files and source control. It decides how existing accounts are matched (stable subject rather than email) and keeps a documented break-glass path. And it is explicit about logout: tool sessions, the authorization server's login memory and the identity provider's session are three different things, so it plans back-channel logout or short tool sessions.

## What to build next

Choose D1 to D6, register the clients, and roll out Grafana first: it refuses people without a group, and it keeps its break-glass login form. Then [[10 - Securing Your Own Tools, APIs and CLIs]] applies the same Hydra clients and tokens to code you write yourself.

**Next:** [[10 - Securing Your Own Tools, APIs and CLIs]]
