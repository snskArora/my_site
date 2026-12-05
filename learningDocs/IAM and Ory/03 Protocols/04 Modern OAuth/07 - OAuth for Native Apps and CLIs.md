#iam-ory #protocols #hydra

# OAuth for native apps and CLIs

> [!abstract] What you will learn
> - Why a mobile app, desktop app or command-line tool is a *public client* that cannot keep a secret, and what follows from that.
> - The three ways a native app gets the authorization response back (RFC 8252): app-claimed `https` URLs, private-use URI schemes and loopback redirects, and why the embedded web view is forbidden.
> - How a `gh auth login`-style CLI works: loopback redirect with PKCE when a browser is available, the device authorization grant when it is not, and the operating system's credential store for the tokens.
> - A captured run of a Go CLI against Ory Hydra v26.2.0: headless Chrome as the system browser, a random loopback port, PKCE, a device-flow login with polling, and a token file only the user can read.
> - What Hydra checks for native clients and what it does not (it accepts a scheme without a dot, and its default user codes are case-sensitive).
> - The threats that remain: other apps on the same device, phishing with device codes, and token theft from disk.

## The problem

A web application's backend can keep a client secret on a server. A native app cannot. Whatever is in the app binary or the CLI download, a user can extract. RFC 8252 §8.5: "Secrets that are statically included as part of an app distributed to multiple users should not be treated as confidential secrets, as one user may inspect their copy and learn the shared secret." Native apps are therefore **public clients** ([[02 - Roles, Clients and Client Authentication]]): the authorization server cannot be sure which software is asking.

They also face problems a web app does not have:

- **Where does the redirect go?** A web app has a URL. A desktop app or CLI has no public URL; a mobile app has no URL at all unless the operating system routes one to it.
- **Who shows the login page?** An app could draw the login form itself, or embed a web view. Both let the app see the user's password.
- **Where do tokens live?** On a laptop or phone that can be lost, backed up or shared.

[RFC 8252](https://www.rfc-editor.org/rfc/rfc8252) (OAuth 2.0 for Native Apps, October 2017, Best Current Practice) answers the first two; platform credential stores answer the third. OAuth 2.1 folds RFC 8252 in ([[01 - OAuth 2.1 and the Consolidated Rules]]).

## The rules from RFC 8252

### Use the system browser, never an embedded web view

"This best current practice requires that native apps MUST NOT use embedded user-agents to perform authorization requests" (§8.12). In a web view, "the host application can record every keystroke entered in the login form to capture usernames and passwords, automatically submit forms to bypass user consent, and copy session cookies" (§8.12). The external browser (or a platform "in-app browser tab" API that runs the real browser) also brings the user's existing session at the identity provider, so single sign-on works ([[01 - What SSO Really Means]]).

### Use the authorization code flow with PKCE

The app is public, so the code must be bound to the app instance that started the flow: PKCE with `S256` (§8.1, [[03 - Authorization Code Flow with PKCE]]). Without it, any other app that can receive the redirect can redeem the code.

### Receive the response in one of three ways (§7)

| Method | Example redirect URI | How the app receives it | Trade-offs |
|---|---|---|---|
| Claimed `https` URI (§7.2) | `https://app.example.com/oauth2redirect/example-provider` | The OS opens the app instead of the page for that URL (Android App Links, iOS Universal Links) | Best: "the identity of the destination app is guaranteed to the authorization server by the operating system", so apps "SHOULD use them over the other options where possible" |
| Private-use URI scheme (§7.1) | `com.example.app:/oauth2redirect/example-provider` | The OS launches the app registered for the scheme | Another app can register the same scheme; the scheme "MUST use a URI scheme based on a domain name under their control, expressed in reverse order"; "A scheme such as "myapp", however, would not meet this requirement" |
| Loopback interface (§7.3) | `http://127.0.0.1:51004/oauth2redirect/example-provider` | The app listens on a local port and the browser delivers the redirect to it | Desktop and CLI; the server "MUST allow any port to be specified at the time of the request for loopback IP redirect URIs" |

Loopback details (§8.3): use the IP literal, not `localhost` ("NOT RECOMMENDED"), listen on the loopback interface only, and "open the network port only when starting the authorization request and close it once the response is returned". Plain `http` is acceptable "as the HTTP request never leaves the device".

### What the authorization server must do (§8.4 to §8.6)

- Register native apps as public clients and require complete redirect URIs (loopback: everything except the port).
- Reject private-use schemes without a period: "any private-use URI scheme that doesn't contain a period character (".") SHOULD be rejected" (§8.4).
- Not treat an embedded secret as proof of identity (§8.5).
- Not auto-approve a repeat request just because the user approved that `client_id` before, "unless the identity of the client can be proven" (§8.6): another app can claim the same `client_id`.

## When there is no browser: the device authorization grant

A CLI on a server reached over SSH, a TV or a build container may have no browser at all. The device authorization grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628), covered in depth in [[07 - Device Authorization Flow]]) splits the flow across two devices: the CLI asks for a `device_code` and a short `user_code`, shows the code and a URL, and polls the token endpoint; the user opens the URL on a phone or laptop, enters or confirms the code, and logs in there.

