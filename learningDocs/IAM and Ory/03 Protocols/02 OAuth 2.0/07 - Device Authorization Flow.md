#iam-ory #protocols #hydra

# Device authorization flow

> [!abstract] What you will learn
> - Why a TV, a printer or a command-line tool cannot use the authorization code flow, and how the device authorization grant (RFC 8628) splits one login across two devices.
> - Every message: the device authorization request, the `device_code` and `user_code`, the verification URI, polling, and the four polling errors (`authorization_pending`, `slow_down`, `access_denied`, `expired_token`).
> - What each party trusts, and why the whole security of the flow rests on a short code a human reads off a screen.
> - The attacks specific to this grant: user code guessing, remote phishing with a code the attacker started, and session spying, the last one reproduced live.
> - How Ory Hydra v26.2.0 implements the grant, including five behaviours that differ from what RFC 8628 suggests, all captured from a real run.
> - When to choose the device grant, and when a loopback redirect with PKCE is the better choice for a CLI.

## The problem

Every OAuth flow you have seen so far ends with the authorization server redirecting a browser back to the client ([[03 - Authorization Code Flow with PKCE]]). That needs two things on the device that runs the client: a browser the user can type a password into, and a way to receive the redirect.

Plenty of clients have neither. A smart TV has a remote control with arrow keys. A printer has a two-line display. A CLI running over SSH on a server has no browser at all, and the server cannot receive a redirect from Asha's laptop. Typing a password into the TV with arrow keys is miserable; asking the CLI for Asha's password puts her password into a program that should never see it, the password anti-pattern from [[01 - The Problem OAuth Solves]].

The device authorization grant, defined in RFC 8628 (August 2019, "OAuth 2.0 Device Authorization Grant"), solves this by splitting the login across two devices. The limited device shows a short code and a URL. The user opens the URL on a phone or laptop that does have a good browser, types the code, logs in and approves. Meanwhile the limited device asks the authorization server, again and again, whether the user has finished. The RFC's introduction names the target devices: "smart TVs, media consoles, picture frames, and printers, which lack an easy input method or a suitable browser" ([RFC 8628 §1](https://www.rfc-editor.org/rfc/rfc8628#section-1)).

