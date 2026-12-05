#iam-ory #labs #hydra

# Lab 17 - CLI login with device flow and loopback PKCE

> [!abstract] What you will learn
> - How a native command-line tool logs a user in to an OAuth 2.0 server the way `gh auth login` does, with no client secret, against a real Ory Hydra v26.2.0.
> - The two login modes a CLI needs and when each applies: a loopback redirect with PKCE for a machine that has a browser, and the device authorization grant (RFC 8628) for a machine that does not.
> - Why the loopback redirect must use an IP literal (`127.0.0.1` or `[::1]`), never the name `localhost`, and how Hydra matches a loopback redirect whose port it never saw at registration.
> - How Hydra's device user code is generated, and exactly what `entropy_preset: medium` produces.
> - Where a CLI should keep its tokens: the operating system keyring when one is reachable, and a `0600` file otherwise.
> - How to revoke tokens from the CLI (RFC 7009) and prove the refresh token is dead afterwards.

## Objective

Build `examplectl`, a small Go CLI, and drive it through both login modes against a local Hydra, then store and revoke its tokens. You will register the CLI as a public client, log in once with a loopback-redirect-plus-PKCE flow driven by a real browser, log in again with the device flow (polling the token endpoint while a browser on "another device" approves a short code), inspect the `0600` token file, and finally revoke and confirm the tokens no longer work. Every behaviour is captured from a real run.

This lab is the hands-on counterpart to [[07 - OAuth for Native Apps and CLIs]] and [[07 - Device Authorization Flow]]. [[Lab 04 - OAuth Code Flow with PKCE by Hand]] built the code flow by hand; [[Lab 08 - Hydra Authorization Code with PKCE]] ran it against Hydra for a web client. Here the client is a native application, which changes three things: there is no client secret to protect, the redirect goes to a loopback listener instead of a hosted callback, and some machines have no browser at all.