Two device-flow risks matter for CLIs:

- **Remote phishing** (RFC 8628 §5.4): Mallory starts a device flow on her machine and sends Asha the URL and code. The server should tell the user they are authorizing a device and, especially with `verification_uri_complete` (where the code is already in the link), "display the code during the authorization flow and ask the user to verify that the same code is currently being displayed on the device".
- **Usable codes** (§6.1): the RFC suggests case-insensitive characters ("BCDFGHJKLMNPQRSTVWXZ") or digits, and uppercasing input before comparison, because users type codes on phones.

## How a `gh auth login`-style CLI works

GitHub's CLI is the familiar example. Its manual ([`gh auth login`](https://cli.github.com/manual/gh_auth_login), read 2026-11-29) says: "The default authentication mode is a web-based browser flow. After completion, an authentication token will be stored securely in the system credential store. If a credential store is not found or there is an issue using it gh will fallback to writing the token to a plain text file." Its `--clipboard` flag will "Copy one-time OAuth device code to clipboard", and `--insecure-storage` will "Save authentication credentials in plain text instead of credential store".

The general shape:

```mermaid
flowchart TD
    A["examplectl login"] --> B{"Can I open a browser on this machine?"}
    B -->|"yes"| C["Listen on 127.0.0.1 random port, PKCE + state"]
    C --> D["Open system browser at /authorize"]
    D --> E["Receive code on loopback, close listener"]
    E --> F["POST /token with code_verifier"]
    B -->|"no (SSH, container)"| G["POST /device/auth, show user_code and URL"]
    G --> H["Poll /token every interval seconds"]
    F --> I{"OS credential store available?"}
    H --> I
    I -->|"yes"| J["Keychain, Credential Manager or Secret Service"]
    I -->|"no"| K["File readable only by the user (0600)"]
```

Token storage options by platform:

| Platform | Credential store |
|---|---|
| macOS, iOS | Keychain: "Securely store small chunks of data on behalf of the user" ([Apple Keychain services](https://developer.apple.com/documentation/security/keychain-services)) |
| Android | Android Keystore for keys; tokens encrypted with a Keystore key |
| Windows | Credential Manager |
| Linux desktop | Secret Service over D-Bus (GNOME Keyring, KWallet) |
| Headless Linux, CI | No store: a file with mode `0600` in the user's config directory, or an environment variable injected for that job only |

Never put tokens in shell history, command-line arguments (visible in process listings) or environment variables that every child process inherits ([[10 - Tokens vs Sessions]]).

## What each party trusts

| Party | Trusts | Cannot trust |
|---|---|---|
| Authorization server | The redirect URI's delivery mechanism (strongest for claimed `https`), PKCE to bind the code | The `client_id` as proof of which software is asking |
| CLI or app | The system browser to show the real login page; the loopback port it opened | That no other local process is listening or watching |
| User | The browser's address bar and the code shown on their own device | A link with a code that someone else sent them |
| Operating system | Its own app-to-URL associations and credential store | Apps that registered someone else's private-use scheme |

## Seeing it: a Go CLI against Hydra

The demo in `demos/03-protocols/04-07-native-cli/` builds `examplectl`, a small Go CLI, and a separate login, consent and device-verification app for Hydra v26.2.0. Headless Google Chrome 148 with a throwaway profile plays the system browser: the CLI starts it through the `BROWSER` environment variable, as many real CLIs do.

1. **Setup** registers `examplectl` as a public client (`token_endpoint_auth_method: none`, redirect `http://127.0.0.1/callback`, grants `authorization_code`, `refresh_token` and `urn:ietf:params:oauth:grant-type:device_code`), then tries three native redirect URIs.
2. **`login-web`** listens on a random loopback port, builds an authorization request with PKCE and `state`, opens the browser, receives the code, closes the listener and redeems the code.
3. **`login-device`** runs the device grant and polls; `run.sh` waits six seconds, then opens `verification_uri_complete` in the browser, where the verification page confirms the code with Hydra and the login and consent pages follow.
4. The token file's permissions are listed.

The loopback part of the CLI (`main.go`):

```go
// Real CLIs listen on port 0 and let the OS choose; this demo stays inside its assigned port range.
var ln net.Listener
var err error
for range 20 {
	if ln, err = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", 20580+rand.IntN(20))); err == nil {
		break
	}
}
if err != nil {
	log.Fatal(err)
}
redirect := fmt.Sprintf("http://%s/callback", ln.Addr())
verifier, challenge := pkce()
state := randStr(16)
authURL := issuer + "/oauth2/auth?" + url.Values{"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {redirect},
	"scope": {"openid offline_access repo:read"}, "state": {state}, "code_challenge": {challenge}, "code_challenge_method": {"S256"}}.Encode()
...
srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	switch {
	case r.URL.Path != "/callback":
		http.NotFound(w, r)
		return
	case q.Get("state") != state:
		http.Error(w, "state mismatch", 400)
		done <- result{err: "state mismatch"}
		return
	...
	}
	fmt.Fprint(w, "<p>examplectl is now signed in. You can close this window.</p>")
	done <- result{code: q.Get("code")}
})}
go srv.Serve(ln)
cmd := exec.Command(os.Getenv("BROWSER"), authURL)
```

After the callback, the CLI shuts the listener down and sends the token request with `client_id`, `code`, `code_verifier` and `redirect_uri`, and no secret. The device part polls at the server's `interval` and backs off by five seconds on `slow_down`, as RFC 8628 §3.5 requires. Token storage:

```go
// store writes tokens to a file only the user can read. A real CLI tries the OS
// credential store first (Keychain, Credential Manager, Secret Service) and falls back to this.
func store(tok map[string]any) {
	dir := configDir()
	os.MkdirAll(dir, 0o700)
	path := filepath.Join(dir, "hosts.json")
	...
	if err := os.WriteFile(path, b, 0o600); err != nil {
		log.Fatal(err)
	}
}
```

The demo machine has no Secret Service client, so the CLI uses the file fallback, which is what `gh` does in the same situation; [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] adds the keychain.

`browser.sh` and `run.sh`:

```bash
#!/usr/bin/env bash
# Stands in for the system browser: headless Chrome with a throwaway profile.
exec google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$CHROME_PROFILE" \
  --virtual-time-budget=4000 --dump-dom "$1" > /dev/null 2>&1
```

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
go build -o examplectl . || exit 1
WORK=$(mktemp -d -p "$PWD")
export BROWSER="$PWD/browser.sh" CHROME_PROFILE="$WORK/chrome" EXAMPLECTL_CONFIG_DIR="$WORK/config"
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > hydra.log 2>&1 &
HPID=$!
until curl -sf http://127.0.0.1:20560/health/ready > /dev/null; do sleep 0.2; done
./examplectl idp > idp.log 2>&1 &
IPID=$!
echo "######## Hydra $($HYDRA version | sed -n 's/^Version: *//p'), $(google-chrome --version)"
echo "== 1. Registering the CLI and checking native redirect URIs"
./examplectl setup
echo
echo "== 2. examplectl login --web (loopback redirect + PKCE, system browser)"
./examplectl login-web
echo "-- what the login page saw:"; cat idp.log; N=$(wc -l < idp.log)
echo
echo "== 3. examplectl login --device (device authorization grant, browser on another device)"
./examplectl login-device > device.out 2>&1 &
CPID=$!
until grep -q VERIFICATION_URI_COMPLETE device.out; do sleep 0.2; done
sleep 6
"$BROWSER" "$(sed -n 's/^VERIFICATION_URI_COMPLETE=//p' device.out)"
wait $CPID
grep -v VERIFICATION_URI_COMPLETE device.out
echo "-- what the device and login pages saw:"; tail -n +$((N+1)) idp.log
echo
echo "== 4. The token file"
ls -l "$EXAMPLECTL_CONFIG_DIR" | tail -n +2 | awk '{print $1, $NF}'
kill $IPID $HPID; wait $IPID $HPID 2>/dev/null
rm -rf "$WORK" examplectl device.out idp.log
```

Output (Ory Hydra v26.2.0, Google Chrome 148.0.7778.178 headless, Go 1.27.4, captured 2026-11-29; two runs differed only in the random port, codes, tokens, user code and an `expires_in` of 3599 versus 3600):

```text
######## Hydra v26.2.0, Google Chrome 148.0.7778.178 
== 1. Registering the CLI and checking native redirect URIs
registered public client "examplectl": HTTP 201, token_endpoint_auth_method=none, client_secret present: false
registering redirect URI com.example.cli:/oauth2redirect    -> HTTP 201
registering redirect URI myapp:/callback                    -> HTTP 201
registering redirect URI http://[::1]/callback              -> HTTP 201

== 2. examplectl login --web (loopback redirect + PKCE, system browser)
examplectl: listening on 127.0.0.1:20587 (loopback only)
examplectl: opening the system browser at http://127.0.0.1:20560/oauth2/auth?client_id=examplectl&redirect_uri=http://127.0.0.1:20587/callback&state=...&code_challenge=...
examplectl: callback received on the loopback listener, state matches, code=ory_ac__dgv6a-KU_JUldck4...z8QaQb1g; listener closed
examplectl: token response: token_type=bearer expires_in=3600 scope="openid offline_access repo:read" access_token=ory_at_6lE1PUD-Xh7HGkw5J...q3-wx-Ic refresh_token present: true id_token present: true
examplectl: tokens saved to $EXAMPLECTL_CONFIG_DIR/hosts.json (mode -rw-------)
-- what the login page saw:
[login page] Asha signs in for client examplectl

== 3. examplectl login --device (device authorization grant, browser on another device)
examplectl: device authorization response: user_code=sEQhhep6 verification_uri=http://127.0.0.1:20560/oauth2/device/verify expires_in=600 interval=5 device_code=ory_dc_by-uBazRRIDm_2XZc...oMb733V0

  ! First copy your one-time code: sEQhhep6
  Then open http://127.0.0.1:20560/oauth2/device/verify in a browser on any device.

examplectl: t= 5s poll -> HTTP 400 authorization_pending
examplectl: t=10s poll -> HTTP 200, tokens issued
examplectl: token response: token_type=bearer expires_in=3599 scope="openid offline_access repo:read" access_token=ory_at_CCXMHTIO-alzwyFW2...w2V0kMwY refresh_token present: true id_token present: true
examplectl: tokens saved to $EXAMPLECTL_CONFIG_DIR/hosts.json (mode -rw-------)
-- what the device and login pages saw:
[device page] device_challenge=pMj19d3j... user_code=sEQhhep6: Asha confirms the code
[login page] Asha signs in for client examplectl
[device page] done: Asha may close the browser

== 4. The token file
-rw------- hosts.json
```

### Reading the output

- **The client has no secret** (`client_secret present: false`, auth method `none`). Everything that protects the code is PKCE and the redirect.
- **Hydra accepted `myapp:/callback`.** RFC 8252 §8.4 says a private-use scheme without a period SHOULD be rejected; Hydra v26.2.0 registers it. The reverse-domain rule is yours to enforce at registration. The IPv6 loopback `http://[::1]/callback` was accepted, and Hydra's loopback port exception covers it (`fosite/authorize_helper.go` `isLoopbackAddress` uses `net.ParseIP(host).IsLoopback()`).
- **Loopback login: a port Hydra had never seen.** The client was registered as `http://127.0.0.1/callback`; the CLI used port 20587 (20599 in the second run) and Hydra accepted it. The listener was bound to `127.0.0.1` only and closed right after the callback. Real Chrome followed Hydra's redirect to the loopback address and the CLI checked `state` before using the code.
- **The token response includes a refresh token** (`offline_access`). For a public client that refresh token must be rotated or sender-constrained (RFC 9700 §2.2.2); Hydra rotates it ([[01 - OAuth 2.1 and the Consolidated Rules]]).
- **Device flow:** the CLI got an 8-character user code, a 600-second lifetime and a 5-second polling interval. The first poll at 5 seconds was `authorization_pending` (the "phone" opened the link at about 6 seconds); the poll at 10 seconds returned tokens. The verification page received `user_code` already filled in from `verification_uri_complete`, so a real page must show it and ask the user to confirm it matches the terminal, as RFC 8628 §5.4 recommends against remote phishing.
- **The user code is mixed-case** (`sEQhhep6`, `UjeT6AgW` in the second run). Hydra's default preset `high` uses 8 characters from a mixed-case alphabet without look-alike characters (`driver/config/provider.go` `userCodeEntropyPreset`, `oryx/randx` `AlphaNumNoAmbiguous`), which is case-sensitive and harder to type on a phone than RFC 8628 §6.1's suggestion. `oauth2.device_authorization.user_code.entropy_preset: medium` switches to 8 upper-case letters, and `length` plus `character_set` allow a custom alphabet.
- **The token file has mode `0600`** (`-rw-------`), readable only by the user, inside a directory created with `0700`.

## How it looks in Ory

| Native-app rule | Hydra v26.2.0 |
|---|---|
| Public clients | `token_endpoint_auth_method: none`; such clients get no secret |
| PKCE | Optional by default; set `oauth2.pkce.enforced: true` or `enforced_for_public_clients: true` |
| Loopback port flexibility | Yes, for IPv4 and IPv6 loopback IP literals, not for `localhost` |
| Reverse-domain private-use schemes | Not enforced (`myapp:/callback` accepted) |
| Embedded web view detection | None; a policy for your login UI |
| Auto-approval for repeat requests (§8.6) | For public clients Hydra never reuses remembered consent when the redirect is a private-use scheme, and never for device flows; it does allow reuse for public clients with `https` or loopback `http` redirects (`consent/strategy_default.go`) |
| Device flow | Supported (`/oauth2/device/auth`, `/oauth2/device/verify`, admin `PUT /admin/oauth2/auth/requests/device/accept`); you supply the verification page via `urls.device.verification` |
| User code format | Configurable under `oauth2.device_authorization.user_code` |

The loopback consent rule deserves a note: a loopback redirect does not prove which program is listening, so RFC 8252 §8.6 would treat it like any unproven client. If your consent app auto-accepts for remembered clients, consider never doing so for public clients.

When Kratos provides the login UI ([[09 - Hydra and Kratos Together]]), the native app still goes through Hydra with the system browser; Kratos's own API flows for native apps ([[05 - Sessions, Cookies and Tokens in Kratos]]) are for first-party apps that render their own login screens, which RFC 8252 discourages for third-party apps.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `redirect_uri` mismatch only on some machines | Registered with `localhost` or a fixed port; register `http://127.0.0.1/callback` |
| Login works in the browser but the CLI never gets the code | Listener bound to the wrong interface, or the browser runs on another machine (SSH session); use the device flow there |
| A different app on the phone receives the code | Two apps registered the same private-use scheme; use claimed `https` redirects, and PKCE so the stolen code is useless |
| Users fail to type the device code | Mixed-case codes; switch the preset or character set |
| `slow_down` errors from the token endpoint | CLI polls faster than `interval` |
| Tokens readable by other users | File created with default permissions; use `0600` and a `0700` directory, or the OS credential store |
| Login form "remembers" passwords inside the app | Embedded web view; switch to the system browser or in-app browser tab APIs |

## Debugging

- **Print the exact authorization URL** the app builds (minus the challenge) and compare `redirect_uri` with the registered list (`GET /admin/clients/examplectl`).
- **Check the listener:** `ss -ltnp | grep <port>` while the browser is open shows whether the CLI listens on `127.0.0.1` only.
- **Watch the device flow from the server side:** Hydra's login and consent requests show which client asked and, for device flows, the device challenge.
- **Inspect storage:** `ls -l` on the token file, or the credential store's own tool (`security find-generic-password` on macOS).

## When to use which

| Situation | Choice |
|---|---|
| Mobile app | Claimed `https` redirect (App Links, Universal Links), PKCE, system browser or in-app browser tab, tokens encrypted with a Keystore or Keychain key |
| Desktop app or CLI with a local browser | Loopback redirect to `127.0.0.1` on a random port, PKCE, OS credential store |
| CLI over SSH, in a container, on a TV | Device authorization grant |
| CI job | No user login at all: workload identity or client credentials ([[03 - CI and CD Workload Identity Federation]]) |
| App must keep long sessions | Rotated refresh tokens, ideally sender-constrained with DPoP ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]) |
| Third-party app wants the user's password | Never; that is the password grant, removed in OAuth 2.1 |