It lists four operating requirements: the device is online, it can make outbound HTTPS requests, it can display or otherwise communicate a URI and a code, and "The user has a secondary device (e.g., personal computer or smartphone) from which they can process the request" ([RFC 8628 §1](https://www.rfc-editor.org/rfc/rfc8628#section-1)). Note what is missing: the device never receives an incoming request. It only polls.

## The mental model

Think of the code on the screen as a **claim ticket**. The TV takes a ticket from the authorization server and shows its number. Asha walks to the counter (the verification page on her phone), shows who she is, quotes the ticket number and says "yes, give that one access". The TV keeps asking the counter "is my ticket ready?" until it is.

The ticket number is the only thing that links Asha's approval to that particular TV. Whoever quotes the number first, from wherever, decides whose account the TV gets. Every attack on this flow is a way of getting the wrong person to quote the number.

## Actors and what each trusts

| Actor | Role | Trusts |
|---|---|---|
| Device client (TV app, CLI) | Public client in almost every case; starts the flow, shows the code, polls | That the authorization server it polls is the real one (it chose that server at build time) |
| Asha on her phone | Resource owner on a secondary device; logs in and approves | That the code she types is the one on *her* device, and that the page is the real authorization server |
| Authorization server (`auth.example.com`, Hydra here) | Issues `device_code` and `user_code`, runs the verification page, login and consent, answers polls | That the person who entered the `user_code` is the one in front of the device. **It cannot check this**; it can only make it more likely |
| Resource server | Accepts the access token later | The authorization server's token, as in every OAuth flow |

> [!info] Standard versus implementation
> RFC 8628 says the client authentication rules of the token endpoint apply to the device endpoint, and adds that device clients "should be treated as public clients" unless extra measures are taken, because "users in possession of the device can reverse-engineer it and extract the credentials" ([RFC 8628 §5.6](https://www.rfc-editor.org/rfc/rfc8628#section-5.6)). A client secret baked into a TV firmware image or a CLI binary is not a secret ([[02 - Roles, Clients and Client Authentication]]).

## The messages

```mermaid
sequenceDiagram
    autonumber
    participant D as "TV or CLI (device client)"
    participant AS as "auth.example.com"
    participant P as "Asha's phone browser"
    D->>AS: POST /oauth2/device/auth client_id, scope
    AS-->>D: 200 device_code, user_code, verification_uri, expires_in, interval
    Note over D: Shows "visit auth.example.com/device and enter fDe6-azVU"
    loop every interval seconds
        D->>AS: POST /oauth2/token grant_type=device_code, device_code
        AS-->>D: 400 authorization_pending
    end
    P->>AS: GET verification_uri
    AS-->>P: page asking for the user code
    P->>AS: user_code, then login, then consent
    AS-->>P: "Done, return to your device"
    D->>AS: POST /oauth2/token grant_type=device_code, device_code
    AS-->>D: 200 access_token, refresh_token, id_token
```

### 1. Device authorization request

The device sends a form-encoded `POST` to a new endpoint, the **device authorization endpoint**, which is separate from the browser-facing authorization endpoint. It carries `client_id` (for public clients) and an optional `scope` ([RFC 8628 §3.1](https://www.rfc-editor.org/rfc/rfc8628#section-3.1)). Illustrative request, with the demo's client and scopes:

```http
POST /oauth2/device/auth HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded

client_id=tv-app&scope=openid%20offline_access%20videos%3Awatch
```

The RFC asks clients to be polite with this endpoint: because polling loads the token endpoint, "the client SHOULD only commence a device authorization request when prompted by the user and not automatically, such as when the app starts" ([RFC 8628 §3.1](https://www.rfc-editor.org/rfc/rfc8628#section-3.1)).

### 2. Device authorization response

The response is JSON with `Cache-Control: no-store` in the RFC's example, and six parameters ([RFC 8628 §3.2](https://www.rfc-editor.org/rfc/rfc8628#section-3.2)):

| Parameter | Required | Meaning |
|---|---|---|
| `device_code` | Yes | The secret the device polls with. Never shown to the user |
| `user_code` | Yes | The short code the user types |
| `verification_uri` | Yes | Where the user goes. "The URI should be short and easy to remember" |
| `verification_uri_complete` | No | The same URI with the user code embedded, for QR codes or NFC |
| `expires_in` | Yes | Lifetime of both codes, in seconds |
| `interval` | No | Minimum seconds between polls. "If no value is provided, clients MUST use 5 as the default" |

The two codes have opposite design goals. The `device_code` is never typed, so it should be long: "a very high entropy code SHOULD be used" ([RFC 8628 §5.2](https://www.rfc-editor.org/rfc/rfc8628#section-5.2)). The `user_code` is typed on a phone keyboard, so it is short, and its security comes from a short lifetime and rate limiting rather than from length.

### 3. User interaction

The device tells the user where to go and what to type. The RFC requires a specific shape for the authorization server's side: it "MUST implement a user-interaction sequence that starts with the user navigating to `verification_uri` and continues with them supplying the `user_code` at some stage during the interaction"; everything else, including sign-up and extra verification steps, is up to the server ([RFC 8628 §3.3](https://www.rfc-editor.org/rfc/rfc8628#section-3.3)).

With `verification_uri_complete`, the user scans a QR code and does not type the code at all. The RFC then says the server "SHOULD display the `user_code` to the user and ask them to verify that it matches the `user_code` being displayed on the device", because the user no longer proves by typing that they can see the device ([RFC 8628 §3.3.1](https://www.rfc-editor.org/rfc/rfc8628#section-3.3.1)).

### 4. Polling the token endpoint

While Asha is busy on her phone, the device polls the ordinary token endpoint with an extension grant type ([RFC 8628 §3.4](https://www.rfc-editor.org/rfc/rfc8628#section-3.4)). Illustrative request, with a device code prefix from the captured run below:

```http
POST /oauth2/token HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code
&device_code=ory_dc_7SELc9QeQkQ8IRej...
&client_id=tv-app
```

### 5. The polling responses

Until the user finishes, the token endpoint answers with an OAuth error ([RFC 8628 §3.5](https://www.rfc-editor.org/rfc/rfc8628#section-3.5)):

| Error | Meaning | What the device must do |
|---|---|---|
| `authorization_pending` | The user has not finished yet | Wait at least `interval` seconds, poll again |
| `slow_down` | Still pending, and you are polling too fast | Add 5 seconds to the interval "for this and all subsequent requests" |
| `access_denied` | The user said no | Stop polling, tell the user |
| `expired_token` | The `device_code` expired | Stop; start a new flow only when the user asks |

Any other error means stop: "If the client receives an error response with any other error code, it MUST stop polling" ([RFC 8628 §3.5](https://www.rfc-editor.org/rfc/rfc8628#section-3.5)). On network timeouts the client "MUST unilaterally reduce their polling frequency", with exponential backoff recommended. Once the user approves, the next poll returns a normal token response ([[05 - Refresh Tokens and Rotation]] covers what to do with the refresh token).

> [!warning] Trap
> A client that treats every 400 from the token endpoint as "keep polling" will poll forever after a typo in its configuration, an `invalid_client`, or a revoked registration. Only `authorization_pending` and `slow_down` mean continue.

## Seeing it: the device grant against Hydra

The demo in `demos/03-protocols/02-07-device-flow/` runs Ory Hydra v26.2.0 with an in-memory database, and a small Go program (`ui/main.go`, standard library only) that plays `auth.example.com`'s user-facing pages: the device verification page, the login page and the consent page. `run.sh` plays two roles with curl: the TV (`tv-app`, a public client) and Asha's phone browser, with a cookie jar. Users are `asha` and `mallory` with fixed toy passwords.

`hydra.yml`:

```yaml
dsn: memory
serve:
  public:
    host: 127.0.0.1
    port: 20300
  admin:
    host: 127.0.0.1
    port: 20301
urls:
  self:
    issuer: http://127.0.0.1:20300
  login: http://127.0.0.1:20302/login
  consent: http://127.0.0.1:20302/consent
  device:
    verification: http://127.0.0.1:20302/device
    success: http://127.0.0.1:20302/done
secrets:
  system:
    - this-is-a-local-demo-secret-change-me
log:
  level: warn
```

The client registration, sent to Hydra's admin API by `run.sh`:

```json
{"client_id": "tv-app", "client_name": "Living-room TV",
 "grant_types": ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
 "scope": "openid offline_access videos:watch", "token_endpoint_auth_method": "none"}
```

The part of the UI that handles the typed code is the only device-specific piece. It forwards the code to Hydra's admin API and follows the redirect Hydra returns:

```go
func device(w http.ResponseWriter, r *http.Request) {
	ch := r.FormValue("device_challenge")
	if r.Method == http.MethodGet {
		page(w, `<h1>Connect a device</h1><p>Enter the code shown on your TV or terminal.</p><form method="post" action="/device">`+
			hidden("device_challenge", ch)+`<input name="user_code" value="`+html.EscapeString(r.FormValue("user_code"))+`"><button>Continue</button></form>`)
		return
	}
	code := r.FormValue("user_code")
	res, st := call("PUT", "/admin/oauth2/auth/requests/device/accept?device_challenge="+url.QueryEscape(ch),
		map[string]string{"user_code": code})
	if st != http.StatusOK {
		logger.Printf("device code %q rejected by Hydra: HTTP %d %v", code, st, res["error_description"])
		w.WriteHeader(http.StatusBadRequest)
		page(w, `<p class="error">That code is not valid or has expired.</p>`)
		return
	}
	logger.Printf("device code %q accepted by Hydra, continuing to login", code)
	redirect(w, r, res)
}
```

> [!warning] Toy code
> The UI has two hard-coded users, no CSRF tokens on its own forms, no rate limiting on code entry, and runs over plain HTTP on `127.0.0.1`. A real verification page needs all of those; the rate limit is the most important one, as the Hydra section explains.

The TV side of `run.sh` is two curl calls:

```bash
device_auth() {
  curl -s -X POST $PUB/oauth2/device/auth -d client_id=tv-app -d 'scope=openid offline_access videos:watch' > "$WORK/dev.json"
  DC=$(jq -r .device_code "$WORK/dev.json"); UC=$(jq -r .user_code "$WORK/dev.json")
}
poll() {
  curl -s -w ' HTTP %{http_code}' -X POST $PUB/oauth2/token \
    -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d client_id=tv-app -d "device_code=$1"
}
```

The phone side (`phone user password code allow|deny`) opens `/oauth2/device/verify`, posts the code to the UI, follows Hydra's redirects through login and consent, and prints one line per hop. Run it with `./run.sh` (it builds the UI, starts Hydra twice with different configurations, and cleans up).

Output (Ory Hydra v26.2.0, Go 1.27.4, curl 8.14.1, captured 2026-11-29). Two consecutive runs produced identical output apart from the random codes and tokens, and `expires_in` values that differ by one second (599 or 600, 3599 or 3600):

```text
Version:    v26.2.0
== 1. Discovery: what Hydra advertises for the device grant
{"device_authorization_endpoint":"http://127.0.0.1:20300/oauth2/device/auth","grant_types_supported":["authorization_code","implicit","client_credentials","refresh_token","urn:ietf:params:oauth:grant-type:device_code"]}
== 2. The TV asks for a device code (no browser involved)
HTTP/1.1 200 OK
Cache-Control: no-store
{
  "Header": null,
  "device_code": "ory_dc_7SELc9QeQkQ8IRejUlpMvoHX85-DyGRdTz2-aS8U4Ds.IP1FMLH3UcMzl-X6K5Y0CVzeU00NpgnYj7GF2U2_3H0",
  "user_code": "fDe6azVU",
  "verification_uri": "http://127.0.0.1:20300/oauth2/device/verify",
  "verification_uri_complete": "http://127.0.0.1:20300/oauth2/device/verify?user_code=fDe6azVU",
  "expires_in": 599,
  "interval": 5
}
== 3. The TV polls three times back to back, ignoring interval=5
  poll 1: {"error":"authorization_pending","error_description":"The authorization request is still pending as the end user hasn't yet completed the user-interaction steps."} HTTP 400
  poll 2: {"error":"authorization_pending","error_description":"The authorization request is still pending as the end user hasn't yet completed the user-interaction steps."} HTTP 400
  poll 3: {"error":"authorization_pending","error_description":"The authorization request is still pending as the end user hasn't yet completed the user-interaction steps."} HTTP 400
== 4. Asha opens the verification URI on her phone; first she types the code in lower case
  GET /oauth2/device/verify -> 302 http://127.0.0.1:20302/device?device_challenge=...
  POST /device user_code=fde6azvu -> 400 
== 5. She types it exactly as shown, signs in and allows
  GET /oauth2/device/verify -> 302 http://127.0.0.1:20302/device?device_challenge=...
  POST /device user_code=fDe6azVU -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?device_verifier=... -> 302 http://127.0.0.1:20302/login
  POST /login username=asha -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?login_verifier=... -> 302 http://127.0.0.1:20302/consent
  consent screen says:  auth.example.com Allow Living-room TV? Signed in as asha. A device is asking for: [openid offline_access videos:watch]. Only continue if this device is in front of you right now.  
  POST /consent action=allow -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?consent_verifier=... -> 302 http://127.0.0.1:20302/done
== 6. The TV's next poll returns tokens
{"access_token":"ory_at_34JQnnaBQeo3z...VD0nxI","expires_in":3599,"id_token":"eyJhbGciOiJSUzI1NiIs...5iFdXY","refresh_token":"ory_rt_OPWCAppAPAkdt...I7VzEc","scope":"openid offline_access videos:watch","token_type":"bearer"}
  (HTTP status of that poll: 200)
  introspection of the access token:
{"active":true,"sub":"asha","client_id":"tv-app","scope":"openid offline_access videos:watch","token_use":"access_token"}
== 7. The TV (or anyone holding the device code) polls again with the same device_code
  {"error":"invalid_grant","error_description":"The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client."} HTTP 400
  introspection of the access token issued in step 6:
{"active":true}
== 8. A new flow, and Asha presses Deny; then the TV polls twice
  GET /oauth2/device/verify -> 302 http://127.0.0.1:20302/device?device_challenge=...
  POST /device user_code=TGEgLq93 -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?device_verifier=... -> 302 http://127.0.0.1:20302/login
  POST /login username=asha -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?login_verifier=... -> 302 http://127.0.0.1:20302/consent
  consent screen says:  auth.example.com Allow Living-room TV? Signed in as asha. A device is asking for: [openid offline_access videos:watch]. Only continue if this device is in front of you right now.  
  POST /consent action=deny -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?consent_verifier=... -> 400 
  poll: {"error":"authorization_pending","error_description":"The authorization request is still pending as the end user hasn't yet completed the user-interaction steps."} HTTP 400
  poll: {"error":"authorization_pending","error_description":"The authorization request is still pending as the end user hasn't yet completed the user-interaction steps."} HTTP 400
== 9. Session spying: Mallory reads the code off the screen and approves it with her account first
  GET /oauth2/device/verify -> 302 http://127.0.0.1:20302/device?device_challenge=...
  POST /device user_code=PQYYtdGV -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?device_verifier=... -> 302 http://127.0.0.1:20302/login
  POST /login username=mallory -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?login_verifier=... -> 302 http://127.0.0.1:20302/consent
  consent screen says:  auth.example.com Allow Living-room TV? Signed in as mallory. A device is asking for: [openid offline_access videos:watch]. Only continue if this device is in front of you right now.  
  POST /consent action=allow -> 302 http://127.0.0.1:20300/oauth2/device/verify
  GET /oauth2/device/verify?consent_verifier=... -> 302 http://127.0.0.1:20302/done
  Asha then tries the same code:
  GET /oauth2/device/verify -> 302 http://127.0.0.1:20302/device?device_challenge=...
  POST /device user_code=PQYYtdGV -> 400 
  the TV is now signed in as: mallory
== 10. Hydra restarted with ttl.device_user_code: 5s; the TV polls after the code has expired
  expires_in: 5
  poll after 6 s: {"error":"authorization_pending","error_description":"The authorization request is still pending as the end user hasn't yet completed the user-interaction steps."} HTTP 400
  poll after 11 s: {"error":"authorization_pending","error_description":"The authorization request is still pending as the end user hasn't yet completed the user-interaction steps."} HTTP 400
  GET /oauth2/device/verify -> 302 http://127.0.0.1:20302/device?device_challenge=...
  POST /device user_code=ELe6ffHg -> 400 
```

The UI log from the same run (abridged to the lines for steps 4 to 9):

```text
[ui] device code "fde6azvu" rejected by Hydra: HTTP 400 ... The 'user_code' session could not be found or has expired or is otherwise malformed.
[ui] device code "fDe6azVU" accepted by Hydra, continuing to login
[ui] login accepted for asha
[ui] consent granted by asha to tv-app for scopes [openid offline_access videos:watch]
[ui] device code "TGEgLq93" accepted by Hydra, continuing to login
[ui] login accepted for asha
[ui] consent denied by asha for tv-app
[ui] device code "PQYYtdGV" accepted by Hydra, continuing to login
[ui] login accepted for mallory
[ui] consent granted by mallory to tv-app for scopes [openid offline_access videos:watch]
[ui] device code "PQYYtdGV" rejected by Hydra: HTTP 400 ... The 'user_code' session could not be found or has expired or is otherwise malformed.
```

### Reading the output

- **Steps 1 and 2:** Hydra advertises the grant in discovery, as RFC 8628 §4 asks, and answers the device with all six parameters plus `Cache-Control: no-store`. The device code starts with `ory_dc_` and is long; the user code is eight characters. `expires_in` is 599 or 600 seconds: the default lifetime is ten minutes. There is also a stray `"Header": null` field, an artefact of Hydra's response type. RFC 6749 says "The client MUST ignore unrecognized value names in the response" ([RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1)), so a compliant client is unaffected.
- **Step 3:** three polls in the same second, all `authorization_pending`. Hydra never answered `slow_down`. A client that ignores `interval` faces no server-side pushback.
- **Step 4:** the lower-cased code was rejected. Hydra's user codes are case-sensitive and mix upper and lower case, which is the opposite of what RFC 8628 §6.1 recommends for codes typed on phones.
- **Step 5:** the full chain. Hydra's public `/oauth2/device/verify` sent the phone to the UI with a `device_challenge`; the UI posted the code to the admin API; Hydra then ran the usual login and consent challenges ([[03 - The Login and Consent Challenge Flow]]) and finally redirected to the success page.
- **Step 6:** the next poll returned an access token, a refresh token (because the client may use `refresh_token` and asked for `offline_access`) and an ID token (because it asked for `openid`). Introspection shows the token belongs to `asha` and `tv-app`.
- **Step 7:** the device code is single-use: a second redemption returned `invalid_grant`. The tokens already issued stayed active.
- **Step 8:** Asha pressed Deny. Her browser got an error, but the TV kept receiving `authorization_pending`, not `access_denied`. It will poll until it gives up on its own.
- **Step 9:** the core security lesson. Mallory, sitting in the same room, typed the code before Asha. The TV ended up signed in as **Mallory**. When Asha tried the same code, it had already been used. This is the "session spying" attack of RFC 8628 §5.5, and it works against every implementation, because the code is the only link between approval and device.
- **Step 10:** with a 5-second lifetime, the code expired. The phone's attempt was refused, but the TV's polls still returned `authorization_pending` rather than `expired_token`. The device must track `expires_in` itself.

## Attacks and their mitigations

**User code guessing.** The user code is short by design. RFC 8628 works through the arithmetic: an "8-character base 20 user code (with roughly 34.5 bits of entropy)" needs rate limiting and a lifetime that together "only allow 5 attempts" to match the 2^-32 success probability usually accepted for 128-bit keys ([RFC 8628 §5.1](https://www.rfc-editor.org/rfc/rfc8628#section-5.1)). The interesting part is what a successful guess gives the attacker: the victim's device gets a grant linked to the **attacker's** account, "the opposite scenario to an OAuth bearer token being brute forced". On a TV that means the owner may watch on, and buy with, Mallory's account while Mallory learns what they do; on a device that the granting account can control, it is worse.

**Remote phishing.** Mallory starts the flow on *her own* device and sends Asha an email: "Your account needs re-verification. Go to `auth.example.com/device` and enter code `fDe6-azVU`". If Asha does it, Mallory's device receives Asha's tokens. The authorization server is the real one, the URL is the real one, and TLS is fine. RFC 8628 §5.4 recommends telling the user "that they are authorizing a device" and asking them "to confirm that the device is in their possession", displaying information about the device, and keeping the code lifetime short enough "to limit the usability of a code obtained for phishing" ([RFC 8628 §5.4](https://www.rfc-editor.org/rfc/rfc8628#section-5.4)). None of that prevents a phisher who talks to the victim in real time; it only raises the cost. This is the strongest reason to avoid the device grant where a redirect-based flow is possible.

**Session spying.** Shown in step 9: someone who can see the screen approves first. RFC 8628 §5.5 says devices "SHOULD take into account the operating environment when considering how to communicate the code", and §5.7 recommends that any non-visual channel (audio, Bluetooth) "only be accessible by people in close proximity".

**Device code theft.** The `device_code` is a bearer secret for the duration of the flow. Anyone who reads it from the device's logs or memory can poll in the device's place and collect the tokens once the user approves ([RFC 8628 §5.2](https://www.rfc-editor.org/rfc/rfc8628#section-5.2)). Never log it, never display it.

**Client impersonation.** Because the client is public, any program can claim to be `tv-app` and start a flow. The consent screen then shows "Living-room TV" while the requester is a script on Mallory's laptop. RFC 8628 §5.4 asks the server to show device information "so that the user could notice if a software client was attempting to impersonate a hardware device".

> [!danger] Production-critical
> The verification page is an authentication form with a guessable secret. Rate-limit code entry per IP address and per user session, keep `ttl.device_user_code` as short as your users can tolerate, show the client name and the code on the consent screen, and ask "Is this device in front of you right now?" in plain words. Treat device-flow grants as lower assurance than browser logins when deciding scopes.

## How it looks in Ory

Hydra v26.2.0 enables the grant by default: `fositex/config.go` registers `compose.RFC8628DeviceFactory`, `compose.RFC8628DeviceAuthorizationTokenFactory` and `compose.OpenIDConnectDeviceFactory` in `defaultFactories`. A client opts in by listing `urn:ietf:params:oauth:grant-type:device_code` in its `grant_types`; otherwise the device endpoint refuses it (`fosite/device_request_handler.go`, `NewDeviceRequest`).

| Piece | Where it lives in v26.2.0 |
|---|---|
| Device authorization endpoint | `POST /oauth2/device/auth` on the public port (`oauth2/handler.go`, `DeviceAuthPath`, handler `oAuth2DeviceFlow`) |
| `verification_uri` returned to the device | Always the public URL plus `/oauth2/device/verify` (`fositex/config.go`, `GetDeviceVerificationURL`) |
| What `/oauth2/device/verify` does | Creates a device challenge, sets the `ory_hydra_device_csrf` cookie (`_dev` suffix in dev mode, as captured), and redirects with 302 to `urls.device.verification?device_challenge=…`, passing `user_code` along if present (`consent/strategy_default.go`, `forwardDeviceRequest`) |
| Your verification page | Accepts the code and calls `PUT /admin/oauth2/auth/requests/device/accept?device_challenge=…` with `{"user_code": "…"}` (`consent/handler.go`, `acceptUserCodeRequest`), then redirects to the returned `redirect_to` |
| Login and consent | The normal challenge flow at `urls.login` and `urls.consent` |
| Success page | `urls.device.success`, with `client_id` appended (`oauth2/handler.go`, `performOAuth2DeviceVerificationFlow`) |
| Token endpoint | The usual `POST /oauth2/token` |

Configuration keys, from `.schema/config.schema.json` and `driver/config/provider.go`:

| Key | Default | Notes |
|---|---|---|
| `urls.device.verification` | Internal fallback page | Your code-entry page. The fallback only shows an error |
| `urls.device.success` | Internal fallback page | "You can go back to your device" page |
| `ttl.device_user_code` | `10m` | Lifetime of both codes. Captured `expires_in` 599 to 600. (The comment and the code fallback in `GetDeviceAndUserCodeLifespan`, `provider.go`, say 15 minutes; the schema default is what runs) |
| `oauth2.device_authorization.token_polling_interval` | `5s` | The schema calls it "purely informational" and says it "does not enforce rate-limiting" |
| `oauth2.device_authorization.user_code.entropy_preset` | `high` | `high`: 8 characters from a 50-symbol mixed-case alphabet without look-alikes (about 45 bits); `medium`: 8 upper-case letters (about 37.6 bits); `low`: 9 digits (about 29.9 bits) |
| `oauth2.device_authorization.user_code.length` and `.character_set` | Unset | Override the preset, for example with RFC 8628's base-20 consonant set |

The `high` alphabet is `randx.AlphaNumNoAmbiguous` in `oryx/randx`, "AlphaNum but without visually ambiguous characters [0Oo1IlB8S5Z2]". The device code is an HMAC-signed random token with the `ory_dc_` prefix (`fosite/handler/rfc8628/strategy_hmacsha.go`, `GenerateDeviceCode`), and Hydra stores only signatures of both codes.

### Five behaviours to know about

All five were observed in the run above and traced to the v26.2.0 source:

1. **No `slow_down`.** `DefaultDeviceStrategy.ShouldRateLimit` in `fosite/handler/rfc8628/strategy_hmacsha.go` always returns `false`, so the `slow_down` branch in `token_handler.go` never fires. Put a rate limit in front of the token endpoint if misbehaving clients worry you.
2. **No rate limit on code entry.** `acceptUserCodeRequest` checks the code and nothing else. The brute-force protection RFC 8628 §5.1 recommends has to be built into your verification page or the gateway in front of it.
3. **Case-sensitive codes.** The code is compared through an HMAC of the exact string (`UserCodeSignature`), and the default alphabet mixes cases. If your users type codes on phones, either set `user_code.character_set` to upper-case letters only and upper-case the input in your UI, or normalise exactly as your character set requires. Stripping dashes you add for readability is also your UI's job (RFC 8628 §6.1).
4. **Deny never reaches the device.** Hydra has a `UserCodeRejected` state that its token handler maps to `access_denied`, but nothing in v26.2.0 sets it; a rejected consent leaves the device seeing `authorization_pending` until it gives up.
5. **Expiry is reported as pending.** The token handler checks the code's state before its expiry (`session` before `ValidateDeviceCode` in `token_handler.go`), so an unapproved, expired code keeps returning `authorization_pending`. Clients must stop at `expires_in` themselves, which RFC-compliant clients do anyway.

> [!question] Verify against current documentation
> These five are behaviours of the v26.2.0 open-source release. Check the Hydra changelog before relying on them in a later version. Ory's documentation describes the device flow configuration (`urls.device.*`, the entropy presets) in its [Device Authorization page](https://www.ory.sh/docs/oauth2-oidc/device-authorization) (read 2026-11-29).

Hydra also ships a test client: `hydra perform device-code --client-id …` runs the device side of the flow (start the device request, print the code, poll); you still need a verification page at `urls.device.verification`. In v26.2.0 it has no `--port` option and the client must use `token_endpoint_auth_method` `none` or `client_secret_post` (`hydra perform device-code --help`, `cmd/cmd_perform_device_flow.go`).

### Kratos as the login behind it

In a real deployment `urls.login` points at a page that uses Kratos, exactly as for the authorization code flow ([[09 - Hydra and Kratos Together]], [[Lab 09 - Kratos as Hydra's Login and Consent Provider]]). Nothing about the device grant changes the login: Kratos authenticates Asha on her phone, with her passkey or password and second factor, which is the point of the grant. The TV never touches her credentials.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Device endpoint returns `invalid_grant` "does not have the … device_code grant" | Client's `grant_types` lacks `urn:ietf:params:oauth:grant-type:device_code` |
| Users report "code not valid" though they typed it correctly | Case-sensitive codes typed in lower case, dashes added by your UI not stripped, or code expired |
| Verification page shows Hydra's fallback error page | `urls.device.verification` not set |
| Device polls forever after the user pressed Deny | Hydra v26.2.0 never returns `access_denied`; client lacks its own `expires_in` timeout |
| Token endpoint overloaded by one client model | Clients ignoring `interval`; Hydra never answers `slow_down` |
| No refresh token in the final response | Client lacks the `refresh_token` grant type, or `offline_access`/`offline` not requested and granted |
| `invalid_client` on polling | Confidential client polling without authentication, or a public client registered with a different `token_endpoint_auth_method` |
| Device signed in to the wrong account | Session spying or remote phishing; review consent wording and code lifetime |

## Debugging

- **Check discovery first:** `curl -s https://auth.example.com/.well-known/openid-configuration | jq .device_authorization_endpoint` confirms the server supports the grant and where.
- **Read the polling error, not the status code.** Every pending poll is an HTTP 400; the `error` field tells you whether to continue.
- **Follow the phone's redirects:** `curl -s -o /dev/null -w '%{redirect_url}' https://auth.example.com/oauth2/device/verify` should land on your verification page with a `device_challenge`. If it lands on `/oauth2/fallbacks/device`, `urls.device.verification` is missing.
- **Watch for double-encoding:** the `device_challenge` arrives percent-encoded in the redirect. A script that URL-encodes it again before posting it gets a 404 "Unable to locate the requested resource" from the accept endpoint; this happened while building the demo.
- **Introspect the result:** `POST /admin/oauth2/introspect` shows whose account the device got (`sub`) and which client (`client_id`), the quickest way to investigate a "wrong account" report.

## When to use the device grant

| Situation | Choice |
|---|---|
| Smart TV, console, set-top box, printer, kiosk | Device grant, with QR code (`verification_uri_complete`) plus the textual URI and code |
| CLI on the user's own laptop with a browser | Loopback redirect with PKCE ([RFC 8252](https://www.rfc-editor.org/rfc/rfc8252), [[07 - OAuth for Native Apps and CLIs]]): no code to phish, no polling |
| CLI over SSH on a remote machine | Device grant, or copy-paste of a code from a browser on the laptop |
| Mobile app | Authorization code with PKCE through the system browser; RFC 8628 §1 says the grant "is not intended to replace browser-based OAuth in native apps on capable devices like smartphones" |
| Unattended service, CI job | Neither: client credentials or workload identity ([[06 - Client Credentials]]) |
| High-value actions (payments, admin consoles) | Avoid the device grant; prefer a flow where the browser and the client are on the same device |

## Key takeaways

- The device grant splits the login across two devices: the limited device shows a URL and a short code and polls; the user approves on a phone or laptop.
- Two codes, opposite goals: the long `device_code` is the device's secret for polling; the short `user_code` is the only link between the human's approval and the device.
- Polling has exactly two "continue" errors, `authorization_pending` and `slow_down`. Anything else means stop.
- Whoever enters the code first decides whose account the device gets. Session spying and remote phishing exploit exactly that, and only consent wording, short lifetimes and rate limits mitigate them.
- Hydra v26.2.0 implements the grant with a custom verification page plus the normal login and consent pages, but never sends `slow_down`, never reports denial or expiry to the device, compares codes case-sensitively, and leaves rate limiting of code entry to you.
- On a laptop with a browser, a loopback redirect with PKCE is safer than the device grant.

## Common misconceptions

- **"The device grant is the CLI login flow."** It is one of two. When the CLI runs where a browser can open, a loopback redirect is simpler and cannot be phished with a code.
- **"The user code is a password, so make it long."** Its security comes from lifetime and rate limiting. A long code hurts usability without fixing phishing.
- **"A client secret in the device app makes it a confidential client."** Anyone with the device can extract it (RFC 8628 §5.6).
- **"The authorization server will tell my device when to slow down or stop."** The RFC allows it to; Hydra v26.2.0 does not. Clients must honour `interval` and `expires_in` on their own.
- **"Since the login happens on the real authorization server, phishing is impossible."** Remote phishing uses the real server and the real URL; the deception is in whose device the code belongs to.

## Self-check questions

1. Why does the device grant need two codes instead of one?
2. The TV receives `authorization_pending`, then a 400 with `invalid_client`. What should it do, and why?
3. In step 9 of the demo, whose account did the TV end up with, and which RFC 8628 section describes this?
4. Explain remote phishing with the device grant in three sentences. Why does TLS not help?
5. Name two Hydra v26.2.0 behaviours that require extra logic in a device client compared with a fully RFC-compliant server.
6. A CLI runs on a developer's laptop. Which flow would you choose, and why?

> [!success]- Answers
> 1. The `device_code` must be long and secret because it is what the device polls with and what tokens are released to; nobody types it. The `user_code` must be short because a human types it on a phone; its safety comes from a short lifetime and rate limiting. One code cannot be both.
> 2. Stop polling and show an error. Only `authorization_pending` and `slow_down` mean continue (RFC 8628 §3.5); `invalid_client` means the client registration or authentication is wrong, and polling again will not fix it.
> 3. Mallory's, because she entered the code first. After her approval the code was used up, and Asha's attempt failed. RFC 8628 §5.5, Session Spying.
> 4. Mallory starts a device flow on her own device and sends Asha the real verification URL and the code, with a pretext. Asha logs in on the real authorization server and approves. Mallory's device receives Asha's tokens. TLS protects the connection to the real server, but the attack never needs a fake server.
> 5. Any two of: no `slow_down` (the client must respect `interval` itself), no `access_denied` after the user denies, `authorization_pending` instead of `expired_token` after expiry (the client must stop at `expires_in`), case-sensitive user codes (the verification UI must not change case, or the character set must be changed).
> 6. Authorization code with PKCE and a loopback redirect (RFC 8252): the browser and the client are on the same machine, there is no code for an attacker to phish or spy, and there is no polling.

## Exercises

1. Change `hydra.yml` to use `oauth2.device_authorization.user_code.character_set: BCDFGHJKLMNPQRSTVWXZ`, then make the UI upper-case the input and strip dashes before calling Hydra. Rerun step 4 and confirm the lower-case code is accepted.
2. Add a rate limiter to `ui/main.go` that allows five code attempts per minute per client IP. Compute the probability of guessing a valid code in ten minutes with the default `high` preset when 100 flows are pending.
3. Make the TV side honour `interval` and `expires_in`, and add the RFC's `slow_down` handling even though Hydra does not send it. Test it with a tiny Go reverse proxy in front of Hydra that injects `slow_down` on every third poll.
4. Change the consent page to display the user code and ask "Does your TV show this code?" with a Yes and a No button, as RFC 8628 §3.3.1 suggests for `verification_uri_complete`. Which attack from this chapter does it help with, and which does it not?
5. Do [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] and compare the two flows' captured messages side by side.

## What changed in your mental model?

Before: OAuth always needs a redirect back to the client, so devices without browsers need a password. After: a client that can only make outbound requests can still get delegated access, by letting the user approve elsewhere and polling for the result. The price is that the link between the approving human and the device is a short code read off a screen, so the flow's security depends on who can see or be sent that code. You now read "device login" as "a phishable claim ticket", and you reach for it only when there is no browser on the device.

## Can you explain this to a teammate?

Your team wants to add "login with code" to an internal CLI that developers run on their own laptops. In two minutes, explain how the device grant works, what Mallory could do with it that she cannot do with a loopback redirect, and which of the two you would ship.

## Red-team this design

> A smart-TV app logs users in with the device grant against Hydra. The app ships with a client secret in its firmware and authenticates with `client_secret_post`. The verification page accepts any code, is not rate-limited, and skips the consent screen to save a click. User codes live for 30 minutes. The app polls every second and treats every error as "try again". The granted scopes include `payments:write`. The TV logs every HTTP response body to a debug file that is included in support bundles.

What can go wrong?

> [!success]- Discussion
> - **Secret in firmware:** extractable by anyone with the device; the client is public whatever the registration says (RFC 8628 §5.6). Register it as a public client.
> - **No rate limiting and long-lived codes:** user code guessing becomes practical; the attacker links victims' TVs to the attacker's account (RFC 8628 §5.1).
> - **No consent screen:** the user never sees which device or app is asking, so remote phishing and client impersonation are invisible (RFC 8628 §5.4).
> - **30-minute lifetime:** gives phishing emails more time to work.
> - **Polling every second and retrying on every error:** ignores `interval`, never stops on `invalid_client`, and with Hydra v26.2.0 never stops after denial or expiry; it hammers the token endpoint.
> - **`payments:write` through a phishable flow:** keep high-value scopes out of device grants or require step-up on a full browser.
> - **Logging response bodies:** the `device_code` and then the tokens end up in support bundles; anyone with a bundle can use the refresh token.
> - **Better design:** public client, rate-limited verification page, 5 to 10 minute codes, a consent screen showing client name, code and "Is this TV in front of you?", polling that honours `interval`, `slow_down` and `expires_in` and stops on other errors, minimal scopes, no secrets in logs.

## Common interview and system-design question

*"Design login for a smart-TV app."* A strong answer chooses the device grant with a QR code plus a short textual URI and code, explains the two codes and polling with `interval`, `slow_down` and `expires_in`, and treats the TV as a public client. It then addresses the threats specific to the flow: rate limiting the code entry, short code lifetime, a consent page that names the device and asks the user to confirm it is in front of them, session spying in shared rooms, and keeping high-value scopes out of the grant. Strong candidates mention refresh tokens with rotation for long-lived TV sessions, and that on capable devices with browsers (phones, laptops) the authorization code flow with PKCE is preferred instead.

## What to build next

Do exercise 1 and exercise 2 together: the character set and the rate limiter are the two changes every production verification page needs, and building them makes the entropy arithmetic concrete. Then continue with [[08 - Token Exchange]], where one token is traded for another.

**Next:** [[08 - Token Exchange]]