> [!warning] Lab configuration
> Hydra runs with `--dev` over plain HTTP on `127.0.0.1`, so its cookies are not `Secure` and its admin API (port 24161) has no authentication. A tiny login, consent and device-verification app (`examplectl idp`) accepts every request and stands in for a real identity provider; in production that is Kratos ([[Lab 09 - Kratos as Hydra's Login and Consent Provider]]). A throwaway headless Chrome stands in for the user's system browser. The device flow normally needs a human to type a code; here the IdP page approves it automatically so the run is unattended.

## Prerequisites

- [[Lab 00 - Environment Setup]]: the Hydra v26.2.0 binary from `demos/build-ory.sh`, Go 1.27, Google Chrome and curl. No containers, no Kubernetes.
- Reading: [[07 - OAuth for Native Apps and CLIs]] (loopback redirects, PKCE for public clients, RFC 8252) and [[07 - Device Authorization Flow]] (the grant, polling, `user_code`). The lab can be done first.
- Ports 24160 to 24179 free on `127.0.0.1` (Hydra public 24160, admin 24161, the IdP pages 24162, and the CLI's loopback listener somewhere in 24170 to 24179).

All files are in `demos/06-labs/lab-17-cli-device/`.

## Architecture

```mermaid
flowchart LR
    subgraph Terminal["Asha's terminal"]
        CLI["examplectl (Go). public client, no secret"]
        Listen["loopback listener 127.0.0.1:2417x (login-web only)"]
        Store["token store: OS keyring, else 0600 file"]
    end
    Browser["system browser (headless Chrome)"]
    subgraph Hydra["Ory Hydra (127.0.0.1)"]
        Pub["public 24160: /oauth2/auth, /oauth2/token, /oauth2/device/auth, /oauth2/revoke"]
        Adm["admin 24161"]
    end
    IdP["examplectl idp 24162: /login /consent /device pages"]
    CLI -->|"open auth URL"| Browser
    Browser -->|"/oauth2/auth"| Pub
    Pub -->|"302 to login, consent, device"| Browser
    Browser --> IdP
    IdP -->|"accept via admin API"| Adm
    Browser -->|"login-web: 302 to redirect_uri"| Listen
    Listen -->|"code"| CLI
    CLI -->|"POST /oauth2/token (code_verifier) or device_code poll"| Pub
    CLI --> Store
    CLI -->|"POST /oauth2/revoke"| Pub
```

The trust model is the one that defines a public client. The CLI has no secret, because a secret shipped inside a downloadable binary is not a secret. What proves the token request is genuine instead is PKCE (Proof Key for Code Exchange, RFC 7636): the CLL invents a random `code_verifier`, sends only its SHA-256 hash (`code_challenge`) in the authorization request, and sends the verifier itself only in the back-channel token request. A stolen authorization code is useless without the verifier, which never left the CLI ([[05 - state, nonce and PKCE - Who Protects Against What]]). The loopback listener is bound to `127.0.0.1`, so only processes on Asha's own machine can receive the redirect.

The two flows differ only in how the code reaches the CLI:

```mermaid
sequenceDiagram
    participant C as examplectl
    participant B as browser
    participant H as Hydra
    Note over C,H: login-web (the machine has a browser)
    C->>B: open /oauth2/auth?...&redirect_uri=http://127.0.0.1:2417x/callback&code_challenge=...
    B->>H: authorize
    H-->>B: 302 to the loopback redirect_uri with code
    B->>C: GET /callback?code=...&state=...
    C->>H: POST /oauth2/token (code, code_verifier)
    H-->>C: access, refresh, id tokens
    Note over C,H: login-device (no browser on this machine)
    C->>H: POST /oauth2/device/auth
    H-->>C: user_code, verification_uri, device_code, interval
    C->>H: POST /oauth2/token (device_code) -> authorization_pending
    B->>H: open verification_uri, approve user_code (on any device)
    C->>H: POST /oauth2/token (device_code) -> tokens
```

## Step 1: read the configuration

`hydra.yml` runs Hydra in memory, points the login, consent and device URLs at the IdP app, and sets the device `user_code` entropy preset to `medium`:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 24160
  admin:
    host: 127.0.0.1
    port: 24161
urls:
  self:
    issuer: http://127.0.0.1:24160
  login: http://127.0.0.1:24162/login
  consent: http://127.0.0.1:24162/consent
  device:
    verification: http://127.0.0.1:24162/device
    success: http://127.0.0.1:24162/device/done
oauth2:
  device_authorization:
    user_code:
      entropy_preset: medium
secrets:
  system:
    - lab17-hydra-system-secret-change-me
log:
  level: warn
```

> [!info] What `entropy_preset` controls
> The device `user_code` is what the human types on the verification page, so it trades security against how annoying it is to type. Hydra v26.2.0 offers three presets (`driver/config/provider.go`, `userCodeEntropyPreset`): `high` (the default) is 8 characters from an alphabet of letters and digits with visually ambiguous ones removed (`AlphaNumNoAmbiguous`); `medium` is 8 upper-case letters (`AlphaUpper`, the 26 letters A to Z); `low` is 9 digits (`Numeric`). You can also set an explicit `length` and `character_set` instead of a preset. This lab uses `medium`, so every `user_code` in the output is exactly 8 upper-case letters.

The CLI registers itself as a public client. The key fields: `token_endpoint_auth_method: none` (no secret), the three grant types it uses, and loopback redirect URIs that are IP literals:

```go
call("POST", admin+"/clients", map[string]any{"client_id": clientID, "client_name": "examplectl",
    "token_endpoint_auth_method": "none", "scope": "openid offline_access repo:read",
    "grant_types":    []string{"authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"},
    "response_types": []string{"code"},
    "redirect_uris":  []string{"http://127.0.0.1/callback", "http://[::1]/callback"}}, "", "")
```

Before running anything, answer these from the code alone:

1. Why does the CLI register `http://127.0.0.1/callback` with no port, when at runtime it listens on a random port like `24175`? (RFC 8252 section 7.3: for a loopback IP redirect the authorization server must allow any port at request time, because the CLI cannot know which port is free until it starts. Hydra matches the host and path and ignores the port for loopback IPs; the run proves it.)
2. What stops a stolen authorization code from being redeemed by someone else? (PKCE. The token request must carry the `code_verifier` whose SHA-256 is the `code_challenge` from the authorization request, and the verifier never leaves the CLI.)
3. On a server with no browser, which flow does the CLI use, and what does the user actually do? (The device flow: the CLI prints a short `user_code` and a `verification_uri`; the user opens that URL on their phone or laptop, signs in, and types the code. The CLI polls the token endpoint until the user approves.)

## Step 2: read the CLI

`main.go` has five sub-commands: `setup` (register the client), `idp` (the stand-in login/consent/device pages), `login-web`, `login-device` and `revoke`. `kit.go` holds the HTTP helper, the PKCE generator and the provider that answers Hydra's login and consent challenges through the admin API. The whole CLI is in the demo folder; the parts that carry the lesson:

The loopback login builds the authorization URL with PKCE and a `state`, listens on a `127.0.0.1` port, opens the browser, and waits for the redirect:

```go
redirect := fmt.Sprintf("http://%s/callback", ln.Addr())   // ln is bound to 127.0.0.1:2417x
verifier, challenge := pkce()
authURL := issuer + "/oauth2/auth?" + url.Values{"response_type": {"code"}, "client_id": {clientID},
    "redirect_uri": {redirect}, "scope": {"openid offline_access repo:read"}, "state": {state},
    "code_challenge": {challenge}, "code_challenge_method": {"S256"}}.Encode()
```

When the callback arrives it checks `state`, then exchanges the code for tokens with the `code_verifier`:

```go
tok := call("POST", issuer+"/oauth2/token", url.Values{"grant_type": {"authorization_code"},
    "client_id": {clientID}, "code": {res.code}, "code_verifier": {verifier}, "redirect_uri": {redirect}}, "", "")
```

The device login asks for a code, prints it, and polls:

```go
d := call("POST", issuer+"/oauth2/device/auth", url.Values{"client_id": {clientID},
    "scope": {"openid offline_access repo:read"}}, "", "")
// ... print user_code and verification_uri ...
for {
    time.Sleep(interval)
    tok := call("POST", issuer+"/oauth2/token", url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:device_code"},
        "device_code": {str(d.Body, "device_code")}, "client_id": {clientID}}, "", "")
    // "" -> tokens; "authorization_pending" -> keep polling; "slow_down" -> add 5s
}
```

The token store tries the OS keyring first and falls back to a `0600` file:

```go
func store(tok map[string]any) {
    blob, _ := json.MarshalIndent(...)
    if keyringStore(blob) {   // secret-tool / Keychain / Credential Manager; false if none reachable
        return
    }
    os.MkdirAll(dir, 0o700)
    os.WriteFile(filepath.Join(dir, "hosts.json"), blob, 0o600)
}
```

Revocation posts the refresh token to Hydra's RFC 7009 endpoint and then clears the local store:

```go
r := call("POST", issuer+"/oauth2/revoke", url.Values{"token": {rt},
    "token_type_hint": {"refresh_token"}, "client_id": {clientID}}, "", "")
```

`run.sh` builds the CLI, starts Hydra and the IdP, runs the two logins, shows the token file, and revokes. The device step runs `login-device` in the background, waits for the code, then drives the headless browser to the verification URL.

## Step 3: run it

```bash
cd demos/06-labs/lab-17-cli-device
./run.sh
```

Output (Hydra v26.2.0 built from source, Google Chrome 148, Go 1.27, captured 2026-12-03):

```text
######## Hydra v26.2.0, Google Chrome 148.0.7778.178 , user_code entropy_preset=medium

== 1. Register the CLI as a public client and check loopback redirect URIs (RFC 8252)
registered public client "examplectl": HTTP 201, token_endpoint_auth_method=none, client_secret present: false
registering redirect URI http://127.0.0.1/callback    -> HTTP 201
registering redirect URI http://[::1]/callback        -> HTTP 201
registering redirect URI http://localhost/callback    -> HTTP 201
registering redirect URI myapp:/callback              -> HTTP 201

== 2. examplectl login-web (loopback IP-literal redirect + PKCE, system browser)
examplectl: listening on 127.0.0.1:24175 (loopback IP literal only)
examplectl: opening the system browser at http://127.0.0.1:24160/oauth2/auth?client_id=examplectl&redirect_uri=http://127.0.0.1:24175/callback&state=...&code_challenge=...&code_challenge_method=S256
examplectl: callback received on the loopback listener, state matches, code=ory_ac_0_D72pvAW0kDOnF7b...0uODc1xk; listener closed
examplectl: token response: token_type=bearer expires_in=3600 scope="openid offline_access repo:read" access_token=ory_at_FIRFnuxDrnUEwX2Lw...bcUJ1fpk refresh_token present: true id_token present: true
examplectl: no OS keyring reachable; tokens saved to $EXAMPLECTL_CONFIG_DIR/hosts.json (mode -rw-------)
-- what the login page saw:
[login page] Asha signs in for client examplectl

== 3. examplectl login-device (device authorization grant, user_code entropy_preset=medium)
examplectl: device authorization response: user_code=EYOGAMYJ (len 8) verification_uri=http://127.0.0.1:24160/oauth2/device/verify expires_in=600 interval=5 device_code=ory_dc_d9tLYl987WbLLsWbX...ji7-tAAA

  ! First copy your one-time code: EYOGAMYJ
  Then open http://127.0.0.1:24160/oauth2/device/verify in a browser on any device.

examplectl: t= 5s poll -> HTTP 400 authorization_pending
examplectl: t=10s poll -> HTTP 200, tokens issued
examplectl: token response: token_type=bearer expires_in=3600 scope="openid offline_access repo:read" access_token=ory_at_VvxUqk-EDD2YEEBi9...ru_DPbso refresh_token present: true id_token present: true
examplectl: no OS keyring reachable; tokens saved to $EXAMPLECTL_CONFIG_DIR/hosts.json (mode -rw-------)
-- what the device and login pages saw:
[device page] device_challenge=pnpu9NAE... user_code=EYOGAMYJ: Asha confirms the code
[login page] Asha signs in for client examplectl
[device page] done: Asha may close the browser

== 4. The token store
-rw------- hosts.json

== 5. examplectl revoke (RFC 7009), then prove the tokens are dead
examplectl: POST /oauth2/revoke (refresh_token) -> HTTP 200
examplectl: local token store cleared
  reuse the revoked refresh token at the token endpoint:
    refresh grant -> HTTP 400
  the local store after revoke:
```

A second run produced the same steps, status codes and messages. The random values differ: the loopback port (chosen from 24170 to 24179), the `user_code` (always 8 upper-case letters), the authorization code and the tokens.

## Reading the output

### Step 1: a public client and its redirect URIs

Hydra registered the client with `token_endpoint_auth_method=none` and no secret: that is what makes it a public client, allowed to omit client authentication at the token endpoint and expected to use PKCE instead. Hydra v26.2.0 does not require PKCE by default; it enforces it only with `oauth2.pkce.enforced_for_public_clients: true` (or `enforced: true` for all clients), which this lab's `hydra.yml` does not set, so here the CLI's own code is what guarantees PKCE. Set it in production ([[03 - Authorization Code Flow with PKCE]]). All four redirect URIs registered with `201`, including `http://localhost/callback`. Hydra does not reject the `localhost` name, but RFC 8252 section 8.3 says its use "is NOT RECOMMENDED": the IP literal "avoids inadvertently listening on network interfaces other than the loopback interface" and "is also less susceptible to client-side firewalls and misconfigured host name resolution on the user's device". Hydra also treats the two differently: its port-free loopback match applies only when the host parses as a loopback IP (`isMatchingAsLoopback` and `isLoopbackAddress` in `fosite/authorize_helper.go`), so a `localhost` registration needs the exact port. The CLI therefore uses the IP literal.

### Step 2: loopback redirect with PKCE

The CLI listened on `127.0.0.1:24175`, a port chosen at runtime, yet it registered only `http://127.0.0.1/callback` with no port. The flow still completed and tokens were issued, which proves Hydra applied the RFC 8252 loopback rule: for a loopback IP redirect it matches the scheme, host and path and allows any port. The `code=ory_ac_...` arrived on the listener, `state` matched (the CSRF defence for the redirect), and the token request carried the `code_verifier`. The response has an access token, a refresh token (because `offline_access` was granted) and an ID token (because `openid` was). The tokens were written to a `0600` file because no OS keyring was reachable in this headless run.

### Step 3: the device flow and `entropy_preset: medium`

`POST /oauth2/device/auth` returned a `user_code` of `EYOGAMYJ`: exactly 8 upper-case letters, which is what `entropy_preset: medium` produces. It also returned a `verification_uri`, a `device_code` (the CLI's own long secret), `expires_in` of 600 seconds and a polling `interval` of 5. The CLI then polled `/oauth2/token` with the `device_code`: the first poll (5 seconds in, before the browser approved) got `400 authorization_pending`, and the second (after approval) got the tokens. The IdP log shows the device page accepting the `user_code`, the login page signing Asha in, and the success page. On a real server with no browser, Asha would read the code off the terminal and type it on her phone; nothing else changes.

### Step 4: the token store

The store is a single file, `hosts.json`, with permission `-rw-------` (mode `0600`): readable and writable only by Asha. On a machine with a working OS credential store the tokens would instead go to the keyring and no file would appear; the line `no OS keyring reachable` shows the fallback firing in this headless environment. Either way the refresh token, the most sensitive value, is never world-readable.

### Step 5: revocation

`POST /oauth2/revoke` with the refresh token returned `200`. Revoking the refresh token revokes the whole grant in Hydra (fosite), so reusing that refresh token at the token endpoint afterwards returned `400`: no new tokens can be minted. The script printed only the status; by the source the error is `invalid_grant`, because Hydra deletes the revoked token and fosite answers a refresh token it cannot find with `invalid_grant` (`fosite/handler/oauth2/flow_refresh.go`). Nothing follows "the local store after revoke:" because the listing is empty: the CLI deleted `hosts.json`. The CLI also deleted its local store, so `hosts.json` is gone. This is the clean logout a CLI should offer: kill the long-lived credential at the server and remove the local copy ([[09 - Introspection and Revocation]]).

## Expected browser behaviour

Run the stack and drive a visible browser instead of the headless one:

```bash
# in the demo folder, with Hydra and ./examplectl idp started as run.sh does:
go build -o examplectl .
./examplectl setup
BROWSER=xdg-open ./examplectl login-web
```

`xdg-open` hands the URL to your desktop browser and returns at once; the CLI waits for the `BROWSER` command to exit, so a command that stays open until the window closes would hold the terminal.

- **login-web.** A browser window opens at `http://127.0.0.1:24160/oauth2/auth?...`. Because the lab's IdP auto-approves, it bounces through login and consent and lands on `http://127.0.0.1:2417x/callback`, showing "examplectl is now signed in. You can close this window." The terminal prints the token summary. With a real IdP (Kratos) you would see a login form and a consent screen here.
- **login-device.** The terminal prints a `user_code`, a `verification_uri` and a `VERIFICATION_URI_COMPLETE=` line. With a real IdP you would open the `verification_uri` on any device and type the code there. The stand-in `idp` page has no form and approves the `user_code` it receives in the query string, which Hydra forwards only when the URL already carries it (`consent/strategy_default.go`), so open the `VERIFICATION_URI_COMPLETE` URL instead. The terminal's polling then flips from `authorization_pending` to tokens.
- **Address bar.** In `login-web`, note the final hop to `127.0.0.1:2417x`: that is your own CLI's loopback listener, not a hosted site.

## How to verify success

- [ ] `./run.sh` ends with step 5 and matches the captured output apart from ports, codes and tokens.
- [ ] Every `user_code` is 8 upper-case letters (the `medium` preset).
- [ ] Step 2 registers `http://127.0.0.1/callback` (no port) yet logs in on a random port like `24175`.
- [ ] The token file is `hosts.json` with mode `-rw-------`.
- [ ] After `revoke`, reusing the refresh token returns `HTTP 400` and the local store is empty.

## Common errors and fixes

| Symptom | Cause | Fix |
|---|---|---|
| `go build` fails | Go older than 1.27, or run outside the folder | `go version`; the script does `cd "$(dirname "$0")"`; run `./run.sh` |
| `login-web` times out waiting for the browser | `$BROWSER` did not open the URL | Set `BROWSER` to a real browser command; the demo uses `browser.sh` (headless Chrome) |
| Token request returns `invalid_grant` on `login-web` | PKCE verifier/challenge mismatch, or the code was already used | Each attempt needs a fresh `pkce()` and `state`; do not reuse a code |
| Loopback redirect refused | The redirect used `localhost` but the client registered only the IP literal, or vice versa | Register and use the same loopback form; prefer `127.0.0.1` |
| Device poll never leaves `authorization_pending` | Nobody approved the `user_code`, or it expired (`expires_in`) | Approve within the window; restart `login-device` for a new code |
| Device poll returns `slow_down` repeatedly | Polling faster than `interval` | Honour `interval` and add 5 seconds on `slow_down`, as the CLI does |
| `revoke` says "no stored tokens" | The keyring was used, so there is no file, or you already revoked | Read tokens from the same store `store()` wrote to |

## Cleanup

`run.sh` kills Hydra and the IdP, and removes the build output, the throwaway Chrome profile and the temporary config directory on exit. If a run was interrupted:

```bash
pkill -f 'examplectl idp'; pkill -f 'hydra serve'
rm -rf tmp.* examplectl idp.log device.out
```

Nothing persists: Hydra runs in memory and the token store lives inside the throwaway `EXAMPLECTL_CONFIG_DIR`.

## Extension exercises

1. **Port 0.** Change the listener to `127.0.0.1:0` so the OS picks any free port, as a production CLI does, and confirm the loopback match still works. Note why the demo pins a range instead.
2. **A real IdP.** Replace the stand-in `idp` with Kratos as Hydra's login and consent provider ([[Lab 09 - Kratos as Hydra's Login and Consent Provider]]), so `login-web` shows a real login form and the device page asks a real human to confirm the code.
3. **Keyring for real.** Run the lab on a desktop with a Secret Service (or on macOS/Windows) and confirm the tokens go to the keyring and no `hosts.json` appears. Inspect the stored secret with the OS tool.
4. **Refresh and rotation.** Add an `examplectl api` command that uses the access token, refreshes it when expired, and stores the new refresh token. Show that Hydra rotates the refresh token and that reusing the old one revokes the family ([[05 - Refresh Tokens and Rotation]]).
5. **Low and high presets.** Switch `entropy_preset` to `low` and then `high`, and record the length and character set of the `user_code` each time. Confirm they match the source (9 digits; 8 unambiguous alphanumerics).
6. **Sender-constrained CLI.** Make `examplectl` request DPoP-bound tokens so a stolen token cannot be replayed from another machine, then note that Hydra v26.2.0 does not implement DPoP ([[Lab 19 - Sender-Constrained Tokens with DPoP]], [[04 - Sender-Constrained Tokens - DPoP and mTLS]]).

## Key takeaways

- A native CLI is a public client: no secret, PKCE instead. A secret inside a distributed binary is not a secret.
- Loopback redirects must use an IP literal (`127.0.0.1` or `[::1]`), not `localhost`, and the authorization server matches the loopback redirect without its port, so the CLI can listen on any free port.
- The device flow exists for machines with no browser: the server issues a short `user_code` and a `verification_uri`, the user approves on another device, and the CLI polls the token endpoint honouring `interval` and `slow_down`.
- Hydra's `entropy_preset` sets the `user_code` shape: `medium` is 8 upper-case letters, `high` (default) is 8 unambiguous alphanumerics, `low` is 9 digits.
- Store tokens in the OS keyring when one is reachable, and in a `0600` file otherwise; never world-readable, and never in shell history or environment dumps.
- Offer revocation: RFC 7009 kills the refresh token (and its grant) at the server, and the CLI removes its local copy.

## Common misconceptions

- **"A CLI needs a client secret."** No. It is a public client; PKCE is what protects the token request (step 2).
- **"`localhost` and `127.0.0.1` are interchangeable for loopback redirects."** `localhost` depends on name resolution and can make a listener bind beyond the loopback interface; RFC 8252 section 8.3 says the IP literal is preferred, and Hydra's any-port loopback match works only for IP literals (step 1).
- **"The redirect port must match what was registered."** For loopback IP redirects the port is ignored; registering `http://127.0.0.1/callback` covers any runtime port (step 2).
- **"The device flow is just a worse code flow."** It is the only option when the device has no browser or no way to receive a redirect (TVs, SSH sessions, headless servers).
- **"Revoking the access token logs the user out."** Revoke the refresh token (the grant); the access token is short-lived and may still verify offline until it expires if it is a JWT ([[Lab 06 - Decoding and Validating Tokens]]).
- **"Tokens in a dotfile are fine if the directory is `0700`."** Make the file itself `0600` (or use the keyring); directory permissions alone are easy to get wrong.

## Self-check questions

1. Why is the CLI registered with `token_endpoint_auth_method: none`, and what takes the place of a client secret?
2. The CLI registered `http://127.0.0.1/callback` but logged in on `127.0.0.1:24175`. Why did Hydra accept that?
3. What is the exact shape of a `user_code` under `entropy_preset: medium`, and where in Hydra's source is that decided?
4. In the device flow, what does `authorization_pending` mean and what should the CLI do when it sees `slow_down`?
5. Which single revocation call kills the user's ability to get new tokens, and what proves it worked in the output?
6. Where should a CLI keep its tokens, and what is the fallback when the first choice is unavailable?

> [!success]- Answers
> 1. It is a public client, so it cannot keep a secret; PKCE (a per-request `code_verifier`/`code_challenge` pair) proves the token request came from the same client that started the flow.
> 2. RFC 8252 section 7.3: for a loopback IP redirect the server matches scheme, host and path and allows any port, because the CLI picks a free port at runtime. Hydra applied that rule.
> 3. Eight upper-case letters (A to Z), from `AlphaUpper`, decided in `driver/config/provider.go`, `userCodeEntropyPreset` (medium returns length 8 and the `AlphaUpper` set).
> 4. `authorization_pending` means the user has not yet approved the `user_code`, so keep polling at the given `interval`. On `slow_down`, increase the interval (the CLI adds 5 seconds) before polling again.
> 5. `POST /oauth2/revoke` with the refresh token; revoking it revokes the whole grant. The output shows the revoke returning `200` and a subsequent refresh grant returning `HTTP 400` (`invalid_grant`).
> 6. The OS keyring (Keychain, Credential Manager, Secret Service) when reachable; otherwise a `0600` file owned by the user. The output shows the file fallback with mode `-rw-------`.

## Exercises

1. Trace the `login-web` flow as a numbered list of HTTP messages, marking which carry the `code_challenge`, which carry the `code_verifier`, and which carry the `state`.
2. Make `login-web` reject a callback whose `state` does not match, and capture what the browser and terminal show. Explain which attack this stops.
3. Measure how long a `medium` `user_code` takes to brute-force at the rate limit you would set on the verification page, and compare with `low` (9 digits). Decide which preset you would ship.
4. Add an `examplectl status` command that reads the store, shows whether the access token is expired, and never prints the token itself. Explain what it should print instead.

## What changed in your mental model?

Before: a CLI logs in by asking for a username and password, or by pasting a long-lived token. After: a CLI is a first-class OAuth client that runs the same flows a web app does, adapted to a terminal. The two hard problems are getting the authorization code back to a process that has no public URL (a loopback listener, or the device flow's out-of-band approval) and proving the request is genuine without a secret (PKCE). The token is a short-lived credential kept in the OS keyring, refreshed silently, and revoked on logout, not a password typed every time. Once you see the CLI as a public client, `gh auth login`, `aws sso login` and `kubectl oidc-login` all read the same way.

## Can you explain this to a teammate?

A teammate asks: "How does `gh auth login` work without me pasting a token, and is it safe on a shared server?" In two minutes, using steps 2 and 3, explain the loopback-plus-PKCE flow for a machine with a browser, the device flow for a headless server, why there is no client secret, and where the token ends up (keyring or `0600` file) and how to revoke it.

## Red-team this design

> A team ships a CLI that logs in with a loopback redirect. To "keep it simple" it registers `http://localhost/callback`, listens on a fixed port 8080, skips PKCE because "the redirect is local anyway", and writes the access and refresh tokens to `~/.examplectl.json` with the default umask. Logout just deletes the file. The access tokens are JWTs with a 24-hour lifetime.

What can go wrong?

> [!success]- Discussion
> - **`localhost` instead of the IP literal:** the name depends on the machine's resolver and firewall setup and can lead to a listener on a non-loopback interface, where another network actor can reach it; Hydra's any-port loopback match also does not apply to it. Use `127.0.0.1`/`[::1]` (RFC 8252 section 8.3).
> - **Fixed port 8080:** a local attacker who binds 8080 first intercepts the redirect, and the port may be in use. Listen on port 0 and let the OS choose.
> - **No PKCE:** a public client without PKCE lets any party who captures the code (a malicious loopback listener, a logged URL) redeem it. PKCE is mandatory for public clients (OAuth 2.1, [[01 - OAuth 2.1 and the Consolidated Rules]]); make the server enforce it too (`oauth2.pkce.enforced_for_public_clients: true` in Hydra), since Hydra does not by default.
> - **Default umask on the token file:** the file may be world- or group-readable. Write `0600`, or use the OS keyring.
> - **Logout only deletes the file:** the refresh token is still valid at the server, so anyone who copied the file keeps minting tokens. Call RFC 7009 revoke on logout.
> - **24-hour JWT access tokens:** a copied token works for a day on any service that verifies it offline. Shorten the lifetime and prefer introspection or sender-constraining for sensitive APIs.

## Common interview and system-design question

*"How would you implement `login` for a command-line tool against an OAuth 2.0 server?"* A strong answer starts by naming the CLI a public client and reaching for PKCE instead of a secret. It gives two flows: a loopback redirect (bind `127.0.0.1` on an OS-chosen port, open the system browser, catch the code, exchange it with the verifier) for machines with a browser, and the device authorization grant (short `user_code`, `verification_uri`, poll with `interval`/`slow_down`) for headless machines. It stores tokens in the OS keyring with a `0600` file fallback, refreshes silently, and offers a `logout` that revokes the refresh token server-side and clears the local copy. Strong candidates mention `state` for redirect CSRF, why `localhost` is worse than the IP literal, rate-limiting the device verification page, and that the same pattern underlies `gh`, `aws sso` and `kubectl oidc-login` ([[07 - OAuth for Native Apps and CLIs]], [[07 - Device Authorization Flow]]).

## What to build next

Do [[Lab 18 - Workload Identity]], which moves from a human at a keyboard to a machine proving its own identity: Kubernetes ServiceAccount tokens and GitHub Actions OIDC tokens trusted by your own API. For sender-constrained tokens that survive theft, read [[04 - Sender-Constrained Tokens - DPoP and mTLS]] and [[Lab 19 - Sender-Constrained Tokens with DPoP]].

**Next:** [[Lab 18 - Workload Identity]]