## Key takeaways

- Native apps and CLIs are public clients: no secret survives distribution, so PKCE and the redirect carry the security.
- Use the system browser, never an embedded web view (RFC 8252 §8.12).
- Prefer claimed `https` redirects on mobile, loopback IP redirects on desktop and CLIs, and private-use schemes only in reverse-domain form.
- Without a browser, use the device flow, and design its pages against remote phishing.
- Store tokens in the OS credential store, falling back to a `0600` file, never in history, arguments or inherited environment variables.
- Hydra v26.2.0 implements loopback port flexibility and the device flow, but accepts dot-less schemes and issues case-sensitive user codes by default.

## Common misconceptions

- **"An obfuscated secret in the app makes it a confidential client."** RFC 8252 §8.5: such a secret must not be accepted as proof of identity.
- **"An embedded web view is fine for our own app."** It still trains users to type passwords into app-drawn screens and breaks SSO; RFC 8252 says MUST NOT.
- **"`localhost` and `127.0.0.1` are interchangeable."** Hydra applies the port exception only to IP literals, and `localhost` can resolve unexpectedly.
- **"The device flow is safe because the user logs in on their own phone."** That is exactly what remote phishing exploits; the code must be confirmed against the device in the user's hands.
- **"A file in the home directory is private."** Only with the right permissions, and backups and sync tools may still copy it.

