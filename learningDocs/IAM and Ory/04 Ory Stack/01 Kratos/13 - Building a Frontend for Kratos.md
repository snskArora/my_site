#iam-ory #ory-stack #kratos

# Building a frontend for Kratos

> [!abstract] What you will learn
> - What a Kratos UI is responsible for, and what it must never do: it renders flows, Kratos owns every credential.
> - How a browser flow travels between the browser, your UI server and Kratos, request by request, captured from a real headless Chrome.
> - How to run Ory's reference UI (`oryd/kratos-selfservice-ui-node`) in front of Kratos, and what it does and does not give you.
> - How to write a server-rendered UI in Go with the standard library and the Ory Go SDK (`kratos-client-go`), rendering any flow from its UI nodes.
> - The details that make a UI correct: cookie forwarding, cookie domain, expired and unknown flows, error pages, logout, message IDs, and security headers including `form-action`.
> - What breaks, exactly, when the UI forgets to forward cookies.

## The problem

Kratos has no login pages. It has flows ([[03 - Self-Service Flows Explained]]): a JSON description of a form, with every field, label, message and hidden CSRF (cross-site request forgery) token, and an `action` URL that the form must be posted to. Someone has to turn that JSON into HTML. That someone is your UI.

A UI that gets this wrong fails in one of two ways. It breaks visibly ("every submission fails with a CSRF error"), or it breaks invisibly: it switches to API flows to make the error go away and loses CSRF protection, it accepts passwords and forwards them so credentials pass through one more service, or it renders flow messages without escaping. The goal of this chapter is a UI that is small enough to read in one sitting and does every part right.

## What the UI owns and what Kratos owns

| | UI | Kratos |
|---|---|---|
| Starts a flow | Redirects the browser to `/self-service/<flow>/browser` | Creates the flow, sets the CSRF cookie, redirects to the UI's `ui_url?flow=<id>` |
| Shows the form | Fetches the flow by ID, **forwarding the browser's cookies**, and renders its nodes | Checks that the CSRF cookie matches the flow before returning it |
| Receives the password | **Never.** The form posts straight to Kratos | Validates, hashes, creates the session, sets the session cookie |
| Shows errors | Renders the flow again, now with messages on the nodes | Puts validation errors into the flow and redirects back to the UI |
| Knows who is logged in | Calls `/sessions/whoami` with the browser's cookies | Answers from the session |

The last two rows are the important ones. Because the browser posts directly to Kratos, the UI server never sees a password or a TOTP (time-based one-time password) code. It only reads flows and sessions.

```mermaid
sequenceDiagram
    participant B as Browser
    participant U as UI app.example.com
    participant K as Kratos auth.example.com
    B->>U: GET /login
    U-->>B: 303 to auth.example.com/self-service/login/browser
    B->>K: GET /self-service/login/browser
    K-->>B: 303 to app.example.com/login?flow=ID plus Set-Cookie csrf_token
    B->>U: GET /login?flow=ID with Cookie csrf_token
    U->>K: GET /self-service/login/flows?id=ID with the same Cookie header
    K-->>U: 200 flow JSON with UI nodes and csrf_token value
    U-->>B: 200 HTML form, action is auth.example.com
    B->>K: POST /self-service/login?flow=ID with csrf_token, identifier, password
    K-->>B: 303 to return_to plus Set-Cookie ory_kratos_session
    Note over B,K: The UI never receives the password
```

Two consequences follow from the diagram.

**The UI and Kratos must share cookies.** The browser sends Kratos's CSRF cookie to the UI only if that cookie's domain covers the UI's host. With the UI on `app.example.com` and Kratos on `auth.example.com`, set `cookies.domain: example.com` ([[11 - Kratos Configuration Walkthrough]]). Both hosts are then the same site, so `SameSite=Lax` cookies flow on the form post as well ([[02 - Origins, Sites and the Same-Origin Policy]]).

**The UI must copy the browser's `Cookie` header** into its request to Kratos. The UI's own HTTP client has no cookies; without forwarding, Kratos sees a flow fetch without the CSRF cookie and refuses it (`getLoginFlow` in `selfservice/flow/login/handler.go` checks `nosurf.VerifyToken` for browser flows). Part 3 of the demo shows the exact error.

> [!info] Standard versus implementation
> None of this is a standard. It is Kratos's browser-flow design: a synchronizer token tied to a cookie, as described in [[06 - CSRF]], with the form rendered by a separate application.

## The reference UI

Ory publishes a Node.js reference UI, `kratos-selfservice-ui-node`, as the container image `oryd/kratos-selfservice-ui-node`. Tag `v26.2.0` was pushed on 2026-03-20, alongside Kratos v26.2.0 (Docker Hub tag list, read 2026-11-29). Inside, its `package.json` says version `0.23.10`, built on `@ory/client` 1.22.26 and `@ory/elements-markup` 0.9.0, and the image runs Node.js 18.12.1 as user 10000.

It is configured entirely by environment variables (`src/index.ts` and `src/pkg/sdk/index.ts` in the image):