## Self-check questions

1. Why must a native app be registered as a public client, and which RFC 8252 section says so?
2. Rank the three redirect methods of RFC 8252 by how strongly they identify the receiving app, and give one reason for each.
3. In the demo, why did Hydra accept a port the client never registered?
4. What did Hydra do with `myapp:/callback`, and what does RFC 8252 say it should do?
5. Describe the remote-phishing attack on the device flow and the mitigation RFC 8628 recommends.
6. What should a CLI do when no OS credential store is available?

> [!success]- Answers
> 1. Anything shipped in the app can be extracted, so a static secret proves nothing. RFC 8252 §8.4 requires native apps to be registered as public clients; §8.5 says embedded secrets must not be treated as proof of identity.
> 2. Claimed `https` (the OS guarantees which app owns the URL), loopback (only local processes can listen, but any local process could), private-use scheme (any app can register any scheme; reverse-domain naming helps only in disputes).
> 3. The registered URI was a loopback IP literal (`http://127.0.0.1/callback`). RFC 8252 §7.3 requires servers to allow any port for loopback IP redirects, and Hydra matches loopback URIs ignoring the port.
> 4. It registered it (HTTP 201). RFC 8252 §8.4: private-use schemes without a period SHOULD be rejected.
> 5. Mallory starts a device flow on her machine and sends Asha the link and code; Asha logs in and authorizes Mallory's device. The server should say clearly that a device is being authorized, show device information, and, with `verification_uri_complete`, display the code and ask the user to confirm it matches the one on their device (RFC 8628 §5.4).
> 6. Write the tokens to a file readable only by the user (mode `0600`, in a `0700` directory), and say so; never into shell history, arguments or inherited environment variables.