| Variable | Meaning |
|---|---|
| `KRATOS_PUBLIC_URL` | Kratos public API as the UI server reaches it (server-side calls) |
| `KRATOS_BROWSER_URL` | Kratos public API as the browser reaches it (redirects and form actions) |
| `PORT` | Listen port, default 3000 |
| `COOKIE_SECRET` | Signs the UI's own cookies (`cookieParser`); the start-up check demands 8+ characters only when `ORY_ADMIN_API_TOKEN` is set, which the code's comment ties to handling Hydra consent |
| `CSRF_COOKIE_NAME`, `CSRF_COOKIE_SECRET` (8+ characters) | The UI's own double-submit CSRF cookie for its consent routes; the server refuses to start without them, so the code's fallback name `__Host-ax-x-csrf-token` is never used. A `__Host-` name needs HTTPS |
| `DANGEROUSLY_DISABLE_SECURE_CSRF_COOKIES` | Allows that cookie over plain HTTP; for local tests only |
| `HYDRA_ADMIN_URL`, `ORY_ADMIN_API_TOKEN`, `TRUSTED_CLIENT_IDS` | Login and consent for Hydra ([[Lab 09 - Kratos as Hydra's Login and Consent Provider]]) |

Its login route shows the whole pattern in a few lines: without `?flow=` it redirects (303) to Kratos's browser endpoint, with it it calls `frontend.getLoginFlow({ id: flow, cookie: req.header("cookie") })` and renders the nodes with Ory Elements (`src/routes/login.ts`). It is the fastest way to a working UI, and [[Lab 07 - Kratos End to End]] uses it.

> [!warning] Trap: the reference UI is a reference
> The demo shows that its pages are served without `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options` or `Cache-Control` headers, so the login page can be framed (clickjacking, [[07 - XSS, Clickjacking and CSP]]). The image also carries Node.js 18.12.1. Node 18 has passed its end-of-life date, so its runtime receives no security fixes. If you deploy it, add the headers at your proxy and track the image for updates; for anything long-lived, consider owning your UI.

> [!question] Verify against current documentation
> Check the Node.js release schedule (nodejs.org) for the end-of-life date of the major version in whichever reference UI image you run, and the image's own release notes for updates after v26.2.0.

## A server-rendered UI in Go

The Go UI in `demos/04-ory/01-13-frontend/goui/` is about 260 lines plus three templates. It uses only `net/http`, `html/template` and the Kratos SDK.

**Which SDK.** For self-hosted Kratos, the SDK is `github.com/ory/kratos-client-go`, generated from Kratos's own OpenAPI document. Since v26 the module path carries the major version: `go get github.com/ory/kratos-client-go/v26@v26.2.0` (the module's `go.mod` declares `module github.com/ory/kratos-client-go/v26`). `go get github.com/ory/kratos-client-go@v26.2.0` without `/v26` fails, and the latest version without the suffix is v1.3.8 from February 2025. The separate `github.com/ory/client-go` is the SDK for Ory Network.

**The design**:

- One generic handler serves `/login`, `/registration`, `/settings`, `/recovery` and `/verification`. Every flow has the same `ui` container (action, method, messages, nodes), so one template renders them all.
- Without `?flow=`, redirect the browser to `KRATOS_BROWSER_URL/self-service/<flow>/browser`, passing through only `return_to`, `refresh` and `aal`. Kratos validates `return_to` against `allowed_return_urls`.
- With `?flow=`, fetch the flow with the SDK, forwarding the browser's `Cookie` header. On 410 (expired) or 404 (unknown), start a new flow. On 401 for settings, send the user to log in. Anything else is shown as a problem page.
- `/` calls `ToSession` (`/sessions/whoami`) with the forwarded cookies; on 401 it redirects to `/login`.
- `/logout` asks Kratos for a logout URL (`CreateBrowserLogoutFlow`) and redirects to it; the URL carries a one-time logout token, so a cross-site link cannot log users out.
- `/error` fetches the stored error by ID (`GetFlowError`).
- Every response gets security headers, including a `form-action` that allows posting only to the UI itself and to Kratos.

The central handler:

```go
func flowPage(kind string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.URL.Query().Get("flow")
		if id == "" {
			startFlow(w, r, kind)
			return
		}
		ui, resp, err := flows[kind](r.Context(), id, cookieHeader(r))
		if err != nil {
			status := 0
			if resp != nil {
				status = resp.StatusCode
			}
			var body string
			var apiErr *client.GenericOpenAPIError
			if errors.As(err, &apiErr) {
				body = string(apiErr.Body())
			}
			switch {
			case status == http.StatusUnauthorized && kind == "settings":
				http.Redirect(w, r, "/login?return_to="+url.QueryEscape("http://"+r.Host+"/settings"), http.StatusSeeOther)
			case status == http.StatusGone || status == http.StatusNotFound:
				logger.Printf("  flow %s unusable (HTTP %d), starting a new one", kind, status)
				startFlow(w, r, kind)
			default:
				logger.Printf("  flow %s failed (HTTP %d): %.160s", kind, status, body)
				render(w, http.StatusBadGateway, "problem.html", map[string]any{"Status": status, "Body": body})
			}
			return
		}
		slices.SortStableFunc(ui.Nodes, func(a, b client.UiNode) int {
			return groupRank(a.Group) - groupRank(b.Group)
		})
		render(w, http.StatusOK, "flow.html", map[string]any{"Kind": kind, "UI": ui})
	}
}
```

Each entry in `flows` is a three-line wrapper around one SDK call, for example:

```go
"login": func(ctx context.Context, id, cookie string) (*client.UiContainer, *http.Response, error) {
	f, resp, err := kratos.FrontendAPI.GetLoginFlow(ctx).Id(id).Cookie(cookie).Execute()
	if err != nil {
		return nil, resp, err
	}
	return &f.Ui, resp, nil
},
```

The security headers:

```go
func securityHeaders(next http.Handler) http.Handler {
	csp := "default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self' " + *kratosBrowser
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		logger.Printf("%s %s", r.Method, r.URL.RequestURI())
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}
```

`frame-ancestors 'none'` stops framing. `form-action` must name Kratos's origin, or the browser refuses to submit the login form at all; the policy also prevents an injected form from posting credentials anywhere else. `img-src data:` lets the TOTP QR code (a `data:image/png` node, [[08 - MFA, Passkeys and Step-Up in Kratos]]) render. `Cache-Control: no-store` keeps pages with CSRF tokens and personal data out of shared caches.

The flow template renders the node types a server-rendered UI needs (inputs, text, images, links) and skips `script` nodes:

```html
<h1 id="kind">{{.Kind}}</h1>
{{range .UI.Messages}}<p class="msg {{.Type}}" data-id="{{.Id}}">{{.Text}}</p>{{end}}
<form action="{{.UI.Action}}" method="{{.UI.Method}}">
{{range .UI.Nodes}}{{$n := .}}
  {{if isInput .}}{{with .Attributes.UiNodeInputAttributes}}
    {{if eq .Type "hidden"}}<input type="hidden" name="{{.Name}}" value="{{value .Value}}">
    {{else if or (eq .Type "submit") (eq .Type "button")}}<button type="submit" name="{{.Name}}" value="{{value .Value}}" data-group="{{$n.Group}}">{{label $n}}</button>
    {{else}}<label>{{label $n}}<input type="{{.Type}}" name="{{.Name}}" value="{{value .Value}}"{{if deref .Required}} required{{end}}{{with .Autocomplete}} autocomplete="{{.}}"{{end}}></label>{{end}}
  {{end}}{{end}}
  {{if isText .}}<p class="text">{{label .}} <code>{{.Attributes.UiNodeTextAttributes.Text.Text}}</code></p>{{end}}
  {{if isImage .}}{{with .Attributes.UiNodeImageAttributes}}<img src="{{imgsrc .Src}}" width="{{.Width}}" height="{{.Height}}" alt="{{label $n}}">{{end}}{{end}}
  {{if isLink .}}{{with .Attributes.UiNodeAnchorAttributes}}<a href="{{.Href}}">{{.Title.Text}}</a>{{end}}{{end}}
  {{range .Messages}}<p class="msg {{.Type}}" data-id="{{.Id}}">{{.Text}}</p>{{end}}
{{end}}
</form>
```

Three details in it are deliberate:

- **Escaping.** `html/template` escapes by context, so a message or trait value containing markup is shown as text, and `action` and `href` values are checked as URLs. Never build this HTML with string concatenation.
- **`imgsrc`** only lets through `data:image/png;base64,` sources, the format Kratos uses for QR codes; anything else renders an empty `src`.
- **`data-id`** carries Kratos's stable message ID (for example 4000006, invalid credentials). Translate by ID, not by English text, as [[03 - Self-Service Flows Explained]] recommends.

> [!tip] Tip: script nodes
> WebAuthn and passkey flows add `script` nodes that load Kratos's `webauthn.js` and attach `onclick` handlers ([[08 - MFA, Passkeys and Step-Up in Kratos]]). Supporting them means allowing that script (with its `integrity` hash) in your CSP and wiring the triggers. This UI leaves them out so the CSP can stay `default-src 'none'`.

## Seeing it: two UIs, one Kratos, a real browser

The demo in `demos/04-ory/01-13-frontend/` runs Kratos v26.2.0 (in-memory database, `--dev` because it runs over plain HTTP) with its public API at `http://auth.example.com:21120` and `cookies.domain: example.com`. Headless Chrome 148 maps `app.example.com` and `auth.example.com` to `127.0.0.1` with `--host-resolver-rules`, and a small Node.js test driver (`drive.mjs`, Node's built-in WebSocket, no packages) controls it through the DevTools protocol: it fills fields, clicks the submit button for a method, and logs every top-level document request and its status.

- **Part 1:** the reference UI container on `http://app.example.com:21122`. The driver registers Asha, signs out, signs in with a wrong password, then the right one.
- **Part 2:** the Go UI on `http://app.example.com:21123`, with Kratos restarted with `kratos-goui.yml` pointing the `ui_url`s at it. Same steps for Ravi, then settings (change the password), sign out, a stale flow ID, and the recovery and verification pages.
- **Part 3:** the Go UI started with `-forward-cookies=false`, and one flow fetched through it with curl.

The relevant part of `kratos.yml`:

```yaml
serve:
  public:
    base_url: http://auth.example.com:21120/
    host: 127.0.0.1
    port: 21120

cookies:
  domain: example.com

selfservice:
  default_browser_return_url: http://app.example.com:21122/
  allowed_return_urls:
    - http://app.example.com:21122/
    - http://app.example.com:21123/
  flows:
    login:
      ui_url: http://app.example.com:21122/login
    registration:
      ui_url: http://app.example.com:21122/registration
      after:
        password:
          hooks:
            - hook: session
    settings:
      ui_url: http://app.example.com:21122/settings
    recovery:
      enabled: true
      ui_url: http://app.example.com:21122/recovery
    verification:
      enabled: true
      ui_url: http://app.example.com:21122/verification
    logout:
      after:
        default_browser_return_url: http://app.example.com:21122/login
    error:
      ui_url: http://app.example.com:21122/error
```

The reference UI is started like this (`run.sh` puts the network flags in `${NET[@]}` and calls `$DOCKER`: with `DOCKER=podman` it uses `--network pasta:-T,21120` so the container's `127.0.0.1:21120` reaches the host's Kratos; otherwise, including the `docker` CLI against Podman's socket, it uses `--network host`):

```bash
docker run -d --name u11-ui --network host -e PORT=21122 \
  -e KRATOS_PUBLIC_URL=http://127.0.0.1:21120 -e KRATOS_BROWSER_URL=http://auth.example.com:21120 \
  -e COOKIE_SECRET=ui-cookie-secret-0123456789 -e CSRF_COOKIE_NAME=app_csrf \
  -e CSRF_COOKIE_SECRET=ui-csrf-secret-0123456789 -e DANGEROUSLY_DISABLE_SECURE_CSRF_COOKIES=true \
  docker.io/oryd/kratos-selfservice-ui-node:v26.2.0
```

and Chrome like this (`run.sh` wraps the first command in a `start_chrome` helper that takes the resolver rules from `$RESOLVE`; they are written out here):

```bash
google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PWD/tmp.chrome" \
  --host-resolver-rules="MAP app.example.com 127.0.0.1, MAP auth.example.com 127.0.0.1" \
  --remote-debugging-port=21124 about:blank
node drive.mjs 21124 http://app.example.com:21122 asha@example.com ref
```

The full `run.sh`, `drive.mjs` and the Go UI are in the demo folder.

Output (Kratos built from the v26.2.0 tag, reference UI image v26.2.0 under rootless Podman 5.4.2, Go 1.27.4 with `kratos-client-go/v26` v26.2.0, Google Chrome 148, Node v26.2.0 as the test driver, captured 2026-11-29; flow IDs and logout tokens are replaced by `<id>` and `<token>`, and with that two consecutive runs produced identical output):

```text
== Part 1: the reference UI (docker.io/oryd/kratos-selfservice-ui-node:v26.2.0)
node in the image: v18.12.1
== registration through http://app.example.com:21122
  GET  http://app.example.com:21122/registration -> 303
  GET  http://auth.example.com:21120/self-service/registration/browser? -> 303
  GET  http://app.example.com:21122/registration?flow=<id> -> 200
  (browser submits the form fields csrf_token, traits.email, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/registration?flow=<id> -> 303
  GET  http://app.example.com:21122/registration?flow=<id> -> 200
  (browser submits the form fields csrf_token, traits.email, password, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/registration?flow=<id> -> 303
  GET  http://app.example.com:21122/ -> 303
  GET  http://app.example.com:21122/welcome -> 200
  landed on http://app.example.com:21122/welcome
  cookie csrf_token_f2d1faa026ad4 domain=.example.com httpOnly=true secure=false sameSite=Lax persistent
  cookie ory_kratos_session       domain=.example.com httpOnly=true secure=false sameSite=Lax persistent
== sign out
  GET  http://auth.example.com:21120/self-service/logout?token=<token> -> 303
  GET  http://app.example.com:21122/login -> 303
  GET  http://auth.example.com:21120/self-service/login/browser?aal=&refresh=&return_to=&organization=&via= -> 303
  GET  http://app.example.com:21122/login?flow=<id> -> 200
  landed on http://app.example.com:21122/login?flow=<id>
== sign in with a wrong password, then the right one
  GET  http://app.example.com:21122/login -> 303
  GET  http://auth.example.com:21120/self-service/login/browser?aal=&refresh=&return_to=&organization=&via= -> 303
  GET  http://app.example.com:21122/login?flow=<id> -> 200
  (browser submits the form fields csrf_token, identifier, password, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/login?flow=<id> -> 303
  GET  http://app.example.com:21122/login?flow=<id> -> 200
  page shows: The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.
  (browser submits the form fields csrf_token, identifier, password, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/login?flow=<id> -> 303
  GET  http://app.example.com:21122/ -> 303
  GET  http://app.example.com:21122/welcome -> 200
  landed on http://app.example.com:21122/welcome
-- response headers of the reference UI
  HTTP/1.1 303 See Other
  Location: http://auth.example.com:21120/self-service/login/browser?aal=&refresh=&return_to=&organization=&via=
  HTTP/1.1 200 OK

== Part 2: the Go UI (kratos-client-go v26.2.0, net/http, html/template)
== registration through http://app.example.com:21123
  GET  http://app.example.com:21123/registration -> 303
  GET  http://auth.example.com:21120/self-service/registration/browser -> 303
  GET  http://app.example.com:21123/registration?flow=<id> -> 200
  (browser submits the form fields csrf_token, traits.email, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/registration?flow=<id> -> 303
  GET  http://app.example.com:21123/registration?flow=<id> -> 200
  (browser submits the form fields csrf_token, traits.email, password, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/registration?flow=<id> -> 303
  GET  http://app.example.com:21123/ -> 200
  landed on http://app.example.com:21123/
  cookie csrf_token_f2d1faa026ad4 domain=.example.com httpOnly=true secure=false sameSite=Lax persistent
  cookie ory_kratos_session       domain=.example.com httpOnly=true secure=false sameSite=Lax persistent
== sign out
  GET  http://app.example.com:21123/logout -> 303
  GET  http://auth.example.com:21120/self-service/logout?token=<token> -> 303
  GET  http://app.example.com:21123/login -> 303
  GET  http://auth.example.com:21120/self-service/login/browser -> 303
  GET  http://app.example.com:21123/login?flow=<id> -> 200
  landed on http://app.example.com:21123/login?flow=<id>
== sign in with a wrong password, then the right one
  GET  http://app.example.com:21123/login -> 303
  GET  http://auth.example.com:21120/self-service/login/browser -> 303
  GET  http://app.example.com:21123/login?flow=<id> -> 200
  (browser submits the form fields csrf_token, identifier, password, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/login?flow=<id> -> 303
  GET  http://app.example.com:21123/login?flow=<id> -> 200
  page shows: The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.
  (browser submits the form fields csrf_token, identifier, password, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/login?flow=<id> -> 303
  GET  http://app.example.com:21123/ -> 200
  landed on http://app.example.com:21123/
== home page and settings
  home says: Signed in as ravi@example.com
  GET  http://app.example.com:21123/settings -> 303
  GET  http://auth.example.com:21120/self-service/settings/browser -> 303
  GET  http://app.example.com:21123/settings?flow=<id> -> 200
  settings form buttons: profile:profile, password:password
  (browser submits the form fields csrf_token, traits.email, password, method -> auth.example.com:21120)
  POST http://auth.example.com:21120/self-service/settings?flow=<id> -> 303
  GET  http://app.example.com:21123/settings?flow=<id> -> 200
  after changing the password: Your changes have been saved!
  GET  http://app.example.com:21123/ -> 200
== sign out
  GET  http://app.example.com:21123/logout -> 303
  GET  http://auth.example.com:21120/self-service/logout?token=<token> -> 303
  GET  http://app.example.com:21123/login -> 303
  GET  http://auth.example.com:21120/self-service/login/browser -> 303
  GET  http://app.example.com:21123/login?flow=<id> -> 200
  landed on http://app.example.com:21123/login?flow=<id>
== a stale flow id
  GET  http://app.example.com:21123/login?flow=<id> -> 303
  GET  http://auth.example.com:21120/self-service/login/browser -> 303
  GET  http://app.example.com:21123/login?flow=<id> -> 200
  landed on http://app.example.com:21123/login?flow=<id>
== recovery and verification pages render
  GET  http://app.example.com:21123/recovery -> 303
  GET  http://auth.example.com:21120/self-service/recovery/browser -> 303
  GET  http://app.example.com:21123/recovery?flow=<id> -> 200
  recovery: heading=recovery fields=email
  GET  http://app.example.com:21123/verification -> 303
  GET  http://auth.example.com:21120/self-service/verification/browser -> 303
  GET  http://app.example.com:21123/verification?flow=<id> -> 200
  verification: heading=verification fields=email
-- what the Go UI server did (its own log: registration, then the stale flow)
[goui] GET /registration
[goui] GET /registration?flow=<id>
[goui]   -> Kratos GET /self-service/registration/flows?id=<id> cookies=[csrf_token_f2d1faa02...] <- 200 OK
[goui] GET /registration?flow=<id>
[goui]   -> Kratos GET /self-service/registration/flows?id=<id> cookies=[csrf_token_f2d1faa02...] <- 200 OK
[goui] GET /
[goui]   -> Kratos GET /self-service/login/flows?id=<id> cookies=[csrf_token_f2d1faa02...] <- 404 Not Found
[goui]   flow login unusable (HTTP 404), starting a new one
-- response headers of the Go UI
  HTTP/1.1 303 See Other
  Cache-Control: no-store
  Content-Security-Policy: default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self' http://auth.example.com:21120
  Location: http://auth.example.com:21120/self-service/login/browser
  Referrer-Policy: same-origin
  X-Content-Type-Options: nosniff

== Part 3: the same Go UI without cookie forwarding
GET /login?flow=<id> with the browser's cookies: HTTP 502
Kratos said: 403 security_csrf_violation - Please retry the flow and optionally clear your cookies. The request was rejected to protect you from Cross-Si
Kratos GET /self-service/login/flows?id=<id> cookies=[] <- 403 Forbidden
```

### Reading the output

**The shape is identical in both UIs.** Each flow starts with UI → 303 → Kratos `/browser` → 303 → UI `?flow=<id>` → 200. Every `POST` goes to `auth.example.com:21120`, never to the UI: the driver's "browser submits the form fields … -> auth.example.com:21120" lines show the password field travelling straight to Kratos. Kratos answers each `POST` with 303, either back to the UI with the same flow (now carrying errors or the next step) or on to the return URL with a session.

**Registration took two posts** because of the default `profile_first` style ([[11 - Kratos Configuration Walkthrough]]): first `csrf_token, traits.email, method` (method `profile`), then the same flow again with `password`. Both UIs handled it without special code, because each step is just a new set of nodes in the same flow.

**Cookies.** After registration the browser held exactly two cookies, both from Kratos, both scoped to `.example.com` (so the UI on `app.example.com` receives them), both `HttpOnly` and `SameSite=Lax`, and both persistent ([[05 - Sessions, Cookies and Tokens in Kratos]]). They are `secure=false` only because of `--dev` over HTTP.

**Errors come back inside the flow.** The wrong password produced a 303 back to the same `?flow=<id>`, and the re-fetched flow carried the message "The provided credentials are invalid…" (ID 4000006) that both UIs rendered. No error page, no lost form state.

**Logout.** The reference UI's welcome page links to Kratos's logout URL; the Go UI's `/logout` creates one with `CreateBrowserLogoutFlow` and redirects to it. Both end at `self-service/logout?token=<token>`, and Kratos then sends the browser to `selfservice.flows.logout.after.default_browser_return_url`.

**Settings.** The Go UI rendered profile and password buttons from the settings flow; changing the password needed no re-authentication because Ravi had logged in less than `privileged_session_max_age` (1 hour) earlier, and Kratos confirmed with "Your changes have been saved!".

**A stale flow ID** (all zeros) made Kratos answer the UI's fetch with 404; the Go UI logged it and started a fresh flow, so the user saw a normal login page. Expired flows (410) take the same path.

**The Go UI's own log** shows its whole job: one Kratos call per page view, carrying the browser's `csrf_token_…` cookie (and on `/` also `ory_kratos_session`). It never received a form post.

**Headers.** The reference UI's responses carried none of the security headers; the Go UI's carried all five.

**Part 3: no cookie forwarding.** The browser had the right cookie, but the UI's request to Kratos carried `cookies=[]`, Kratos refused it with 403 `security_csrf_violation`, and the user saw a 502 problem page. This is the most common bug in custom Kratos UIs.

> [!danger] Production-critical: never "fix" a CSRF error by switching to API flows
> When a browser UI hits `security_csrf_violation`, the cause is almost always cookie forwarding, cookie domain or mixed hostnames. Switching the UI to `/self-service/login/api` makes the error disappear because API flows skip the CSRF check, and with it the protection against login CSRF ([[06 - CSRF]]). Kratos refuses API flows that carry an `Origin` header or cookies, so this "fix" usually breaks again in a real browser, but the intent is already wrong.

## How it looks in Ory

- **Hydra's login and consent pages** are part of the same UI in practice. The reference UI includes Hydra consent routes; the Go UI here would add `/consent` handling with the Hydra admin API ([[09 - Hydra and Kratos Together]]).
- **Ory Elements** (React and plain-markup component libraries) render flows for you; the reference UI uses `@ory/elements-markup`. **Ory Account Experience**, the hosted pages, is an Ory Network feature.
- **Single-page apps** call Kratos from the browser with `fetch` and `credentials: "include"`, using the same browser flows with `Accept: application/json`. That needs Kratos's CORS configured with explicit origins ([[05 - CORS]]). A server-rendered UI avoids CORS entirely, which is one reason this chapter chose it.

## In the homelab

For the capstone, the UI is the one piece of the login system you write yourself, so the choice matters:

| Option | Pros | Cons |
|---|---|---|
| Reference UI container | Working in minutes; Hydra consent included | Node 18 runtime in the v26.2.0 image; no security headers (add at Envoy Gateway); you track Ory's image |
| Own Go UI (this chapter) | Small, auditable, matches the book's Go stack; headers and behaviour under your control | You maintain it; WebAuthn and passkey script nodes need extra work |

Either way, Kratos at `auth.sanskararora.in` and the UI on another host under `sanskararora.in` need `cookies.domain: sanskararora.in`, and every tool under that domain is then inside the cookie's scope. This is a decision for the capstone ([[02 - Capstone Architecture Options and Trust Boundaries]]); nothing has been deployed.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every page fetch fails with 403 `security_csrf_violation` | The UI does not forward the browser's `Cookie` header |
| Same error, forwarding is correct | `cookies.domain` not set, so the UI's host never receives Kratos's CSRF cookie; or the user mixes `localhost` and `127.0.0.1` |
| Cookies never set in local tests | `Secure` cookies over plain HTTP without `--dev`; or a `__Host-` CSRF cookie name for the reference UI over HTTP |
| Form submits nowhere or the browser blocks it | CSP `form-action` does not include Kratos's origin |
| Endless redirect between UI and Kratos | `ui_url` points at the wrong UI, or the UI redirects to Kratos even when `?flow=` is present |
| "Flow expired" pages | Normal after `lifespan` (1h); handle 410 by starting a new flow |
| Validation messages never shown | The UI renders only node attributes, not `node.messages` and `ui.messages` |
| TOTP QR code missing | CSP lacks `img-src data:`, or the template drops image nodes |
| Login page can be framed | No `frame-ancestors` or `X-Frame-Options`; the reference UI sets neither |
| Passwords appear in the UI server's logs | The form posts to the UI instead of `flow.ui.action` |

## Debugging

- **Follow the redirects in DevTools** (Network tab, "Preserve log"): you should see the exact chain from the demo. A missing 303 or an unexpected host tells you which hop is wrong ([[01 - Browser DevTools for Identity]]).
- **Check the CSRF cookie** in DevTools → Application → Cookies: `csrf_token_<hash>` must exist for the UI's host, with the domain you configured.
- **Log the UI's calls to Kratos** with the cookie names they carried, as the Go UI's transport does. An empty list on a flow fetch is the whole diagnosis.
- **Read Kratos's error ID**, not just the status: `security_csrf_violation`, `self_service_flow_expired` and `session_already_available` each have one cause.
- **Test from a fresh browser profile** and with two different users; cached cookies hide bugs.

## When to use which UI

| Situation | Choice |
|---|---|
| Labs, prototypes, a first deployment | Reference UI, with security headers added at the proxy |
| A product or a long-lived internal platform | Own server-rendered UI, or Ory Elements inside your existing frontend |
| A single-page app that already exists | Browser flows from the SPA with `Accept: application/json` and explicit CORS |
| Native mobile or CLI apps | API flows ([[03 - Self-Service Flows Explained]]), never inside a browser UI |
| Passkeys required | A UI that supports script nodes (reference UI, Ory Elements, or extend your own) |

## Key takeaways

- A Kratos UI renders flows; Kratos owns credentials. The browser posts forms straight to Kratos, so the UI never sees a password.
- Every browser flow follows UI → Kratos `/browser` → UI `?flow=` → Kratos `POST` → 303, and errors come back as messages inside the same flow.
- The UI must forward the browser's `Cookie` header when fetching flows and sessions, and Kratos's cookies must be scoped (`cookies.domain`) to cover the UI's host.
- Handle 410 and 404 by starting a new flow, 401 on settings by logging in, and show everything else as an error; never switch to API flows to escape CSRF errors.
- Render with an escaping template engine, translate by message ID, and send CSP (with `form-action` including Kratos), `frame-ancestors`, `nosniff` and `no-store`.
- The reference UI works out of the box but sends no security headers and, in the v26.2.0 image, runs Node 18.
- For self-hosted Kratos in Go, use `github.com/ory/kratos-client-go/v26`.

## Common misconceptions

- **"The UI should receive the login form and call Kratos."** That puts passwords through one more service. Post to `flow.ui.action`.
- **"CSRF errors mean Kratos's CSRF protection is too strict."** They almost always mean cookies are not reaching Kratos.
- **"API flows are simpler for a web UI."** They remove CSRF protection and Kratos rejects them from browsers.
- **"Escaping is Kratos's job."** Kratos returns data; your template decides how it becomes HTML.
- **"The reference UI is production-hardened."** It is a reference implementation without security headers.
- **"`client-go` is the Kratos SDK."** That is the Ory Network SDK; self-hosted Kratos uses `kratos-client-go/v26`.

## Self-check questions

1. In the demo, which host received the `POST` carrying the password, and why does that matter?
2. Why did registration need two `POST`s, and why did neither UI need special code for it?
3. What exactly did Kratos return in Part 3, and which line of the Go UI's log tells you the cause?
4. Why must `cookies.domain` be set in this setup, and what would break without it?
5. Why does the Go UI's CSP include Kratos's origin in `form-action`?
6. How does the Go UI react to a 404 or 410 when fetching a flow, and why is that better than showing an error?
7. Which SDK module path and version did the Go UI use, and why does the path end in `/v26`?

> [!success]- Answers
> 1. `auth.example.com:21120`, Kratos itself. The UI server never receives passwords, so it cannot log, store or leak them, and Kratos's CSRF check applies to the submission.
> 2. The default `selfservice.flows.registration.style` is `profile_first`: traits first (method `profile`), then the password. Each step is the same flow with a new set of nodes, and both UIs simply render whatever nodes the flow contains.
> 3. 403 with error ID `security_csrf_violation`. The log line `-> Kratos GET /self-service/login/flows?id=<id> cookies=[] <- 403 Forbidden` shows the UI sent no cookies.
> 4. Kratos on `auth.example.com` sets the CSRF and session cookies; without a domain they are host-only, so the browser never sends them to `app.example.com`, the UI has nothing to forward, and every flow fetch fails the CSRF check.
> 5. The login form's `action` is Kratos's URL. Without that origin in `form-action`, the browser refuses to submit the form; with only `'self'` and Kratos listed, an injected form cannot post credentials anywhere else.
> 6. It logs the reason and redirects to Kratos's `/browser` endpoint to start a new flow, so the user sees a fresh form instead of a dead end; stale bookmarks and expired tabs are normal events.
> 7. `github.com/ory/kratos-client-go/v26` at v26.2.0. Go modules require the major version in the path for v2 and above, and the v26.2.0 `go.mod` declares that path.

## Exercises

1. Add `/consent` to the Go UI for Hydra, using the Hydra admin API, and protect its form with its own CSRF token ([[Lab 09 - Kratos as Hydra's Login and Consent Provider]]).
2. Enable TOTP in Kratos and confirm that the Go UI renders the QR code and the secret text node. Then remove `data:` from `img-src` and observe the browser's CSP violation.
3. Replace English messages with translations keyed by `data-id` for 4000006 and 1010001, and switch them based on `Accept-Language`.
4. Put the reference UI behind a tiny Go reverse proxy that adds the Go UI's security headers, and rerun Part 1 of the demo.
5. Make the Go UI's settings redirect build the `return_to` from a configured public URL instead of `r.Host`, and explain why trusting `Host` is risky behind a proxy.

## What changed in your mental model?

Before: building a login UI means writing a login form and a handler that checks the password. After: with Kratos the UI is a renderer. It fetches a flow with the browser's cookies, turns nodes into escaped HTML, posts nowhere itself, follows redirects, and restarts flows that expired. Most bugs are about cookies crossing between hosts, not about forms.

## Can you explain this to a teammate?

A teammate's new UI fails with "the request was rejected to protect you from Cross-Site-Request-Forgery" and they propose switching to API flows. Using Part 3 of the demo and the Go UI's log line, explain in two minutes what is actually wrong and the one-line fix.

## Red-team this design

> A team builds a login page as a single Go handler: the form posts to `app.example.com/login`, the handler calls Kratos's API flow with the email and password, stores the returned session token in a cookie on `app.example.com`, and logs request bodies at debug level. Flow messages are inserted into the page with `fmt.Sprintf`. The page sets no headers. Kratos is configured without `cookies.domain` "because the UI handles cookies".

What can go wrong?

> [!success]- Discussion
> - **Passwords through the app:** every password passes through the UI server and its debug logs. Post browser forms straight to Kratos.
> - **API flow from a browser context:** no CSRF token, so login CSRF is possible; Kratos's protections for browser flows are bypassed by design.
> - **Own cookie holding a session token:** the team now owns cookie security (`HttpOnly`, `Secure`, `SameSite`, rotation, logout) instead of Kratos; logout at Kratos does not clear the app's cookie unless they build it.
> - **`fmt.Sprintf` into HTML:** a message or trait containing markup becomes stored or reflected XSS on the login page.
> - **No headers:** the login page can be framed for clickjacking, and responses with tokens may be cached.
> - **Fix:** browser flows, cookie forwarding, `cookies.domain`, `html/template`, the headers from this chapter.

## Common interview and system-design question

*"Design the login UI for an application that uses a separate identity service."* A strong answer keeps credentials off the application: the browser posts directly to the identity service, the UI fetches a server-side description of the form and renders it, and the session lives in an `HttpOnly` cookie the identity service sets for the shared site. It covers CSRF tokens tied to cookies (and therefore cookie forwarding and cookie domain), redirect-based error handling, expired forms, logout tokens, escaping, and headers (CSP with `form-action` and `frame-ancestors`). Strong candidates explain why API-style flows are for native apps only, and how a single-page app would differ (CORS with explicit origins).

## What to build next

Do [[Lab 07 - Kratos End to End]] with the reference UI, then repeat it with the Go UI from this chapter, adding recovery and verification with a local mail catcher. Then read [[14 - Running and Debugging Kratos]] to deploy the whole thing with Compose and Helm and trace a flow through logs and spans.

**Next:** [[14 - Running and Debugging Kratos]]