## Exercises

1. Change `examplectl login-web` to listen on port 0 and register `http://[::1]/callback` as well; make it try IPv6 first and fall back to IPv4, as RFC 8252 §7.3 recommends.
2. Make the demo's device page show the user code and require a click to confirm before calling the accept endpoint. What does the CLI see while the page waits?
3. Set `oauth2.device_authorization.user_code.entropy_preset: medium` and rerun. Then make the verification page uppercase the user's input and strip dashes before accepting it.
4. Add a refresh command to `examplectl` that rotates the refresh token and rewrites the file atomically (write to a temporary file, then rename). What happens if the process dies between the token response and the write?
5. Do [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]], which stores tokens in the OS keychain.

## What changed in your mental model?

Before: a native app is a web client that happens to run on a device. After: it is a public client whose identity the server cannot verify, so security comes from PKCE, from how the operating system delivers the redirect, and from where the tokens are stored. A good CLI picks loopback or device flow depending on whether a browser is at hand, closes its port immediately, and prefers the OS credential store, exactly as `gh` documents.

## Can you explain this to a teammate?

A teammate wants the new CLI to ask for the user's username and password and exchange them for a token "so it works over SSH". Explain in two minutes why that is the removed password grant, what the device flow does instead, and how the CLI should store the result.

## Red-team this design

> A desktop app embeds a web view for login, registers the redirect `myapp://callback`, and ships a client secret in its binary. The authorization server auto-approves consent for the app's `client_id` after the first time. The companion CLI registers `http://localhost:8080/callback` and listens on `0.0.0.0:8080`. Both store tokens in `~/.config/myapp/token` with default permissions, and the CLI also prints the access token so users can paste it into scripts.

What can go wrong?

> [!success]- Discussion
> - **Embedded web view:** the app can read passwords and cookies; RFC 8252 §8.12 forbids it. Use the system browser.
> - **`myapp://` scheme:** not reverse-domain, so collisions are likely; another app can register it and receive codes. Use a claimed `https` URI or `com.example.myapp:/callback`, and PKCE.
> - **Shipped client secret:** extractable; the server must treat the app as public anyway.
> - **Auto-approval by `client_id`:** an impersonating app with the same `client_id` gets consent silently (§8.6).
> - **`localhost:8080` on `0.0.0.0`:** fixed port collisions, and the listener is reachable from the network; use `127.0.0.1` with a random port, bound to loopback only, closed after the redirect.
> - **Default file permissions and printed tokens:** other users and shell history get the token. Use the credential store or a `0600` file, and offer a command that injects the token into one subprocess instead of printing it.

## Common interview and system-design question

*"How does `gh auth login` log you in without ever seeing your password?"* A strong answer explains that the CLI is a public client; that it opens the system browser (or uses the device flow, showing a one-time code) so the password is typed only at the identity provider; that the code is bound to the CLI with PKCE and delivered to a loopback listener on a random port (or obtained by polling in the device flow); that tokens go into the OS credential store with a plain-file fallback; and that RFC 8252 forbids embedded web views. Strong candidates cover device-flow phishing, reverse-domain schemes and claimed `https` links on mobile, and refresh-token rotation or DPoP for long-lived CLI sessions.

## What to build next

Do [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]. Then the protocols module moves to the older federation standard that enterprises still run everywhere: SAML 2.0.

**Next:** [[01 - Why Enterprises Still Use SAML]]
